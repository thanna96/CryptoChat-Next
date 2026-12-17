/* eslint-disable @typescript-eslint/no-explicit-any */
// Database lifecycle: clean install, repeat runs, concurrent starts, upgrades with data present,
// migrations that arrive out of order, and migrations interrupted by a killed process or database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { limits } from '@cryptochat/contracts/live';
import { startCluster, stopCluster, type Cluster } from '../src/cluster.ts';
import { cryptoDeviceId, keyed, sha256 } from '../src/context.ts';
import { connect, migrate, readMigrations, type Db } from '../src/db.ts';
import { startService } from '../src/service.ts';
import { heldClock, migrationSet, shippedMigrations } from './stack.ts';

function fresh(t: TestContext) {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const state: { cluster: Cluster; pools: Db[] } = {
    cluster: startCluster(join(root, 'data'), { log: join(root, 'server.log') }),
    pools: [],
  };
  const pool = () => {
    const db = connect(state.cluster.socket);
    state.pools.push(db);
    return db;
  };
  t.after(async () => {
    await Promise.allSettled(state.pools.map((db) => db.end()));
    state.cluster.stop();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, state, pool };
}

const tables = async (db: Db) =>
  (
    await db.query<{ name: string }>(
      "select tablename as name from pg_tables where schemaname = 'public' order by 1",
    )
  ).rows.map((row) => row.name);

const recorded = async (db: Db) =>
  (await db.query<{ name: string }>('select name from schema_migrations order by name')).rows.map(
    (row) => row.name,
  );

const until = async (check: () => Promise<boolean>, what: string) => {
  // Waits for a condition, not for time. The bound only stops a broken test from hanging.
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.fail('timed out waiting for ' + what);
};

test('a clean install applies every migration once and a repeat run changes nothing', async (t) => {
  const { pool } = fresh(t);
  const db = pool();
  const all = shippedMigrations();
  assert.deepEqual(await migrate(db), all);
  assert.deepEqual(await migrate(db), []);
  assert.deepEqual(await recorded(db), all);
  const { rows } = await db.query('select name, checksum from schema_migrations order by name');
  const files = readMigrations();
  assert.deepEqual(
    rows,
    files.map((file) => ({ name: file.name, checksum: file.checksum })),
  );
});

test('two services starting at once on an empty database migrate it once', async (t) => {
  const { root, state, pool } = fresh(t);
  const start = () =>
    startService({
      databaseHost: state.cluster.socket,
      port: 0,
      sweepMs: 0,
      clock: heldClock(),
      webRoot: join(root, 'web'),
    });
  const [one, two] = await Promise.all([start(), start()]);
  t.after(async () => {
    await one.close();
    await two.close();
  });
  const db = pool();
  assert.deepEqual(await recorded(db), shippedMigrations());
  assert.ok(one.context.secret.equals(two.context.secret), 'one service secret');
  // Two runners at once outside the service as well: one applies, the other finds nothing.
  const { state: other, pool: otherPool } = fresh(t);
  void other;
  const [a, b] = await Promise.all([migrate(otherPool()), migrate(otherPool())]);
  assert.deepEqual([...a, ...b].sort(), shippedMigrations());
  assert.ok(a.length === 0 || b.length === 0);
});

test('an upgrade from the 004 schema keeps accounts, contacts, sessions and messages', async (t) => {
  const { root, state, pool } = fresh(t);
  const db = pool();
  const previous = shippedMigrations().filter((name) => name < '005');
  assert.equal(previous.length, 4);
  assert.deepEqual(await migrate(db, migrationSet(root, previous)), previous);
  // A database as the 004 release left it, written with that release's columns only.
  const clock = heldClock();
  const now = clock.now();
  const secret = Buffer.alloc(32, 7);
  const ada = crypto.randomUUID();
  const bea = crypto.randomUUID();
  const [low, high] = [ada, bea].sort() as [string, string];
  const installation = { [ada]: crypto.randomUUID(), [bea]: crypto.randomUUID() };
  const sessions = {
    [ada]: 'session-ada-' + 'a'.repeat(30),
    [bea]: 'session-bea-' + 'b'.repeat(30),
  };
  const conversation = crypto.randomUUID();
  const message = crypto.randomUUID();
  await db.query('insert into service_secret (id, hmac_key) values (true, $1)', [secret]);
  for (const [id, name] of [
    [ada, 'ada'],
    [bea, 'bea'],
  ] as const) {
    const email = name + '@example.invalid';
    await db.query(
      `insert into accounts (id, email, email_hash, username, generation, created_at)
       values ($1, $2, $3, $4, 1, $5)`,
      [id, email, keyed(secret, 'email:' + email), name, now - 100],
    );
    await db.query(
      `insert into installations (id, account_id, kind, generation, status, request_id, device_id, enrolled_at)
       values ($1, $2, 'browser', 1, 'active', $3, $4, $5)`,
      [installation[id], id, crypto.randomUUID(), cryptoDeviceId(installation[id]!), now - 100],
    );
    await db.query(
      'insert into sessions (token_hash, installation_id, created_at) values ($1, $2, $3)',
      [sha256(sessions[id]!), installation[id], now - 100],
    );
  }
  await db.query(
    `insert into conversations (id, low, high, status, requester, low_verified_peer, low_verified_own,
       high_verified_peer, high_verified_own, updated_at)
     values ($1, $2, $3, 'accepted', $2, 1, 1, 1, 1, $4)`,
    [conversation, low, high, now - 50],
  );
  await db.query(
    `insert into messages (id, seq, conversation_id, sender_account, recipient_account,
       recipient_installation, ciphertext, ciphertext_hash, accepted_at, deadline)
     values ($1, nextval('change_seq'), $2, $3, $4, $5, $6, 'hash', $7, $8)`,
    [
      message,
      conversation,
      ada,
      bea,
      installation[bea],
      { opaque: 'synthetic' },
      now - 10,
      now - 10 + limits.unreadSeconds,
    ],
  );

  // The current service upgrades it on start.
  const service = await startService({
    databaseHost: state.cluster.socket,
    port: 0,
    sweepMs: 0,
    mailSink: true,
    clock,
    webRoot: join(root, 'web'),
  });
  t.after(() => service.close());
  assert.deepEqual(await recorded(db), shippedMigrations());
  const call = async (method: string, path: string, session?: string, body?: unknown) => {
    const response = await fetch(service.url + '/api' + path, {
      method,
      headers: {
        ...(session ? { authorization: 'Bearer ' + session } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  assert.equal((await call('GET', '/me', sessions[ada])).body.username, 'ada');
  const contacts = await call('GET', '/contacts', sessions[ada]);
  assert.equal(contacts.body[0].username, 'bea');
  assert.equal(contacts.body[0].canMessage, true);
  const inbox = await call('GET', '/sync', sessions[bea]);
  assert.deepEqual(
    inbox.body.messages.map((m: any) => m.messageId),
    [message],
  );
  // The old service secret still matches the old address hash, so sign-in finds the account.
  await call('POST', '/auth/code', undefined, { email: 'ada@example.invalid' });
  const mail = await (await fetch(service.url + '/dev/mail.json')).json();
  const verified = await call('POST', '/auth/verify', undefined, {
    email: 'ada@example.invalid',
    code: mail.messages[0].code,
  });
  assert.deepEqual(verified.body.account, { username: 'ada' });
  assert.equal(verified.body.installation.installationId, installation[ada]);
});

test('a migration that arrives with a lower number than one applied runs after it', async (t) => {
  const { root, pool } = fresh(t);
  const db = pool();
  const base = shippedMigrations().filter((name) => name < '005');
  const later = { '806_later.sql': 'create table later_rows (id int);' };
  const earlier = { '805_earlier.sql': 'create table earlier_rows (id int);' };
  assert.deepEqual(await migrate(db, migrationSet(root, base, later)), [...base, '806_later.sql']);
  assert.deepEqual(await migrate(db, migrationSet(root, base, { ...later, ...earlier })), [
    '805_earlier.sql',
  ]);
  assert.ok((await tables(db)).includes('earlier_rows'));

  // The shipped pair: a database that took 007 from its branch first, then 006 from main.
  const { root: root3, pool: pool3 } = fresh(t);
  const db3 = pool3();
  const shipped = shippedMigrations();
  const withoutPrivacy = shipped.filter((name) => !name.startsWith('006'));
  assert.deepEqual(await migrate(db3, migrationSet(root3, withoutPrivacy)), withoutPrivacy);
  const late = shipped.filter((name) => name.startsWith('006'));
  assert.deepEqual(await migrate(db3, migrationSet(root3, shipped)), late);

  // The rule authors follow: never depend on a higher number. On a fresh database this file runs
  // before 806 and fails, and nothing at all is applied.
  const { root: root2, pool: pool2 } = fresh(t);
  const db2 = pool2();
  const dependent = { '805_earlier.sql': 'insert into later_rows values (5);' };
  await assert.rejects(migrate(db2, migrationSet(root2, base, { ...later, ...dependent })));
  assert.deepEqual(await tables(db2), []);
});

test('edited, missing, misnamed and duplicate migrations are refused', async (t) => {
  const { root, pool } = fresh(t);
  const db = pool();
  const base = shippedMigrations().filter((name) => name < '005');
  const directory = migrationSet(root, base, {
    '805_extra.sql': 'create table extra_rows (id int);',
  });
  await migrate(db, directory);

  writeFileSync(join(directory, '805_extra.sql'), 'create table extra_rows (id bigint);');
  await assert.rejects(migrate(db, directory), /805_extra.sql changed/);
  // A checkout with CRLF line endings is the same file.
  writeFileSync(join(directory, '805_extra.sql'), 'create table extra_rows (id int);');
  writeFileSync(
    join(directory, '001_initial.sql'),
    readMigrations(directory)
      .find((m) => m.name === '001_initial.sql')!
      .sql.replaceAll('\n', '\r\n'),
  );
  assert.deepEqual(await migrate(db, directory), []);

  unlinkSync(join(directory, '805_extra.sql'));
  await assert.rejects(migrate(db, directory), /does not: 805_extra.sql/);

  const misnamed = migrationSet(root, base, { '8_bad.sql': 'select 1;' });
  assert.throws(() => readMigrations(misnamed), /8_bad.sql must be named/);
  const duplicate = migrationSet(root, base, { '004_other.sql': 'select 1;' });
  assert.throws(() => readMigrations(duplicate), /share a number/);

  // A database from before checksums were recorded gets them on its next run.
  const { pool: oldPool } = fresh(t);
  const old = oldPool();
  await migrate(old);
  await old.query('alter table schema_migrations drop column checksum');
  assert.deepEqual(await migrate(old), []);
  const { rows } = await old.query(
    'select count(*)::int as n from schema_migrations where checksum is null',
  );
  assert.equal(rows[0].n, 0);
});

const child = fileURLToPath(new URL('./fixtures/migrate.ts', import.meta.url));
// The first statements run, then the migration waits on a lock the test holds.
const blocking = {
  '900_interrupted.sql': [
    'create table half_done (id int);',
    'insert into half_done values (1);',
    'select pg_advisory_lock(4242);',
    'create table after_wait (id int);',
  ].join('\n'),
};

async function startBlockedMigration(root: string, socket: string, db: Db) {
  const directory = migrationSet(root, shippedMigrations(), blocking);
  // Released by the test before teardown ends the pool, which waits for checked-out clients.
  const holder = await db.connect();
  await holder.query('select pg_advisory_lock(4242)');
  const proc = spawn(process.execPath, [child, socket, directory], { stdio: 'pipe' });
  const exited = new Promise<number | null>((done) => proc.once('exit', (code) => done(code)));
  await until(async () => {
    const { rowCount } = await db.query(
      "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%half_done%'",
    );
    return Boolean(rowCount);
  }, 'the migration to block');
  return { directory, holder, proc, exited };
}

test('a migration killed part way leaves nothing and the next start completes it', async (t) => {
  const { root, state, pool } = fresh(t);
  const watcher = pool();
  const { directory, holder, proc, exited } = await startBlockedMigration(
    root,
    state.cluster.socket,
    watcher,
  );
  proc.kill('SIGKILL');
  await exited;
  assert.deepEqual(await tables(watcher), [], 'nothing committed, not even schema_migrations');

  // The next start waits for the dead run's transaction to end, then applies everything.
  const next = migrate(pool(), directory);
  await holder.query('select pg_advisory_unlock(4242)');
  const applied = await next;
  assert.deepEqual(applied, [...shippedMigrations(), '900_interrupted.sql']);
  assert.equal((await watcher.query('select count(*)::int as n from half_done')).rows[0].n, 1);
  assert.ok((await tables(watcher)).includes('after_wait'));
  holder.release();
});

test('a database stopped part way through a migration recovers without it', async (t) => {
  const { root, state, pool } = fresh(t);
  const watcher = pool();
  const { directory, holder, exited } = await startBlockedMigration(
    root,
    state.cluster.socket,
    watcher,
  );
  // An immediate stop skips the checkpoint, so the next start replays the log as after a crash.
  stopCluster(state.cluster.bin, state.cluster.data, 'immediate');
  assert.notEqual(await exited, 0, 'the migration failed with its connection');
  holder.release(true);
  state.cluster = startCluster(state.cluster.data, { log: join(root, 'server.log') });
  const db = pool();
  assert.deepEqual(await tables(db), []);
  assert.deepEqual(await migrate(db, directory), [...shippedMigrations(), '900_interrupted.sql']);
  assert.equal((await db.query('select count(*)::int as n from half_done')).rows[0].n, 1);
});
