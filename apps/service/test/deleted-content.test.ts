/* eslint-disable @typescript-eslint/no-explicit-any */
// What stays in the database after a purge: table files, the sync log and a copy restored to an
// earlier moment. Also that a commit is never acknowledged before it is durable.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect as dial, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pg from 'pg';
import { connect, transaction } from '../src/db.ts';
import { rewriteLockMs, rewritePurged, rewriteSeconds, sweep } from '../src/messages.ts';
import { startService } from '../src/service.ts';
import { fromEnrollment, uuid7 } from './harness.ts';
import { stack, type Stack } from './stack.ts';

const day = 86_400;
const psql = (s: Stack, args: string[], database = s.cluster.database) =>
  execFileSync(
    join(s.cluster.bin, 'psql'),
    ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-h', s.cluster.socket, '-U', s.cluster.user]
      .concat(['-d', database])
      .concat(args),
    { encoding: 'utf8' },
  ).trim();

/** Whether the bytes are in the table's file, its overflow file included. */
function onDisk(s: Stack, table: string, text: string) {
  psql(s, ['-c', 'checkpoint']);
  const files = psql(s, [
    '-c',
    `select pg_relation_filepath(oid) from pg_class where oid = '${table}'::regclass
       or oid = (select reltoastrelid from pg_class where oid = '${table}'::regclass)`,
  ]).split('\n');
  return files.some((file) => readFileSync(join(s.cluster.data, file)).includes(text));
}

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let tries = 0; tries < 100; tries += 1) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(what);
}

