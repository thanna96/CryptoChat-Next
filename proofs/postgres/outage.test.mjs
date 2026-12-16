import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { database, requireTools } from './cluster.mjs';

// Times are hours after the synthetic start in expiry.sql.
const START = Date.parse('2027-01-04T00:00:00Z');
function uuid7(hours, serial) {
  const time = Math.round(START + hours * 3600000)
    .toString(16)
    .padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${serial.toString(16).padStart(12, '0')}`;
}
const marker = (label) => `SYNTHETIC-ENVELOPE-outage-19-${label}`;
const closed = /service closed until recovery is confirmed/;

// Archive completed segments and keep autovacuum quiet so the last commit is known.
function primary(t) {
  const db = database(t, undefined, {
    settings: (root) => {
      mkdirSync(join(root, 'archive'));
      return [
        'autovacuum = off',
        'archive_mode = on',
        `archive_command = 'test ! -f "${root}/archive/%f" && cp "%p" "${root}/archive/%f"'`,
      ];
    },
  });
  requireTools(db.bin, 'pg_basebackup', 'pg_verifybackup', 'pg_waldump', 'pg_isready');
  db.load('expiry.sql');
  db.load('fence.sql');
  return db;
}

async function archived(db, name) {
  await db.until(
    () => db.sql('SELECT last_archived_wal FROM pg_stat_archiver') >= name,
    `segment ${name} to be archived`,
  );
}

// The witness is the only source of the required position. Its open segment is renamed
// from .partial, as for any recovery from pg_receivewal output. pg_waldump then lists the
// commit records it holds until the end of valid WAL.
function lastWitnessedCommit(bin, received, wal) {
  mkdirSync(wal);
  const names = readdirSync(received).sort();
  assert.ok(names.some((name) => name.endsWith('.partial')));
  for (const name of names)
    copyFileSync(join(received, name), join(wal, name.replace(/\.partial$/, '')));
  const [first, last] = [names[0], names.at(-1)].map((name) => name.slice(0, 24));
  const dump = ['--path', wal, '--rmgr=Transaction', first, last];
  const result = spawnSync(join(bin, 'pg_waldump'), dump, {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
    timeout: 30000,
  });
  assert.match(result.stderr, /error in WAL record at .*: invalid record length/);
  const commits = [
    ...result.stdout.matchAll(
      /tx: +(\d+), lsn: ([0-9A-F]+\/[0-9A-F]+), prev [0-9A-F/]+, desc: COMMIT /g,
    ),
  ];
  assert.ok(commits.length > 0, 'the witness holds commits');
  const [, xid, lsn] = commits.at(-1);
  return { xid, lsn };
}

// Recover a private copy of the backup from the given WAL directories, without a target,
// as an operator would after losing the primary. Restored copies have no archive and wait
// for their own synchronous witness before acknowledging writes.
function recovery(backup, sources) {
  return (data) => {
    mkdirSync(data, { mode: 0o700 });
    cpSync(backup, data, { recursive: true });
    writeFileSync(join(data, 'recovery.signal'), '');
    const copy = sources.map((dir) => `cp "${dir}/%f" "%p" 2>/dev/null`).join(' || ');
    appendFileSync(
      join(data, 'postgresql.conf'),
      [
        '',
        'hot_standby = off',
        'archive_mode = off',
        "synchronous_standby_names = 'witness'",
        `restore_command = '${copy}'`,
        '',
      ].join('\n'),
    );
  };
}

// With hot standby off, connections succeed only after replay and promotion.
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
      db.sql(`SELECT current_setting('listen_addresses') = '', pg_is_in_recovery(),
        wal_timeline() > 1, (SELECT timeline FROM serving) = 1`),
      't|f|t|t',
    );
    return db;
  }
  throw Error('Timed out waiting for the private restore');
}

function refused(db, statement, device) {
  const { status, stdout, stderr } = db.attempt(statement, device);
  assert.equal(status, 3, stdout);
  return stderr;
}

const stored = (db, id) =>
  db.sql(`SELECT hours(service_now()), hours(deadline), read_based, envelope IS NULL,
    (SELECT count(*) FROM copies WHERE message = id) FROM messages WHERE id = '${id}'`);
const fetchIds = (db, device) =>
  db.sql('SELECT id, hours(deadline) FROM inbox() ORDER BY id', device);
const sync = (db, device, id) =>
  db.sql(`SELECT hours(deadline), read_based, cleared FROM sync(ARRAY['${id}']::uuid[])`, device);
const submit = (id, label) =>
  `SELECT submit('${id}', 'ab', convert_to('${marker(label)}', 'UTF8'))`;

test('the witnessed position restores an acknowledged purge and the fence refuses less', async (t) => {
  const source = primary(t);
  const backup = join(source.root, 'backup');
  const archive = join(source.root, 'archive');
  const witness = await source.receive(join(source.root, 'witness'));

  // As in the physical recovery test: the recipient's phone fetches at hour 1 and reads
  // offline at 2. The recipient's browser reads online at 30, which sets 198.
  assert.equal(source.sql("SELECT link('b_web')"), '0');
  const message = uuid7(0, 1);
  assert.equal(source.sql(submit(message, 'read-and-purged'), 'a_phone'), 't');
  source.sql('UPDATE clock SET now = t(1)');
  for (const device of ['b_phone', 'b_web'])
    assert.equal(fetchIds(source, device), `${message}|168`);
  source.sql('UPDATE clock SET now = t(30)');
  assert.equal(
    source.sql(`SELECT report_read('${message}', t(30), 'thread')`, 'b_web'),
    'recorded',
  );
  source.sql('UPDATE clock SET now = t(31)');
  for (const device of ['a_web', 'a_phone'])
    assert.equal(fetchIds(source, device), `${message}|198`);
  source.sql('UPDATE clock SET now = t(50)');
  source.tool('pg_basebackup', '-w', '-D', backup, '--checkpoint=fast', '--wal-method=fetch');
  source.verifyBackup(backup);

  // The archive holds a valid prefix that ends before the earlier read is reported.
  source.sql('UPDATE clock SET now = t(55)');
  await archived(source, source.sql('SELECT pg_walfile_name(pg_switch_wal())'));

  source.sql('UPDATE clock SET now = t(60)');
  assert.equal(
    source.sql(`SELECT report_read('${message}', t(2), 'thread')`, 'b_phone'),
    'recorded',
  );
  assert.equal(sync(source, 'a_phone', message), '170|t|f');

  // A second message accepted after the backup and the last archived segment.
  const later = uuid7(170, 2);
  source.sql('UPDATE clock SET now = t(170)');
  assert.equal(source.sql(submit(later, 'accepted-after-archive'), 'a_phone'), 't');
  source.sql('UPDATE clock SET now = t(171)');
  assert.equal(fetchIds(source, 'b_phone'), `${later}|338`);
  assert.equal(
    source.sql(`SELECT report_read('${later}', t(171), 'thread')`, 'b_phone'),
    'recorded',
  );

  // The purge is acknowledged only after the witness flushed it.
  const purge = source.sql(
    'BEGIN; UPDATE clock SET now = t(175); SELECT * FROM purge(); SELECT txid_current(); COMMIT;',
  );
  assert.deepEqual(purge.split('\n').slice(0, 1), ['1|0']);
  const purgeXid = purge.split('\n')[1];
  const flushed = source.sql('SELECT pg_current_wal_flush_lsn()');
  assert.equal(stored(source, message), '175|170|t|t|0');

  source.stop('immediate');
  assert.equal((await witness.exited).code, 1);

  const wal = join(source.root, 'witness-wal');
  const required = lastWitnessedCommit(source.bin, join(source.root, 'witness'), wal);
  t.diagnostic(`Witness ends with commit ${required.xid} at ${required.lsn}; flushed ${flushed}`);
  // Test knowledge only confirms what the witness supplied.
  assert.equal(required.xid, purgeXid);

  await t.test('backup, archive and witness pass the fence', async (t) => {
    const db = await restore(t, recovery(backup, [archive, wal]));
    // Closed until the operator confirms the position, even though replay is complete.
    assert.match(refused(db, 'SELECT * FROM inbox()', 'a_web'), closed);
    await db.receive(join(db.root, 'witness'));
    assert.equal(db.sql(`SELECT open_after_recovery('${required.lsn}') > '${required.lsn}'`), 't');
    assert.equal(stored(db, message), '175|170|t|t|0');
    assert.equal(stored(db, later), '175|339|t|f|4');
    db.sql('UPDATE clock SET now = t(180)');
    // Only the unexpired later message is delivered.
    assert.equal(fetchIds(db, 'a_web'), `${later}|339`);
    assert.equal(sync(db, 'a_web', message), '170|t|t');
    // A retry of the later message meets its stored row and is only acknowledged.
    assert.equal(db.sql(submit(later, 'accepted-after-archive'), 'a_phone'), 't');
    assert.equal(stored(db, later), '180|339|t|f|4');
  });

  await t.test('an incomplete archive stays closed until loss is accepted', async (t) => {
    const db = await restore(t, recovery(backup, [archive]));
    // The stale rows would revive the payload and forget the later message.
    assert.equal(stored(db, message), '55|198|t|f|4');
    assert.equal(stored(db, later), '');
    for (const [device, statement] of [
      ['a_web', 'SELECT * FROM inbox()'],
      ['a_web', `SELECT * FROM sync(ARRAY['${message}']::uuid[])`],
      ['a_phone', 'SELECT * FROM status()'],
      ['a_phone', submit(later, 'accepted-after-archive')],
      ['b_phone', `SELECT report_read('${later}', t(171), 'thread')`],
      ['b_phone', 'SELECT set_receipts(false)'],
    ])
      assert.match(refused(db, statement, device), closed);
    await db.receive(join(db.root, 'witness'));
    assert.match(
      refused(db, `SELECT open_after_recovery('${required.lsn}')`, 'operator'),
      /has not passed the witnessed commit/,
    );
    assert.match(refused(db, 'SELECT * FROM inbox()', 'a_web'), closed);

    // Accepting loss drops every payload and refuses IDs attempted before the cutoff.
    assert.equal(db.sql('SELECT open_after_loss(t(176))'), '1');
    assert.equal(fetchIds(db, 'a_web'), '');
    assert.equal(sync(db, 'a_web', message), '198|t|t');
    assert.equal(db.sql(submit(later, 'accepted-after-archive'), 'a_phone'), 'f');
    assert.equal(stored(db, later), '');
    db.sql('UPDATE clock SET now = t(177)');
    const fresh = uuid7(177, 3);
    assert.equal(db.sql(submit(fresh, 'new-id-after-reopening'), 'a_phone'), 't');

    // Without the cutoff, as with reopen_after_restore alone, the retry becomes new.
    db.sql('UPDATE serving SET accept_from = NULL');
    assert.equal(db.sql(submit(later, 'accepted-after-archive'), 'a_phone'), 't');
    assert.equal(stored(db, later), '177|345|f|f|4');
    assert.equal(fetchIds(db, 'b_phone'), `${later}|345\n${fresh}|345`);
  });
});

test('acknowledgement and witness windows decide which reads survive', async (t) => {
  const source = primary(t);
  const backup = join(source.root, 'backup');
  const witness = await source.receive(join(source.root, 'witness'));

  // One message per window, each with its own row lock and reader.
  const windows = [
    ['witnessed', 'ac', 'a_phone', 'c_phone'],
    ['neither', 'ab', 'a_phone', 'b_phone'],
    ['local-commit', 'ab', 'b_phone', 'a_phone'],
    ['cancelled-wait', 'ac', 'c_phone', 'a_phone'],
  ].map(([label, thread, sender, reader], index) => {
    const id = uuid7(0, index + 1);
    const sent = `SELECT submit('${id}', '${thread}', convert_to('${marker(label)}', 'UTF8'))`;
    assert.equal(source.sql(sent, sender), 't');
    return { label, id, sender, reader };
  });
  const [witnessed, neither, local, cancelled] = windows;
  source.sql('UPDATE clock SET now = t(1)');
  for (const { id, reader } of windows) assert.match(fetchIds(source, reader), new RegExp(id));
  source.tool('pg_basebackup', '-w', '-D', backup, '--checkpoint=fast', '--wal-method=fetch');
  // Every operator write happens before the witness pauses.
  source.sql('UPDATE clock SET now = t(60)');
  const read = ({ id }) => `SELECT report_read('${id}', t(60), 'thread')`;
  const waiting = () =>
    source.sql("SELECT pid, backend_xid FROM pg_stat_activity WHERE wait_event = 'SyncRep'");
  const deadline = (id) => source.sql(`SELECT hours(deadline) FROM messages WHERE id = '${id}'`);

  witness.pause();

  // Witnessed but not acknowledged: the client is gone before the reply.
  const first = source.background(read(witnessed), witnessed.reader);
  await source.until(() => waiting() !== '', 'a commit waiting for the witness');
  const [, witnessedXid] = waiting().split('|');
  first.child.kill('SIGKILL');
  assert.equal((await first.result).signal, 'SIGKILL');
  witness.resume();
  await source.until(() => waiting() === '', 'the witness to release the commit');
  witness.pause();

  // Neither witnessed nor acknowledged. Other sessions cannot see it while it waits.
  const second = source.background(read(neither), neither.reader);
  await source.until(() => waiting() !== '', 'a second commit waiting for the witness');
  assert.equal(deadline(neither.id), '168');

  // The fence refuses a session that lowers its commit level first, but not after the call.
  assert.match(
    refused(source, `SET synchronous_commit = local; ${read(local)}`, local.reader),
    /commits must wait for the synchronous witness/,
  );
  assert.equal(
    source.sql(
      `BEGIN; ${read(local)}; SET LOCAL synchronous_commit = local; COMMIT;`,
      local.reader,
    ),
    'recorded',
  );

  // Acknowledged with a warning after a cancelled wait, and visible to other sessions.
  const third = source.background(read(cancelled), cancelled.reader);
  await source.until(() => waiting().split('\n').length === 2, 'a third waiting commit');
  const pid = source.sql(`SELECT pid FROM pg_stat_activity
    WHERE wait_event = 'SyncRep' AND query LIKE '%${cancelled.id}%'`);
  assert.equal(source.sql(`SELECT pg_cancel_backend(${pid})`), 't');
  const acknowledged = await third.result;
  assert.equal(acknowledged.code, 0);
  assert.equal(acknowledged.stdout, 'recorded');
  assert.match(acknowledged.stderr, /canceling wait for synchronous replication/);
  assert.match(acknowledged.stderr, /already committed locally/);
  assert.equal(sync(source, cancelled.sender, cancelled.id), '228|t|f');
  assert.equal(sync(source, local.sender, local.id), '228|t|f');

  witness.kill();
  source.stop('immediate');
  const lost = await second.result;
  assert.notEqual(lost.code, 0);
  assert.notEqual(lost.stdout, 'recorded');

  const wal = join(source.root, 'witness-wal');
  const required = lastWitnessedCommit(source.bin, join(source.root, 'witness'), wal);
  assert.equal(required.xid, witnessedXid);

  const db = await restore(t, recovery(backup, [wal]));
  await db.receive(join(db.root, 'witness'));
  db.sql(`SELECT open_after_recovery('${required.lsn}')`);
  const after = Object.fromEntries(
    windows.map(({ label, id }) => [
      label,
      db.sql(`SELECT hours(deadline), read_based FROM messages WHERE id = '${id}'`),
    ]),
  );
  t.diagnostic('Deadlines after recovery to the witness: ' + JSON.stringify(after));
  assert.deepEqual(after, {
    witnessed: '228|t',
    neither: '168|f',
    'local-commit': '168|f',
    'cancelled-wait': '168|f',
  });
  // A reader that saw no reply retries. A reader that was told it was recorded does not.
  assert.equal(db.sql(read(witnessed), witnessed.reader), 'kept');
  assert.equal(db.sql(read(neither), neither.reader), 'recorded');
  assert.equal(sync(db, neither.sender, neither.id), '228|t|f');
  assert.equal(sync(db, cancelled.sender, cancelled.id), '168|f|f');
  assert.equal(sync(db, local.sender, local.id), '168|f|f');
});
