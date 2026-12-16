import assert from 'node:assert/strict';
import {
  appendFileSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { database } from './cluster.mjs';

const id = '01a2ddfe-e800-7000-8000-000000000054'; // UUIDv7 at t(0)
const marker = 'SYNTHETIC-ENVELOPE-physical-54';
const point = 'after_expiry_purge';

function markerFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(marker))
    .map((path) => relative(directory, path))
    .sort();
}

// Close and copy a segment explicitly. The backup already contains its own startup WAL.
function archiveSegment(db, directory) {
  const name = db.sql('SELECT pg_walfile_name(pg_switch_wal())');
  assert.match(name, /^[0-9A-F]{24}$/);
  copyFileSync(join(db.data, 'pg_wal', name), join(directory, name), constants.COPYFILE_EXCL);
  return name;
}

function recovery(backup, archive, target) {
  return (data) => {
    mkdirSync(data, { mode: 0o700 });
    cpSync(backup, data, { recursive: true });
    writeFileSync(join(data, 'recovery.signal'), '');
    appendFileSync(
      join(data, 'postgresql.conf'),
      [
        '',
        'hot_standby = off',
        "recovery_target_timeline = 'current'",
        "recovery_target_action = 'promote'",
        target ? `recovery_target_name = '${target}'` : '',
        `restore_command = 'test -f "${archive}/%f" && cp "${archive}/%f" "%p"'`,
        '',
      ].join('\n'),
    );
  };
}

// pg_ctl can report standby while recovery is still running. With hot standby off,
// the socket won't accept connections until replay and promotion are complete.
async function restore(t, prepare) {
  const db = database(t, prepare);
  const until = performance.now() + 10000;
  while (performance.now() < until) {
    try {
      db.tool('pg_isready', '-q', '-d', 'postgres', '-t', '1');
    } catch (error) {
      if (error.status !== 1) throw error;
      await delay(25);
      continue;
    }
    assert.equal(
      db.sql(`SELECT current_setting('listen_addresses') = '', current_setting('unix_socket_directories'),
        current_setting('unix_socket_permissions'), pg_is_in_recovery()`),
      `t|${db.root}|0700|f`,
    );
    return db;
  }
  throw Error('Timed out waiting for the private restore');
}

function stored(db) {
  return db.sql(`SELECT id, hours(service_now()), hours(deadline), read_based,
    envelope IS NULL, (SELECT count(*) FROM copies) FROM messages`);
}

function fetchCopy(db, device) {
  return db.sql("SELECT id, hours(deadline), convert_from(envelope, 'UTF8') FROM inbox()", device);
}

function sync(db, device, expected) {
  const row = db.sql(
    `SELECT id, hours(deadline), read_based, cleared FROM sync(ARRAY['${id}']::uuid[])`,
    device,
  );
  assert.equal(row, `${id}|${expected}`);
  return Number(row.split('|')[1]);
}