test('the sweep clears purged ciphertext and addresses from the table files', async (t) => {
  const s = await stack(t);
  const ada = await s.person('ada');
  const bea = await s.person('bea');
  const conversation = await s.connect(ada, bea);
  const marker = 'purged-' + crypto.randomUUID();
  const send = async (body: string) => {
    const id = uuid7(s.clock.now());
    const sent = await s.call('PUT', `/conversations/${conversation}/messages/${id}`, {
      session: ada.session,
      body: { ciphertext: { body } },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  };
  await send('x'.repeat(300));
  await send(marker);
  await send(marker + 'y'.repeat(200));
  // Kept in the overflow table, uncompressed enough to find.
  await send(marker + Array.from({ length: 400 }, () => crypto.randomUUID()).join(''));
  s.clock.offset += 6 * day;
  // A message that is still live shares the table with the purged ones.
  await send('z'.repeat(300));
  assert.ok(onDisk(s, 'messages', marker), 'the marker is findable before the purge');

  s.clock.offset += 1 * day;
  await s.call('GET', '/sync', { session: ada.session });
  assert.equal(
    psql(s, ['-c', 'select count(*) from messages where ciphertext is not null']),
    '1',
    'only the live message keeps a payload',
  );
  assert.ok(onDisk(s, 'messages', marker), 'a purge alone leaves the bytes in the file');

  await s.service.close();
  const swept = await startService({
    databaseHost: s.cluster.socket,
    database: s.cluster.database,
    databaseUser: s.cluster.user,
    port: 0,
    clock: s.clock,
    sweepMs: 100,
    webRoot: join(s.root, 'web'),
  });
  try {
    // The first sweep after a start vacuums too, so a stop in between loses nothing.
    await until(() => !onDisk(s, 'messages', marker), 'the first sweep clears the file');
    const deleted = await fetch(swept.url + '/api/account', {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + bea.session },
    });
    assert.equal(deleted.status, 204);
    s.clock.offset += rewriteSeconds;
    await until(() => !onDisk(s, 'accounts', bea.email), 'a later sweep clears the address');
  } finally {
    await swept.close();
  }
});

/** One purged message, and a session outside the service that is open meanwhile. */
async function purgedBeside(t: Parameters<typeof stack>[0], open: string[]) {
  const s = await stack(t);
  const ada = await s.person('ada');
  const conversation = await s.connect(ada, await s.person('bea'));
  const marker = 'purged-' + crypto.randomUUID();
  const sent = await s.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(s.clock.now())}`,
    { session: ada.session, body: { ciphertext: { body: marker } } },
  );
  assert.equal(sent.status, 200);
  const context = s.service.context;
  // The rewrite after a start is over, so only this purge asks for one.
  await rewritePurged(context);
  const other = new pg.Client({
    host: s.cluster.socket,
    database: s.cluster.database,
    user: s.cluster.user,
    port: 5432,
  });
  await other.connect();
  for (const statement of open) await other.query(statement);
  s.clock.offset += 8 * day;
  await sweep(context);
  return { s, ada, marker, context, other };
}

test('a rewrite beside an older open session is repeated once that session is gone', async (t) => {
  const { s, marker, context, other } = await purgedBeside(t, [
    'begin isolation level repeatable read',
    'select count(*) from conversations',
  ]);
  try {
    await rewritePurged(context);
    assert.ok(onDisk(s, 'messages', marker), 'PostgreSQL keeps what the session could still see');
    assert.equal(context.purged.pending, true);
  } finally {
    await other.end();
  }
  s.clock.offset += rewriteSeconds;
  await rewritePurged(context);
  assert.ok(!onDisk(s, 'messages', marker));
  assert.equal(context.purged.pending, false);
});

test('a rewrite that cannot get its lock gives up quickly and is tried again', async (t) => {
  const { s, ada, marker, context, other } = await purgedBeside(t, [
    'begin',
    'select count(*) from messages',
  ]);
  try {
    const started = Date.now();
    const rewrite = assert.rejects(rewritePurged(context), { code: '55P03' });
    await new Promise((done) => setTimeout(done, 100));
    assert.equal((await s.call('GET', '/sync', { session: ada.session })).status, 200);
    await rewrite;
    assert.ok(Date.now() - started < rewriteLockMs + 5_000, 'requests wait no longer than that');
    assert.equal(context.purged.pending, true);
  } finally {
    await other.end();
  }
  await rewritePurged(context);
  assert.ok(!onDisk(s, 'messages', marker));
  assert.equal(context.purged.pending, false);
  const { rows } = await context.db.query('show lock_timeout');
  assert.equal((rows[0] as any).lock_timeout, '0', 'no request inherits the short timeout');
});

test('a database connection cut while in use fails its work and not the process', async (t) => {
  const s = await stack(t);
  // A socket in between, whose connections can be cut without a word, as a dying host cuts them.
  const directory = mkdtempSync('/tmp/cryptochat-test-');
  const open = new Set<Socket>();
  const name = '.s.PGSQL.5432';
  const between = createServer((near) => {
    const far = dial(join(s.cluster.socket, name));
    open.add(near);
    for (const socket of [near, far]) socket.on('error', () => undefined);
    near.pipe(far).pipe(near);
  });
  await new Promise<void>((ready) => between.listen(join(directory, name), ready));
  const { database, user } = s.cluster;
  const db = connect({ socket: directory, database, user }, { log: () => undefined });
  const other = new pg.Client({ host: s.cluster.socket, database, user, port: 5432 });
  await other.connect();
  try {
    await other.query('begin');
    await other.query('lock table messages in access exclusive mode');
    const purged = { pending: true, rewrittenAt: 0 };
    const works = [
      () => rewritePurged({ ...s.service.context, db, purged }),
      () => transaction(db, (tx) => tx.query('select count(*) from messages')),
    ];
    for (const work of works) {
      const failed = assert.rejects(work(), /Connection terminated/);
      await new Promise((done) => setTimeout(done, 200));
      for (const socket of open) socket.destroy();
      open.clear();
      await failed;
    }
    assert.equal(purged.pending, true, 'the next sweep rewrites');
    assert.equal((await db.query('select 1')).rowCount, 1, 'the pool opens a new connection');
  } finally {
    await other.end();
    await db.end();
    between.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the sync log forgets a message together with its record', async (t) => {
  const s = await stack(t);
  const ada = await s.person('ada');
  const bea = await s.person('bea');
  const conversation = await s.connect(ada, bea);
  const old = uuid7(s.clock.now());
  const send = (id: string) =>
    s.call('PUT', `/conversations/${conversation}/messages/${id}`, {
      session: ada.session,
      body: { ciphertext: { a: 1 } },
    });
  assert.equal((await send(old)).status, 200);
  await s.call('GET', '/sync', { session: bea.session });
  await s.call('POST', `/messages/${old}/read`, {
    session: bea.session,
    body: { readAt: s.clock.now() },
  });
  s.clock.offset += 10 * day;
  const recent = uuid7(s.clock.now());
  assert.equal((await send(recent)).status, 200);
  const named = (id: string) =>
    Number(psql(s, ['-c', `select count(*) from changes where ref = '${id}'`]));
  assert.ok(named(old) > 0, 'kept while a client may still need the notice');
  s.clock.offset += 4 * day;
  await s.call('GET', '/sync', { session: ada.session });
  assert.equal(psql(s, ['-c', 'select count(*) from messages']), '1');
  assert.equal(named(old), 0);
  assert.ok(named(recent) > 0);
});

test('a role default cannot make commits answer before they are durable', async (t) => {
  const s = await stack(t);
  psql(s, ['-c', `alter role ${s.cluster.user} set synchronous_commit = off`]);
  await s.restart();
  const { rows } = await s.service.context.db.query('show synchronous_commit');
  assert.equal((rows[0] as any).synchronous_commit, 'on');
});

test('the script for an older copy leaves nobody signed in, nothing readable and no trust', async (t) => {
  const s = await stack(t);
  const ada = await s.person('ada');
  const bea = await s.person('bea');
  const conversation = await s.connect(ada, bea);
  const id = uuid7(s.clock.now());
  await s.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: ada.session,
    body: { ciphertext: { a: 1 } },
  });
  // The copy is taken here. Afterwards Ada replaces a browser that was stolen.
  await s.service.close();
  psql(s, ['-c', `create database older template ${s.cluster.database}`], 'postgres');
  await s.restart();
  const signed = await s.signIn(ada.email);
  const replaced = await s.call('POST', '/installations', {
    body: {
      grant: signed.grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: ada.installationId,
        generation: ada.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(replaced.status, 201);
  const current = fromEnrollment('ada', ada.email, replaced.body);

  psql(s, ['-f', fileURLToPath(new URL('../sql/reopen-older-copy.sql', import.meta.url))], 'older');
  const reopened = await startService({
    databaseHost: s.cluster.socket,
    database: 'older',
    databaseUser: s.cluster.user,
    port: 0,
    clock: s.clock,
    sweepMs: 0,
    webRoot: join(s.root, 'web'),
  });
  try {
    const code = async (session: string) => {
      const answer = await fetch(reopened.url + '/api/me', {
        headers: { authorization: 'Bearer ' + session },
      });
      return [answer.status, ((await answer.json()) as any).error?.code];
    };
    assert.deepEqual(await code(ada.session), [401, 'installation_retired'], 'the stolen browser');
    assert.deepEqual(await code(bea.session), [401, 'installation_retired']);
    // Unknown to the copy. The client erases itself on this answer too.
    assert.deepEqual(await code(current.session), [401, 'unauthenticated']);
    const left = (sql: string) => psql(s, ['-c', sql], 'older');
    assert.equal(left('select count(*) from messages where ciphertext is not null'), '0');
    assert.equal(left('select count(*) from messages where not cleared'), '0');
    assert.equal(
      left(`select count(*) from conversations where low_verified_peer + low_verified_own
              + high_verified_peer + high_verified_own > 0`),
      '0',
    );
    for (const table of ['device_keys', 'cross_signing_keys', 'endorsements', 'grants']) {
      assert.equal(left(`select count(*) from ${table}`), '0', table);
    }
  } finally {
    await reopened.close();
  }
});
