/* eslint-disable @typescript-eslint/no-explicit-any */
// Expired and cleared content stays gone across an upgrade from every earlier schema that had
// messages (#14), and no migration can write a payload back. Synthetic rows only.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { limits } from '@cryptochat/contracts/live';
import { startCluster } from '../src/cluster.ts';
import { cryptoDeviceId, keyed, sha256 } from '../src/context.ts';
import { connect, migrate } from '../src/db.ts';
import { startService } from '../src/service.ts';
import { heldClock, migrationSet, migrationsDirectory, shippedMigrations } from './stack.ts';

/** Earlier schemas that already held messages: every shipped prefix from 004 on. */
const earlier = () => {
  const names = shippedMigrations();
  return names
    .map((_, i) => names.slice(0, i + 1))
    .filter((prefix) => prefix.at(-1)! >= '004' && prefix.length < names.length);
};

async function upgradeFrom(t: TestContext, previous: string[]) {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const cluster = startCluster(join(root, 'data'), { log: join(root, 'server.log') });
  const db = connect(cluster.socket);
  t.after(async () => {
    await db.end().catch(() => undefined);
    cluster.stop();
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(await migrate(db, migrationSet(root, previous)), previous);

  const clock = heldClock();
  const now = clock.now();
  const secret = Buffer.alloc(32, 9);
  const ada = crypto.randomUUID();
  const bea = crypto.randomUUID();
  const [low, high] = [ada, bea].sort() as [string, string];
  const installation = { [ada]: crypto.randomUUID(), [bea]: crypto.randomUUID() };
  const sessions = {
    [ada]: 'session-ada-' + 'c'.repeat(30),
    [bea]: 'session-bea-' + 'd'.repeat(30),
  };
  await db.query('insert into service_secret (id, hmac_key) values (true, $1)', [secret]);
  for (const [id, name] of [
    [ada, 'ada'],
    [bea, 'bea'],
  ] as const) {
    const email = name + '@example.invalid';
    await db.query(
      `insert into accounts (id, email, email_hash, username, generation, created_at)
       values ($1, $2, $3, $4, 1, $5)`,
      [id, email, keyed(secret, 'email:' + email), name, now - 30 * 86_400],
    );
    await db.query(
      `insert into installations (id, account_id, kind, generation, status, request_id, device_id, enrolled_at)
       values ($1, $2, 'browser', 1, 'active', $3, $4, $5)`,
      [
        installation[id],
        id,
        crypto.randomUUID(),
        cryptoDeviceId(installation[id]!),
        now - 30 * 86_400,
      ],
    );
    await db.query(
      'insert into sessions (token_hash, installation_id, created_at) values ($1, $2, $3)',
      [sha256(sessions[id]!), installation[id], now - 100],
    );
  }
  const conversation = crypto.randomUUID();
  await db.query(
    `insert into conversations (id, low, high, status, requester, low_verified_peer, low_verified_own,
       high_verified_peer, high_verified_own, updated_at)
     values ($1, $2, $3, 'accepted', $2, 1, 1, 1, 1, $4)`,
    [conversation, low, high, now - 50],
  );
  const insert = async (row: {
    ciphertext: unknown;
    acceptedAt: number;
    deadline: number;
    cleared?: boolean;
    fetchedAt?: number;
    readAt?: number;
  }) => {
    const id = crypto.randomUUID();
    await db.query(
      `insert into messages (id, seq, conversation_id, sender_account, recipient_account,
         recipient_installation, ciphertext, ciphertext_hash, accepted_at, deadline, fetched_at,
         read_at, cleared)
       values ($1, nextval('change_seq'), $2, $3, $4, $5, $6, 'hash', $7, $8, $9, $10, $11)`,
      [
        id,
        conversation,
        ada,
        bea,
        installation[bea],
        row.ciphertext,
        row.acceptedAt,
        row.deadline,
        row.fetchedAt ?? null,
        row.readAt ?? null,
        row.cleared ?? false,
      ],
    );
    return id;
  };
  const marker = (label: string) => ({ opaque: `synthetic ${label} payload` });
  const rows = {
    // Cleared before the upgrade: its payload is already gone.
    cleared: await insert({
      ciphertext: null,
      acceptedAt: now - 2 * 86_400,
      deadline: now - 86_400,
      cleared: true,
    }),
    // Unread past its unread deadline, not swept yet when the old service stopped.
    unreadDue: await insert({
      ciphertext: marker('unread due'),
      acceptedAt: now - limits.unreadSeconds - 60,
      deadline: now - 60,
    }),
    // Read, and past the seven days after its read.
    readDue: await insert({
      ciphertext: marker('read due'),
      acceptedAt: now - limits.readSeconds - 600,
      fetchedAt: now - limits.readSeconds - 500,
      readAt: now - limits.readSeconds - 400,
      deadline: now - 400,
    }),
    // Past the 14-day horizon: the record itself must go.
    ancient: await insert({
      ciphertext: null,
      acceptedAt: now - limits.unreadSeconds - limits.readSeconds - 10,
      deadline: now - limits.readSeconds,
      cleared: true,
    }),
    // A message still inside its lifetime, as a control.
    live: await insert({
      ciphertext: marker('live'),
      acceptedAt: now - 30,
      deadline: now - 30 + limits.unreadSeconds,
    }),
  };

  // The current service upgrades the database on start.
  const service = await startService({
    databaseHost: cluster.socket,
    port: 0,
    sweepMs: 0,
    mailSink: true,
    clock,
    webRoot: join(root, 'web'),
  });
  t.after(() => service.close());
  assert.deepEqual(
    (await db.query('select name from schema_migrations order by name')).rows.map(
      (r: any) => r.name,
    ),
    shippedMigrations(),
  );
  // The upgrade itself restored nothing: the cleared row is still empty.
  const raw = async (id: string) =>
    (await db.query('select ciphertext, cleared from messages where id = $1', [id])).rows[0];
  assert.deepEqual(await raw(rows.cleared), { ciphertext: null, cleared: true });

  const call = async (path: string, session: string) => {
    const response = await fetch(service.url + '/api' + path, {
      headers: { authorization: 'Bearer ' + session },
    });
    return (await response.json()) as any;
  };
  // The recipient gets only the live message; nothing expired is offered on the first sync.
  const inbox = await call('/sync', sessions[bea]!);
  assert.deepEqual(
    inbox.messages.map((m: any) => m.messageId),
    [rows.live],
  );
  // The sender's view reports every due message as cleared.
  const outbox = await call('/sync', sessions[ada]!);
  for (const id of [rows.cleared, rows.unreadDue, rows.readDue]) {
    const update = outbox.updates.find((u: any) => u.messageId === id);
    assert.equal(update?.cleared, true, id);
  }
  // In the database every due payload is gone and the record past the horizon is deleted.
  for (const id of [rows.cleared, rows.unreadDue, rows.readDue]) {
    assert.deepEqual(await raw(id), { ciphertext: null, cleared: true }, id);
  }
  assert.equal(await raw(rows.ancient), undefined);
  const dump = JSON.stringify(
    (await db.query('select ciphertext from messages where ciphertext is not null')).rows,
  );
  assert.ok(!dump.includes('unread due') && !dump.includes('read due'));
  assert.ok(dump.includes('synthetic live payload'));
}

for (const previous of earlier()) {
  test(`expired and cleared content stays gone after an upgrade from ${previous.at(-1)}`, async (t) => {
    await upgradeFrom(t, previous);
  });
}

test('no migration writes a message payload back or marks a cleared message live', () => {
  for (const name of shippedMigrations()) {
    const sql = readFileSync(join(migrationsDirectory, name), 'utf8')
      .replace(/--.*$/gm, '')
      .toLowerCase();
    assert.ok(!/insert\s+into\s+messages\b/.test(sql), `${name} inserts messages`);
    for (const statement of sql.split(';')) {
      if (!/update\s+messages\b/.test(statement)) continue;
      assert.ok(!/ciphertext\s*=\s*(?!null\b)/.test(statement), `${name} writes a payload`);
      assert.ok(!/cleared\s*=\s*false/.test(statement), `${name} revives a cleared message`);
      assert.ok(!/deadline\s*=/.test(statement), `${name} moves a deadline`);
    }
  }
});