test('physical recovery needs the committed read and purge before clients can sync', async (t) => {
  const source = database(t);
  source.load('expiry.sql');
  const backup = join(source.root, 'backup');
  const archive = join(source.root, 'archive');
  mkdirSync(archive);
  assert.equal(source.sql("SELECT link('b_web')"), '0');
  assert.equal(
    source.sql(`SELECT submit('${id}', 'ab', convert_to('${marker}', 'UTF8'))`, 'a_phone'),
    't',
  );
  // The phone fetches at hour 1 and reads offline at hour 2. The browser reads online at 30.
  source.sql('UPDATE clock SET now = t(1)');
  for (const device of ['b_phone', 'b_web']) fetchCopy(source, device);
  source.sql('UPDATE clock SET now = t(30)');
  assert.equal(source.sql(`SELECT report_read('${id}', t(30), 'thread')`, 'b_web'), 'recorded');
  source.sql('UPDATE clock SET now = t(31)');
  const offlineCopy = fetchCopy(source, 'a_web');
  assert.equal(offlineCopy, `${id}|198|${marker}`);
  const offline = Number(offlineCopy.split('|')[1]);
  for (const device of ['a_phone', 'b_phone']) assert.equal(fetchCopy(source, device), offlineCopy);

  source.sql('UPDATE clock SET now = t(50)');
  assert.equal(stored(source), `${id}|50|198|t|f|4`);
  const table = source.sql("SELECT pg_relation_filepath('messages')");
  source.tool('pg_basebackup', '-w', '-D', backup, '--checkpoint=fast', '--wal-method=fetch');
  source.verifyBackup(backup);

  // Preserve a valid prefix beyond the backup but before the earlier read is reported.
  source.sql('UPDATE clock SET now = t(55)');
  archiveSegment(source, archive);
  source.sql('UPDATE clock SET now = t(60)');
  assert.equal(source.sql(`SELECT report_read('${id}', t(2), 'thread')`, 'b_phone'), 'recorded');
  const informed = sync(source, 'a_phone', '170|t|f');
  assert.equal(
    source.sql('BEGIN; UPDATE clock SET now = t(175); SELECT * FROM purge(); COMMIT;'),
    '1|0',
  );
  assert.equal(stored(source), `${id}|175|170|t|t|0`);
  const committed = source.sql('SELECT pg_current_wal_flush_lsn()');
  const target = source.sql(`SELECT pg_create_restore_point('${point}')`);
  t.diagnostic(`WAL flushed through ${committed} after purge, restore point at ${target}`);
  // A later commit in the same segment must not be replayed at the named point.
  source.sql('UPDATE clock SET now = t(176)');
  const required = archiveSegment(source, archive);
  assert.equal(source.sql(`SELECT pg_walfile_name('${target}')`), required);

  const inBackup = markerFiles(backup);
  const inArchive = markerFiles(archive);
  t.diagnostic(
    `Marker in base backup ${JSON.stringify(inBackup)}, archive ${JSON.stringify(inArchive)}`,
  );
  assert.ok(inBackup.includes(table));
  assert.ok(inArchive.includes(required));

  const throughPurge = recovery(backup, archive, point);
  await t.test('replay through the purge restores the shared read deadline', async (t) => {
    const db = await restore(t, throughPurge);
    assert.equal(
      db.sql(`SELECT pg_last_wal_replay_lsn() >= '${committed}',
        pg_last_wal_replay_lsn() = '${target}'`),
      't|t',
    );
    assert.equal(stored(db), `${id}|175|170|t|t|0`);
    db.sql('UPDATE clock SET now = t(180)');
    assert.equal(stored(db), `${id}|180|170|t|t|0`);
    assert.equal(fetchCopy(db, 'a_web'), '');
    assert.equal(db.sql('SELECT * FROM status()', 'a_phone'), '');
    const learned = sync(db, 'a_web', '170|t|t');
    assert.equal(Math.min(offline, learned), informed);
    assert.ok(learned <= 180);
  });

  rmSync(join(archive, required));
  source.verifyBackup(backup);
  let failedRoot;
  await t.test(
    'a verified backup with incomplete WAL cannot reach the required point',
    async (t) => {
      await assert.rejects(
        restore(t, (data) => {
          failedRoot = dirname(data);
          throughPurge(data);
        }),
        (error) => {
          // pg_ctl can see startup fail, or pg_isready can see the socket disappear.
          assert.ok(error.status === 1 || error.status === 2);
          assert.match(
            readFileSync(join(failedRoot, 'server.log'), 'utf8'),
            /FATAL: +recovery ended before configured recovery target was reached/,
          );
          return true;
        },
      );
    },
  );
  assert.equal(existsSync(failedRoot), false);

  await t.test(
    'without a target, dropping all payloads still loses the earlier deadline',
    async (t) => {
      const db = await restore(t, recovery(backup, archive));
      assert.equal(db.sql(`SELECT pg_last_wal_replay_lsn() < '${committed}'`), 't');
      assert.equal(stored(db), `${id}|55|198|t|f|4`);
      db.sql('UPDATE clock SET now = t(180)');
      assert.equal(stored(db), `${id}|180|198|t|f|4`);
      // Isolated negative control only. Serving this database would revive the payload.
      assert.equal(fetchCopy(db, 'a_web'), offlineCopy);
      assert.equal(sync(db, 'a_web', '198|t|f'), offline);
      assert.equal(db.sql('SELECT reopen_after_restore(t(180))'), '1');
      assert.equal(stored(db), `${id}|180|198|t|t|0`);
      assert.equal(fetchCopy(db, 'a_web'), '');
      assert.equal(db.sql('SELECT * FROM status()', 'a_phone'), '');
      const stale = sync(db, 'a_web', '198|t|t');
      assert.equal(Math.min(informed, sync(db, 'a_phone', '198|t|t')), 170);
      assert.equal(Math.min(offline, stale) - informed, 28);
      assert.ok(Math.min(offline, stale) > 180);
    },
  );

  assert.deepEqual(markerFiles(backup), inBackup);
  for (const directory of [backup, archive]) {
    rmSync(directory, { recursive: true });
    assert.equal(existsSync(directory), false);
  }
});
