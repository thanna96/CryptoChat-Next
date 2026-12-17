/* eslint-disable @typescript-eslint/no-explicit-any */
// Privacy controls against the real service: what sign-out, account deletion, blocking and
// reporting leave behind, and that no readable text or sign-in secret reaches a log or an error.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { harness, uuid7, type Harness, type Person } from './harness.ts';

const day = 86_400;

// A unique synthetic phrase. The service must never store or log it outside a ciphertext field.
const markerId = crypto.randomUUID();
const marker = 'Synthetic marker phrase ' + markerId;

/** Stand-in ciphertext. The real client sends only SDK output; the service treats it as opaque. */
const ciphertext = (label: string) => ({ algorithm: 'test.opaque', body: label });

async function sendMessage(h: Harness, from: Person, conversation: string, label: string) {
  const id = uuid7(h.clock.now());
  const sent = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: from.session,
    body: { ciphertext: ciphertext(label) },
  });
  return { id, ...sent };
}

/** Every row of every table, as JSON text per table. */
async function dump(h: Harness) {
  const db = h.service.context.db;
  const { rows: tables } = await db.query<{ name: string }>(
    "select tablename as name from pg_tables where schemaname = 'public' order by tablename",
  );
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const { rows } = await db.query(`select * from "${name}"`);
    out[name] = JSON.stringify(rows, (_, value) =>
      Buffer.isBuffer(value) ? value.toString('hex') : value,
    );
  }
  return out;
}

function tablesContaining(tables: Record<string, string>, needle: string) {
  return Object.entries(tables)
    .filter(([, text]) => text.includes(needle))
    .map(([name]) => name);
}

async function count(h: Harness, sql: string, params: unknown[] = []) {
  const { rows } = await h.service.context.db.query<{ n: number }>(sql, params);
  return Number(rows[0]!.n);
}

async function uploadKeys(h: Harness, p: Person) {
  const uploaded = await h.call('POST', '/crypto/keys/upload', {
    session: p.session,
    body: {
      body: {
        device_keys: {
          user_id: p.userId,
          device_id: p.deviceId,
          algorithms: ['m.olm.v1.curve25519-aes-sha2'],
          keys: { ['ed25519:' + p.deviceId]: 'fake-ed-' + p.name },
          signatures: {},
        },
        one_time_keys: { 'signed_curve25519:AAAA': { key: 'k-' + p.name } },
      },
    },
  });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
}

