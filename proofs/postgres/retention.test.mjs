import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { database, requireTools } from './cluster.mjs';

const START = Date.parse('2027-01-04T00:00:00Z');
function uuid7(hours, serial) {
  const time = Math.round(START + hours * 3600000)
    .toString(16)
    .padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${serial.toString(16).padStart(12, '0')}`;
}

// Unique per run, so a match can only come from this run's synthetic payloads.
const run = randomUUID();
const inline = `SYNTHETIC-RETENTION-19-inline-${run}`;
const toasted = `SYNTHETIC-RETENTION-19-toast-${run}`;
const logged = `SYNTHETIC-RETENTION-19-log-${run}`;
const bound = `SYNTHETIC-RETENTION-19-bound-${run}`;

function scan(directory, needle) {
  const bytes = Buffer.from(needle);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(bytes))
    .map((path) => relative(directory, path))
    .sort();
}

test('marker bytes after a logical purge across files, WAL, replica, witness, archive and backup', async (t) => {
  const primary = database(t, undefined, {
    settings: (root) => {
      mkdirSync(join(root, 'archive'));
      return [
        'autovacuum = off',
        'archive_mode = on',
        `archive_command = 'test ! -f "${root}/archive/%f" && cp "%p" "${root}/archive/%f"'`,
      ];
    },
  });
  requireTools(primary.bin, 'pg_basebackup');
  primary.load('expiry.sql');
  const archive = join(primary.root, 'archive');
  const backup = join(primary.root, 'backup');
  const received = join(primary.root, 'witness');
  const witness = await primary.receive(received);

  // A streaming hot standby, cloned before the payloads exist.
  const clone = join(primary.root, 'clone');
  primary.tool(
    'pg_basebackup',
    '-w',
    '-D',
    clone,
    '-R',
    '--checkpoint=fast',
    '--wal-method=stream',
  );
  const replica = database(t, (data) => {
    mkdirSync(data, { mode: 0o700 });
    cpSync(clone, data, { recursive: true });
    appendFileSync(join(data, 'postgresql.conf'), '\narchive_mode = off\n');
  });
  rmSync(clone, { recursive: true });
  assert.equal(replica.sql('SELECT pg_is_in_recovery()'), 't');
  async function caughtUp() {
    const lsn = primary.sql('SELECT pg_current_wal_flush_lsn()');
    await replica.until(
      () => replica.sql(`SELECT pg_last_wal_replay_lsn() >= '${lsn}'`) === 't',
      'the replica to replay',
    );
  }

  // One small payload stored in the row and one incompressible payload stored in TOAST.
  const first = uuid7(0, 1);
  const second = uuid7(0, 2);
  assert.equal(
    primary.sql(`SELECT submit('${first}', 'ab', convert_to('${inline}', 'UTF8'))`, 'a_phone'),
    't',
  );
  assert.equal(
    primary.sql(
      `SELECT submit('${second}', 'ab', convert_to('${toasted}', 'UTF8') ||
        (SELECT decode(string_agg(md5(i::text), ''), 'hex') FROM generate_series(1, 250) i))`,
      'a_phone',
    ),
    't',
  );
  assert.equal(
    primary.sql(`SELECT pg_column_size(envelope) > 4000, pg_column_compression(envelope) IS NULL
      FROM messages WHERE id = '${second}'`),
    't|t',
  );
  primary.sql('UPDATE clock SET now = t(1)');
  assert.equal(primary.sql('SELECT count(*) FROM inbox()', 'b_phone'), '2');
  primary.tool('pg_basebackup', '-w', '-D', backup, '--checkpoint=fast', '--wal-method=fetch');
  // Archive the segment that holds the insert.
  primary.sql('SELECT pg_switch_wal()');

  const files = () =>
    primary
      .sql(
        `SELECT pg_relation_filepath(oid) || '|' || pg_relation_filepath(reltoastrelid)
        FROM pg_class WHERE relname = 'messages'`,
      )
      .split('|');
  // The backup keeps the original file names. The live servers get new ones on rewrite.
  const original = files();
  let live = original;
  const kinds = (directory, [heap, toast] = live) =>
    [
      ...new Set(
        [...scan(directory, inline), ...scan(directory, toasted)].map((path) =>
          path === heap
            ? 'heap'
            : path === toast
              ? 'toast'
              : path.startsWith('pg_wal/')
                ? 'wal'
                : path,
        ),
      ),
    ].sort();
  const stages = [];
  async function measure(stage, { checkpoint = true } = {}) {
    if (checkpoint) primary.sql('CHECKPOINT');
    await caughtUp();
    if (checkpoint) replica.sql('CHECKPOINT');
    const row = {
      stage,
      primary: kinds(primary.data),
      replica: kinds(replica.data),
      witness: scan(received, inline).length + scan(received, toasted).length > 0,
      archive: scan(archive, inline).length + scan(archive, toasted).length > 0,
      backup: kinds(backup, original),
    };
    stages.push(row);
    return row;
  }

  // Before the purge every location holds both payloads. The backup holds them in its
  // table files, not in the WAL it fetched for its own start.
  await primary.until(() => scan(archive, inline).length > 0, 'the insert to be archived');
  await measure('accepted');
  const holding = (directory) =>
    [...new Set([...scan(directory, inline), ...scan(directory, toasted)])].sort();
  const archivedBefore = holding(archive);

  // The logical purge at the unread limit drops both envelopes from the visible rows.
  primary.sql('UPDATE clock SET now = t(168)');
  assert.equal(primary.sql('SELECT * FROM purge()'), '2|0');
  assert.equal(primary.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL'), '0');
  await measure('purged, no checkpoint', { checkpoint: false });
  await measure('purged');
  // Plain VACUUM empties and truncates the TOAST table at once. In this page layout the
  // surviving cleared rows were compacted over the old row versions, which reached the
  // file at the next checkpoint. That depends on layout, so the rewrite is the bound.
  primary.sql('VACUUM messages');
  await measure('VACUUM, no checkpoint', { checkpoint: false });
  await measure('VACUUM');
  primary.sql('VACUUM FULL messages');
  live = files();
  await measure('VACUUM FULL');
  t.diagnostic('Stages: ' + JSON.stringify(stages));
  const copies = { witness: true, archive: true, backup: ['heap', 'toast'] };
  const both = (kinds) => ({ primary: kinds, replica: kinds, ...copies });
  assert.deepEqual(
    stages.map(({ stage, ...row }) => [stage, row]),
    [
      ['accepted', both(['heap', 'toast', 'wal'])],
      ['purged, no checkpoint', both(['heap', 'toast', 'wal'])],
      ['purged', both(['heap', 'toast', 'wal'])],
      ['VACUUM, no checkpoint', both(['heap', 'wal'])],
      ['VACUUM', both(['wal'])],
      ['VACUUM FULL', both(['wal'])],
    ],
  );

  // WAL holding the payloads rolls over only as later WAL is written.
  const rounds = { primary: undefined, replica: undefined };
  for (
    let round = 1;
    (round <= 12 && rounds.primary === undefined) || rounds.replica === undefined;
    round++
  ) {
    primary.sql('SELECT pg_switch_wal()');
    const row = await measure(`WAL switch ${round}`);
    for (const side of ['primary', 'replica'])
      if (rounds[side] === undefined && row[side].length === 0) rounds[side] = round;
  }
  t.diagnostic('Switches until no live WAL held a payload: ' + JSON.stringify(rounds));
  assert.ok(rounds.primary !== undefined && rounds.replica !== undefined);

  // Copies outside the live servers keep the payloads until someone deletes them.
  const kept = stages.at(-1);
  assert.equal(kept.witness, true);
  assert.equal(kept.archive, true);
  assert.deepEqual(kept.backup, ['heap', 'toast']);
  // Full page images written after the purge carry the old row versions into new WAL.
  const archivedAfter = holding(archive);
  t.diagnostic(
    `Archived segments with a payload: before the purge ${JSON.stringify(archivedBefore)}, ` +
      `at the end ${JSON.stringify(archivedAfter)}`,
  );
  assert.ok(archivedAfter.some((name) => !archivedBefore.includes(name)));
  assert.deepEqual(holding(received), archivedAfter);
  t.diagnostic(`Backup files with a payload: ${JSON.stringify(holding(backup))}`);

  // Server log: a literal payload in a failed statement is logged with the statement.
  // A payload sent as a bind parameter is not logged by default.
  const failed = primary.attempt(
    `SELECT submit('not-a-uuid', 'ab', convert_to('${logged}', 'UTF8'))`,
    'a_phone',
  );
  assert.equal(failed.status, 3);
  const parameter = primary.attempt(
    `SELECT submit($1, $2, convert_to($3, 'UTF8')) \\bind not-a-uuid ab ${bound} \\g`,
    'a_phone',
  );
  assert.equal(parameter.status, 3);
  assert.match(parameter.stderr, /invalid input syntax for type uuid/);
  const log = readFileSync(join(primary.root, 'server.log'), 'utf8');
  assert.ok(log.includes(logged));
  assert.ok(!log.includes(bound));
  assert.ok(!log.includes(inline) && !log.includes(toasted));
  assert.equal(primary.sql('SHOW log_parameter_max_length_on_error'), '0');

  // Deleting the copies is the only step that removes them here.
  witness.kill();
  await witness.exited;
  for (const directory of [backup, archive, received]) {
    rmSync(directory, { recursive: true });
    assert.equal(existsSync(directory), false);
  }
  mkdirSync(archive);
});

test('without WAL recycling a checkpoint removes old segments instead of keeping them', async (t) => {
  const db = database(t, undefined, { settings: () => ['autovacuum = off', 'wal_recycle = off'] });
  db.load('expiry.sql');
  const id = uuid7(0, 1);
  const needle = `SYNTHETIC-RETENTION-19-norecycle-${run}`;
  assert.equal(
    db.sql(`SELECT submit('${id}', 'ab', convert_to('${needle}', 'UTF8'))`, 'a_phone'),
    't',
  );
  db.sql('CHECKPOINT');
  db.sql('UPDATE clock SET now = t(168)');
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
  db.sql('VACUUM FULL messages');
  db.sql('CHECKPOINT');
  assert.ok(scan(db.data, needle).every((path) => path.startsWith('pg_wal/')));
  let switches = 0;
  while (scan(db.data, needle).length && switches < 12) {
    db.sql('SELECT pg_switch_wal()');
    db.sql('CHECKPOINT');
    switches++;
  }
  t.diagnostic(`Switches until no live WAL held the payload without recycling: ${switches}`);
  assert.deepEqual(scan(db.data, needle), []);
});