test('account deletion leaves no row about the account and the same address starts afresh', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_del');
  const bea = await h.person('bea_del');
  const conversation = await h.connect(ada, bea);
  await uploadKeys(h, ada);
  await uploadKeys(h, bea);
  // Ada has a delivered and a queued message from Bea, sent one to Bea, queued a to-device
  // event for Bea, reported Bea and was reported by Bea.
  const delivered = await sendMessage(h, bea, conversation, 'to ada, delivered');
  assert.equal(delivered.status, 200);
  await h.call('GET', '/sync', { session: ada.session });
  assert.equal(
    (await h.call('POST', `/messages/${delivered.id}/delivered`, { session: ada.session })).status,
    204,
  );
  assert.equal((await sendMessage(h, bea, conversation, 'to ada, queued')).status, 200);
  assert.equal((await sendMessage(h, ada, conversation, 'to bea')).status, 200);
  await h.call('PUT', '/crypto/sendToDevice/m.test/txn-ada', {
    session: ada.session,
    body: { body: { messages: { [bea.userId]: { [bea.deviceId]: { note: 'opaque' } } } } },
  });
  await h.call('POST', `/contacts/${conversation}/report`, {
    session: ada.session,
    body: { reason: 'spam' },
  });
  await h.call('POST', `/contacts/${conversation}/report`, {
    session: bea.session,
    body: { reason: 'other' },
  });
  const beaCursor = (await h.call('GET', '/sync', { session: bea.session })).body.next;

  const { rows } = await h.service.context.db.query(
    'select email_hash from accounts where id = $1',
    [ada.accountId],
  );
  const emailHash = rows[0].email_hash as string;
  const deleted = await h.call('DELETE', '/account', { session: ada.session });
  assert.equal(deleted.status, 204);

  // Nothing names Ada: no account, installation, session, grant, code, key, contact, message,
  // to-device event, sync log row or report about her.
  const tables = await dump(h);
  // Only the fresh notices that tell Bea's crypto client to forget Ada's devices name her ID.
  const notices = await h.service.context.db.query(
    'select account_id, kind from changes where ref = $1',
    [ada.userId],
  );
  assert.ok(notices.rows.length > 0);
  for (const row of notices.rows)
    assert.deepEqual(row, { account_id: bea.accountId, kind: 'keys' });
  delete tables.changes;
  const log = await h.service.context.db.query(
    'select * from changes where ref is distinct from $1',
    [ada.userId],
  );
  tables.changes = JSON.stringify(log.rows);
  for (const needle of [
    ada.accountId,
    ada.installationId,
    ada.userId,
    ada.deviceId,
    ada.email,
    emailHash,
    '"ada_del"',
    conversation,
    delivered.id,
  ]) {
    assert.deepEqual(tablesContaining(tables, needle), [], needle);
  }
  assert.equal(await count(h, 'select count(*) as n from reports'), 1, 'only the report she made');
  assert.equal(
    await count(h, 'select count(*) as n from reports where reported_account = $1', [
      bea.accountId,
    ]),
    1,
  );
  // The development mail page forgets her address.
  const mail = (await (await fetch(h.base + '/dev/mail.json')).json()) as {
    messages: { to: string }[];
  };
  assert.ok(!mail.messages.some((m) => m.to === ada.email));

  // Her session is simply unknown now.
  const stale = await h.call('GET', '/sync', { session: ada.session });
  assert.equal(stale.status, 401);
  assert.equal(stale.body.error.code, 'unauthenticated');

  // Bea's view: the contact is gone, nothing of Ada's is queued for her, and she cannot send.
  const after = await h.call('GET', `/sync?since=${beaCursor}`, { session: bea.session });
  assert.deepEqual(after.body.contacts, []);
  assert.deepEqual(after.body.messages, []);
  assert.deepEqual(after.body.crypto.toDevice, []);
  assert.equal((await sendMessage(h, bea, conversation, 'too late')).status, 404);
  assert.equal(
    (await h.call('POST', '/contacts', { session: bea.session, body: { username: 'ada_del' } }))
      .status,
    404,
  );

  // The same address signs in to a new, empty account. Nothing comes back, and the old username
  // stays held: it answers as taken, so a new name is needed.
  const again = await h.signIn(ada.email);
  assert.equal(again.body.account, null);
  assert.equal(again.body.installation, null);
  const reuse = await h.call('POST', '/account', {
    body: { grant: again.grant, username: 'ada_del' },
  });
  assert.equal(reuse.body.error.code, 'username_taken');
  const fresh = await h.person('ada_new');
  assert.notEqual(fresh.accountId, ada.accountId);
  const full = await h.call('GET', '/sync', { session: fresh.session });
  assert.deepEqual(full.body.contacts, []);
  assert.deepEqual(full.body.messages, []);
  assert.deepEqual(full.body.updates, []);
  assert.deepEqual(full.body.crypto.toDevice, []);
});

test('sign-out keeps only the account and drops every payload addressed to the installation', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_out');
  const bea = await h.person('bea_out');
  const conversation = await h.connect(ada, bea);
  await uploadKeys(h, ada);
  const delivered = await sendMessage(h, bea, conversation, 'delivered');
  await h.call('GET', '/sync', { session: ada.session });
  await h.call('POST', `/messages/${delivered.id}/delivered`, { session: ada.session });
  const queued = await sendMessage(h, bea, conversation, 'queued');
  const mine = await sendMessage(h, ada, conversation, 'from ada');

  assert.equal((await h.call('POST', '/logout', { session: ada.session })).status, 204);
  const db = h.service.context.db;
  // Intended: the account (address, username), the retired installation and its session hash,
  // so the old session is answered with installation_retired.
  assert.equal(
    await count(h, 'select count(*) as n from accounts where id = $1', [ada.accountId]),
    1,
  );
  const installation = await db.query('select status from installations where id = $1', [
    ada.installationId,
  ]);
  assert.equal(installation.rows[0].status, 'retired');
  const stale = await h.call('GET', '/me', { session: ada.session });
  assert.equal(stale.body.error.code, 'installation_retired');
  // Gone: keys, queued to-device events and both payloads addressed to her.
  for (const table of ['device_keys', 'one_time_keys', 'fallback_keys', 'to_device']) {
    assert.equal(
      await count(h, `select count(*) as n from ${table} where installation_id = $1`, [
        ada.installationId,
      ]),
      0,
      table,
    );
  }
  assert.equal(
    await count(h, 'select count(*) as n from cross_signing_keys where account_id = $1', [
      ada.accountId,
    ]),
    0,
  );
  const payloads = await db.query<{ id: string; ciphertext: unknown; cleared: boolean }>(
    'select id, ciphertext, cleared from messages where id = any($1::uuid[])',
    [[delivered.id, queued.id, mine.id]],
  );
  const byId = Object.fromEntries(payloads.rows.map((row) => [row.id, row]));
  assert.equal(byId[delivered.id]!.ciphertext, null);
  assert.equal(byId[queued.id]!.ciphertext, null);
  assert.equal(byId[queued.id]!.cleared, true);
  // Her message to Bea is Bea's copy and is still delivered to Bea.
  assert.notEqual(byId[mine.id]!.ciphertext, null);
  const beaSync = await h.call('GET', '/sync', { session: bea.session });
  assert.ok(beaSync.body.messages.some((m: any) => m.messageId === mine.id));
  // Verification is cleared both ways and the contact stays.
  const contact = beaSync.body.contacts[0];
  assert.equal(contact.username, 'ada_out');
  assert.equal(contact.iVerified, false);
  assert.equal(contact.canMessage, false);
});

test('a block clears queued delivery both ways and an unblock never restores history', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_blk');
  const bea = await h.person('bea_blk');
  const conversation = await h.connect(ada, bea);
  const as = { session: ada.session };
  const bs = { session: bea.session };
  const old = await sendMessage(h, bea, conversation, 'before the block, delivered');
  await h.call('GET', '/sync', as);
  await h.call('POST', `/messages/${old.id}/delivered`, as);
  const toAda = await sendMessage(h, bea, conversation, 'before the block, queued for ada');
  const toBea = await sendMessage(h, ada, conversation, 'before the block, queued for bea');
  // Ada's device composed this before the block but only sends it later.
  const composedEarly = uuid7(h.clock.now() - 60);
  const beaCursor = (await h.call('GET', '/sync', bs)).body.next;

  h.clock.offset += 10;
  const blockedAt = h.clock.now();
  const blocked = await h.call('POST', `/contacts/${conversation}/block`, as);
  assert.equal(blocked.status, 200);
  assert.equal(blocked.body.state, 'blocked');
  assert.equal(blocked.body.clearedAt, blockedAt);
  assert.equal(blocked.body.canMessage, false);

  // Both queued envelopes lost their payload and are never delivered.
  const rows = await h.service.context.db.query<{ id: string; ciphertext: unknown }>(
    'select id, ciphertext from messages where id = any($1::uuid[])',
    [[toAda.id, toBea.id]],
  );
  assert.ok(rows.rows.every((row) => row.ciphertext === null));
  assert.deepEqual((await h.call('GET', '/sync', as)).body.messages, []);

  // Bea is not told: no state, boundary or update about the block.
  const beaView = await h.call('GET', `/sync?since=${beaCursor}`, bs);
  const seen = beaView.body.contacts[0];
  assert.equal(seen.state, 'accepted');
  assert.equal(seen.clearedAt, undefined);
  assert.equal(seen.canMessage, false);
  assert.ok(!beaView.body.updates.some((u: any) => u.messageId === toAda.id));
  assert.deepEqual(beaView.body.messages, []);

  // Neither can send. Bea asking again changes nothing and cannot accept anything.
  assert.equal((await sendMessage(h, bea, conversation, 'during')).body.error.code, 'not_verified');
  assert.equal((await sendMessage(h, ada, conversation, 'during')).body.error.code, 'blocked');
  const askAgain = await h.call('POST', '/contacts', { ...bs, body: { username: 'ada_blk' } });
  assert.equal(askAgain.status, 201);
  assert.equal(askAgain.body.state, 'accepted');
  assert.equal((await h.call('GET', '/contacts', as)).body[0].state, 'blocked');
  // Verification cannot be recorded while blocked.
  assert.equal(
    (
      await h.call('POST', `/contacts/${conversation}/verified`, {
        ...as,
        body: { peerGeneration: bea.generation },
      })
    ).body.error.code,
    'blocked',
  );

  // A block sends no report.
  assert.equal(await count(h, 'select count(*) as n from reports'), 0);

  h.clock.offset += 10;
  const unblocked = await h.call('POST', `/contacts/${conversation}/unblock`, as);
  // Same identities: the verified contact is restored without a new request.
  assert.equal(unblocked.body.state, 'accepted');
  assert.equal(unblocked.body.canMessage, true);
  assert.equal(unblocked.body.clearedAt, blockedAt, 'the boundary stays');

  // A send queued before the block is refused after the unblock; a new one goes through.
  const late = await h.call('PUT', `/conversations/${conversation}/messages/${composedEarly}`, {
    ...as,
    body: { ciphertext: ciphertext('queued before the block') },
  });
  assert.equal(late.status, 410);
  assert.equal(late.body.error.code, 'expired');
  const fresh = await sendMessage(h, bea, conversation, 'after the unblock');
  assert.equal(fresh.status, 200);
  // A full sync brings only the new message, never the earlier ones.
  const full = await h.call('GET', '/sync', as);
  assert.deepEqual(
    full.body.messages.map((m: any) => m.messageId),
    [fresh.id],
  );
});

test('blocks on both sides, pending requests and changed identities', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_two');
  const bea = await h.person('bea_two');
  const cid = await h.person('cid_two');
  const conversation = await h.connect(ada, bea);

  // Both block. One unblock leaves the other block in force.
  await h.call('POST', `/contacts/${conversation}/block`, { session: ada.session });
  await h.call('POST', `/contacts/${conversation}/block`, { session: bea.session });
  h.clock.offset += 5;
  const one = await h.call('POST', `/contacts/${conversation}/unblock`, { session: ada.session });
  assert.equal(one.body.state, 'accepted');
  assert.equal(one.body.canMessage, false);
  assert.equal((await sendMessage(h, ada, conversation, 'x')).body.error.code, 'not_verified');
  const two = await h.call('POST', `/contacts/${conversation}/unblock`, { session: bea.session });
  assert.equal(two.body.canMessage, true);

  // A blocked pending request: cancelling it must not lift the block, and asking again does
  // not reach the blocker as a new request.
  const asked = await h.call('POST', '/contacts', {
    session: cid.session,
    body: { username: 'ada_two' },
  });
  const pending = asked.body.conversationId;
  await h.call('POST', `/contacts/${pending}/block`, { session: ada.session });
  assert.equal(
    (await h.call('POST', `/contacts/${pending}/cancel`, { session: cid.session })).status,
    204,
  );
  const again = await h.call('POST', '/contacts', {
    session: cid.session,
    body: { username: 'ada_two' },
  });
  assert.equal(again.body.state, 'outgoing');
  const adaContacts = (await h.call('GET', '/contacts', { session: ada.session })).body;
  const fromCid = adaContacts.filter((c: any) => c.username === 'cid_two');
  assert.equal(fromCid.length, 1);
  assert.equal(fromCid[0].state, 'blocked');
  // The blocker cannot accept by mistake while blocked; declining removes the request and the block.
  assert.equal(
    (await h.call('POST', `/contacts/${pending}/accept`, { session: ada.session })).status,
    409,
  );

  // Bea changes identity while Ada has her blocked: the unblock never restores stale trust.
  h.clock.offset += 5;
  await h.call('POST', `/contacts/${conversation}/block`, { session: ada.session });
  await h.call('POST', '/logout', { session: bea.session });
  const { grant } = await h.signIn(bea.email);
  const enrolled = await h.call('POST', '/installations', {
    body: { grant, requestId: crypto.randomUUID(), kind: 'browser' },
  });
  assert.equal(enrolled.status, 201);
  const restored = await h.call('POST', `/contacts/${conversation}/unblock`, {
    session: ada.session,
  });
  assert.equal(restored.body.state, 'accepted');
  assert.equal(restored.body.iVerified, false);
  assert.equal(restored.body.canMessage, false);
});

test('a report stores only the account, a fixed reason and the time', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_rep');
  const bea = await h.person('bea_rep');
  const eve = await h.person('eve_rep');
  const conversation = await h.connect(ada, bea);
  assert.equal((await sendMessage(h, bea, conversation, marker)).status, 200);
  const report = (session: string | undefined, body: unknown, id = conversation) =>
    h.call('POST', `/contacts/${id}/report`, { session, body });

  // Unauthorized: no session, someone else's conversation, a made-up conversation.
  assert.equal((await report(undefined, { reason: 'spam' })).status, 401);
  assert.equal((await report(eve.session, { reason: 'spam' })).status, 404);
  assert.equal((await report(ada.session, { reason: 'spam' }, crypto.randomUUID())).status, 404);
  // Only a reason from the fixed list.
  assert.equal((await report(ada.session, { reason: marker })).status, 400);
  assert.equal((await report(ada.session, {})).status, 400);
  assert.equal(await count(h, 'select count(*) as n from reports'), 0);

  // Extra fields are ignored and never stored.
  const sent = await report(ada.session, {
    reason: 'harassment',
    text: marker,
    messageIds: [crypto.randomUUID()],
    screenshot: marker,
  });
  assert.equal(sent.status, 204);
  const { rows, fields } = await h.service.context.db.query('select * from reports');
  assert.deepEqual(
    fields.map((f) => f.name),
    ['id', 'reported_account', 'reason', 'created_at'],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reported_account, bea.accountId);
  assert.equal(rows[0].reason, 'harassment');
  assert.equal(Number(rows[0].created_at), h.clock.now());
  // The phrase exists only inside the opaque ciphertext of the message, nowhere else.
  const tables = await dump(h);
  assert.deepEqual(tablesContaining(tables, marker), ['messages']);
  assert.deepEqual(tablesContaining(tables, ada.accountId).includes('reports'), false);

  // Repeats within the retention period add nothing. The other person can report too.
  assert.equal((await report(ada.session, { reason: 'spam' })).status, 204);
  assert.equal(await count(h, 'select count(*) as n from reports'), 1);
  assert.equal((await report(bea.session, { reason: 'other' })).status, 204);
  assert.equal(await count(h, 'select count(*) as n from reports'), 2);

  // Support deletes one record by itself. The contact, the block state and the other report stay.
  await h.service.context.db.query('delete from reports where reported_account = $1', [
    bea.accountId,
  ]);
  assert.equal(await count(h, 'select count(*) as n from reports'), 1);
  assert.equal(
    (await h.call('GET', '/contacts', { session: ada.session })).body[0].canMessage,
    true,
  );

  // Retention: reports are deleted 30 days after they were made.
  const { purgeReports } = await import('../src/contacts.ts');
  h.clock.offset += 30 * day - 1;
  await purgeReports(h.service.context);
  assert.equal(await count(h, 'select count(*) as n from reports'), 1);
  h.clock.offset += 1;
  await purgeReports(h.service.context);
  assert.equal(await count(h, 'select count(*) as n from reports'), 0);
  // After the retention period a new report is possible again.
  assert.equal((await report(ada.session, { reason: 'spam' })).status, 204);
  assert.equal(await count(h, 'select count(*) as n from reports'), 1);
});

test('no message text, sign-in code or address reaches logs, error bodies or the database log', async (t) => {
  const captured: string[] = [];
  const originals = { error: console.error, warn: console.warn, log: console.log };
  for (const name of ['error', 'warn', 'log'] as const) {
    console[name] = (...args: unknown[]) => {
      captured.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '));
    };
  }
  t.after(() => Object.assign(console, originals));

  const h = await harness(t);
  const ada = await h.person('ada_log');
  const bea = await h.person('bea_log');
  const conversation = await h.connect(ada, bea);
  const codes = ((await (await fetch(h.base + '/dev/mail.json')).json()) as any).messages.map(
    (m: any) => m.code as string,
  );
  const bodies: string[] = [];
  const keep = (reply: { body: any }) => {
    bodies.push(JSON.stringify(reply.body));
    return reply;
  };

  keep(await sendMessage(h, ada, conversation, marker));
  // Malformed and hostile requests carrying the phrase in every slot the service reads.
  const raw = async (method: string, path: string, body?: string, session?: string) => {
    const response = await fetch(h.base + '/api' + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(session ? { authorization: 'Bearer ' + session } : {}),
      },
      body,
    });
    bodies.push(await response.text());
  };
  const enc = encodeURIComponent(marker);
  await raw('POST', '/auth/code', `{"email": "${marker}"`);
  await raw('POST', '/auth/verify', JSON.stringify({ email: ada.email, code: marker }));
  await raw('POST', '/account', JSON.stringify({ grant: marker, username: marker }));
  await raw('GET', `/users/${enc}`, undefined, ada.session);
  await raw('POST', '/contacts', JSON.stringify({ username: marker }), ada.session);
  await raw('POST', `/contacts/${enc}/block`, '{}', ada.session);
  await raw(
    'POST',
    `/contacts/${conversation}/report`,
    JSON.stringify({ reason: marker }),
    ada.session,
  );
  await raw('PUT', `/conversations/${conversation}/messages/${enc}`, '{}', ada.session);
  await raw(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    JSON.stringify({ ciphertext: { text: marker + '\u0000' } }),
    ada.session,
  );
  await raw(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    JSON.stringify({ ciphertext: { text: 'x'.repeat(70_000) + marker } }),
    ada.session,
  );
  await raw('POST', `/messages/${enc}/read`, JSON.stringify({ readAt: marker }), bea.session);
  await raw(
    'PUT',
    `/crypto/sendToDevice/${enc}/${enc}`,
    JSON.stringify({ body: marker }),
    ada.session,
  );
  await raw(
    'PUT',
    `/crypto/sendToDevice/m.test/${enc}`,
    JSON.stringify({ body: { messages: { [marker]: { [marker]: { t: '\u0000' } } } } }),
    ada.session,
  );
  await raw(
    'POST',
    '/crypto/keys/query',
    JSON.stringify({ body: { device_keys: { [marker]: [] } } }),
    ada.session,
  );
  await raw(
    'POST',
    '/crypto/keys/claim',
    JSON.stringify({ body: { one_time_keys: { [marker]: { [marker]: 'x' } } } }),
    ada.session,
  );
  await raw(
    'POST',
    '/crypto/keys/upload',
    JSON.stringify({ body: { one_time_keys: { [marker]: { key: marker + '\u0000' } } } }),
    ada.session,
  );
  await raw('GET', `/sync?since=${enc}`, undefined, ada.session);
  await raw('GET', '/me', undefined, marker.replaceAll(' ', '-'));

  // Codes are six digits, so look for them as whole numbers only.
  const hasCode = (text: string) =>
    codes.some((code: string) => new RegExp(`\\b${code}\\b`).test(text));
  for (const body of bodies) {
    assert.ok(!body.includes(markerId), 'an error body echoed the phrase: ' + body.slice(0, 120));
    assert.ok(!hasCode(body));
    assert.ok(!body.includes(ada.email));
  }
  const logged = captured.join('\n');
  assert.ok(!logged.includes(markerId), 'the service log holds the phrase');
  assert.ok(!logged.includes('Synthetic marker'), 'the service log holds part of the phrase');
  assert.ok(!hasCode(logged));
  assert.ok(!logged.includes('example.invalid'));

  // The cluster logs no statements, durations or parameters, so a failed statement shows its
  // text with placeholders only.
  const db = h.service.context.db;
  const setting = async (name: string) =>
    (await db.query(`select current_setting('${name}') as value`)).rows[0].value as string;
  assert.equal(await setting('log_statement'), 'none');
  assert.equal(await setting('log_min_duration_statement'), '-1');
  assert.equal(await setting('log_parameter_max_length_on_error'), '0');
  assert.equal(await setting('log_connections'), 'off');
  const dataDirectory = await setting('data_directory');
  const pgLog = readFileSync(join(dirname(dataDirectory), 'server.log'), 'utf8');
  assert.ok(pgLog.length > 0, 'the cluster log was read');
  // A log line may hold a truncated fragment, so look for the unique part alone.
  assert.ok(!pgLog.includes(markerId), 'the database log holds the phrase');
  assert.ok(!pgLog.includes('Synthetic marker'), 'the database log holds part of the phrase');
  assert.ok(!hasCode(pgLog));
  assert.ok(!pgLog.includes('example.invalid'));
});
