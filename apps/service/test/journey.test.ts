/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { Agent, request as httpRequest } from 'node:http';
import test from 'node:test';
import { harness, uuid7, type Person } from './harness.ts';

// Crypto bodies are opaque to the service. These stand-ins only have the shape the relay reads.
const deviceKeys = (p: Person) => ({
  user_id: p.userId,
  device_id: p.deviceId,
  algorithms: ['m.olm.v1.curve25519-aes-sha2'],
  keys: { ['ed25519:' + p.deviceId]: 'fake-ed-' + p.name },
  signatures: { [p.userId]: { ['ed25519:' + p.deviceId]: 'fake-sig' } },
});

test('two accounts meet, verify, exchange keys and chat with receipts', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea', 'iphone');
  const as = { session: ada.session };
  const bs = { session: bea.session };

  // Lookup is exact and normalized.
  assert.deepEqual((await h.call('GET', '/users/BEA', as)).body, { username: 'bea' });
  assert.equal((await h.call('GET', '/users/be', as)).body.error.code, 'username_invalid');
  assert.equal((await h.call('GET', '/users/beatrix', as)).status, 404);

  const initial = await h.call('GET', '/sync', bs);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.me.username, 'bea');
  const cursor = initial.body.next;

  // A pending long-poll wakes on the request.
  const waiting = h.call('GET', `/sync?since=${cursor}&wait=10`, bs);
  const asked = await h.call('POST', '/contacts', { ...as, body: { username: 'bea' } });
  assert.equal(asked.status, 201);
  assert.equal(asked.body.state, 'outgoing');
  assert.equal(asked.body.canMessage, false);
  const conversation = asked.body.conversationId;
  assert.equal(asked.body.roomId, `!${conversation}:cryptochat.invalid`);
  const woke = await waiting;
  assert.equal(woke.body.contacts[0].state, 'incoming');
  assert.equal(woke.body.contacts[0].username, 'ada');

  // Keys are not reachable before acceptance.
  await h.call('POST', '/crypto/keys/upload', {
    ...as,
    body: {
      body: {
        device_keys: deviceKeys(ada),
        one_time_keys: {
          'signed_curve25519:AAAA': { key: 'a1' },
          'signed_curve25519:AAAB': { key: 'a2' },
        },
        fallback_keys: { 'signed_curve25519:FFFF': { key: 'af', fallback: true } },
      },
    },
  });
  const early = await h.call('POST', '/crypto/keys/query', {
    ...bs,
    body: { body: { device_keys: { [ada.userId]: [] } } },
  });
  assert.deepEqual(early.body.device_keys, { [ada.userId]: {} });

  const accepted = await h.call('POST', `/contacts/${conversation}/accept`, bs);
  assert.equal(accepted.body.state, 'accepted');
  assert.equal(accepted.body.peerGeneration, 1);

  const afterAccept = await h.call('GET', `/sync?since=${woke.body.next}`, bs);
  assert.ok(afterAccept.body.crypto.deviceListsChanged.includes(ada.userId));
  const query = await h.call('POST', '/crypto/keys/query', {
    ...bs,
    body: { body: { device_keys: { [ada.userId]: [] } } },
  });
  assert.deepEqual(Object.keys(query.body.device_keys[ada.userId]), [ada.deviceId]);

  // Uploads must describe the caller.
  const forged = await h.call('POST', '/crypto/keys/upload', {
    ...bs,
    body: { body: { device_keys: deviceKeys(ada) } },
  });
  assert.equal(forged.status, 403);

  // Claims are exactly once, then the fallback key.
  const claim = () =>
    h.call('POST', '/crypto/keys/claim', {
      ...bs,
      body: { body: { one_time_keys: { [ada.userId]: { [ada.deviceId]: 'signed_curve25519' } } } },
    });
  const claims = await Promise.all([claim(), claim()]);
  const ids = claims.map((c) => Object.keys(c.body.one_time_keys[ada.userId][ada.deviceId])[0]);
  assert.notEqual(ids[0], ids[1]);
  const third = await claim();
  assert.deepEqual(Object.keys(third.body.one_time_keys[ada.userId][ada.deviceId]), [
    'signed_curve25519:FFFF',
  ]);
  const adaSync = await h.call('GET', '/sync', as);
  assert.equal(adaSync.body.crypto.oneTimeKeyCounts.signed_curve25519, 0);
  assert.deepEqual(adaSync.body.crypto.unusedFallbackKeyTypes, []);

  // To-device events repeat until a later cursor passes them, and a txn ID is idempotent.
  const event = {
    messages: { [ada.userId]: { [ada.deviceId]: { opaque: 'verification-start' } } },
  };
  for (let i = 0; i < 2; i += 1) {
    const sent = await h.call('PUT', '/crypto/sendToDevice/m.key.verification.request/txn1', {
      ...bs,
      body: { body: event },
    });
    assert.deepEqual(sent.body, {});
  }
  const d1 = await h.call('GET', `/sync?since=${adaSync.body.next}`, as);
  assert.equal(d1.body.crypto.toDevice.length, 1);
  assert.deepEqual(d1.body.crypto.toDevice[0], {
    sender: bea.userId,
    type: 'm.key.verification.request',
    content: { opaque: 'verification-start' },
  });
  const repeat = await h.call('GET', `/sync?since=${adaSync.body.next}`, as);
  assert.equal(repeat.body.crypto.toDevice.length, 1);
  const passed = await h.call('GET', `/sync?since=${d1.body.next}`, as);
  assert.equal(passed.body.crypto.toDevice.length, 0);

  // Messages need mutual verification.
  const early1 = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    {
      ...as,
      body: { ciphertext: { opaque: 'x' } },
    },
  );
  assert.equal(early1.body.error.code, 'not_verified');
  await h.call('POST', `/contacts/${conversation}/verified`, {
    ...as,
    body: { peerGeneration: 1 },
  });
  const half = await h.call('GET', '/contacts', bs);
  assert.equal(half.body[0].theyVerified, true);
  assert.equal(half.body[0].iVerified, false);
  const both = await h.call('POST', `/contacts/${conversation}/verified`, {
    ...bs,
    body: { peerGeneration: 1 },
  });
  assert.equal(both.body.canMessage, true);

  // Send, retry, conflict.
  const id = uuid7(h.clock.now());
  const ciphertext = { type: 'm.room.encrypted', body: 'opaque-bytes' };
  const sent = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    ...as,
    body: { ciphertext },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.messageId, id);
  const retry = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    ...as,
    body: { ciphertext },
  });
  assert.deepEqual(retry.body, sent.body);
  const changed = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    ...as,
    body: { ciphertext: { other: true } },
  });
  assert.equal(changed.status, 409);
  const big = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    {
      ...as,
      body: { ciphertext: 'x'.repeat(70_000) },
    },
  );
  assert.equal(big.status, 413);

  // Delivery and receipts.
  const inbox = await h.call('GET', `/sync?since=${passed.body.next}&wait=1`, bs);
  const envelope = inbox.body.messages.find((m: any) => m.messageId === id);
  assert.deepEqual(envelope.ciphertext, ciphertext);
  assert.equal(envelope.deadline, sent.body.deadline);
  const full = await h.call('GET', '/sync', bs);
  assert.equal(full.body.messages.length, 1, 'undelivered envelopes appear in a full sync');
  assert.equal((await h.call('POST', `/messages/${id}/delivered`, bs)).status, 204);
  const afterDelivered = await h.call('GET', '/sync', bs);
  assert.equal(afterDelivered.body.messages.length, 0);
  const status1 = await h.call('GET', `/sync?since=${d1.body.next}`, as);
  assert.equal(status1.body.updates.find((u: any) => u.messageId === id).status, 'delivered');
  // The sender cannot mark its own message.
  assert.equal((await h.call('POST', `/messages/${id}/delivered`, as)).status, 404);

  const readAt = h.clock.now();
  const read = await h.call('POST', `/messages/${id}/read`, { ...bs, body: { readAt } });
  assert.equal(read.body.outcome, 'recorded');
  const kept = await h.call('POST', `/messages/${id}/read`, {
    ...bs,
    body: { readAt: readAt + 5 },
  });
  assert.equal(kept.body.outcome, 'kept');
  const status2 = await h.call('GET', `/sync?since=${status1.body.next}`, as);
  const update = status2.body.updates.find((u: any) => u.messageId === id);
  assert.equal(update.status, 'read');
  assert.equal(update.deadline, read.body.deadline);
  assert.equal(update.cleared, false);

  // Email addresses never appear in any response.
  for (const response of [adaSync, full, status2, accepted]) {
    assert.equal(JSON.stringify(response.body).includes('example.invalid'), false);
  }
});

test('authorization matrix', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const cy = await h.person('cy_third');
  const conversation = await h.connect(ada, bea);
  const id = uuid7(h.clock.now());
  await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: ada.session,
    body: { ciphertext: { opaque: 1 } },
  });

  // Anonymous.
  for (const [method, path] of [
    ['GET', '/me'],
    ['GET', '/contacts'],
    ['GET', '/sync'],
    ['GET', '/users/ada'],
    ['POST', `/contacts/${conversation}/accept`],
    ['POST', '/crypto/keys/query'],
    ['PUT', `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`],
    ['POST', `/messages/${id}/read`],
  ] as const) {
    const response = await h.call(method, path, { body: method === 'GET' ? undefined : {} });
    assert.equal(response.status, 401, path);
    assert.equal(response.body.error.code, 'unauthenticated');
  }
  assert.equal((await h.call('GET', '/me', { session: 'x'.repeat(43) })).status, 401);

  // A third account sees nothing of the conversation.
  const cs = { session: cy.session };
  for (const action of ['accept', 'decline', 'cancel', 'block', 'unblock']) {
    assert.equal((await h.call('POST', `/contacts/${conversation}/${action}`, cs)).status, 404);
  }
  assert.equal(
    (
      await h.call('POST', `/contacts/${conversation}/verified`, {
        ...cs,
        body: { peerGeneration: 1 },
      })
    ).status,
    404,
  );
  const intrude = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    {
      ...cs,
      body: { ciphertext: {} },
    },
  );
  assert.equal(intrude.status, 404);
  assert.equal((await h.call('POST', `/messages/${id}/delivered`, cs)).status, 404);
  assert.equal(
    (await h.call('POST', `/messages/${id}/read`, { ...cs, body: { readAt: 1 } })).status,
    404,
  );
  const stolen = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    ...cs,
    body: { ciphertext: { opaque: 1 } },
  });
  assert.equal(stolen.status, 409, 'another account cannot reuse a message ID');
  const sync = await h.call('GET', '/sync', cs);
  assert.deepEqual(sync.body.contacts, []);
  assert.deepEqual(sync.body.messages, []);
  const query = await h.call('POST', '/crypto/keys/query', {
    ...cs,
    body: { body: { device_keys: { [ada.userId]: [] } } },
  });
  // A stranger's keys look like those of an ID nobody has.
  assert.deepEqual(query.body.device_keys, { [ada.userId]: {} });
  assert.deepEqual(query.body.master_keys, {});
  const nobody = '@u' + '0'.repeat(32) + ':cryptochat.invalid';
  const unknown = await h.call('POST', '/crypto/keys/query', {
    ...cs,
    body: { body: { device_keys: { [nobody]: [], 'not a user': [] } } },
  });
  assert.deepEqual(unknown.body, { ...query.body, device_keys: { [nobody]: {} } });
  await h.call('PUT', '/crypto/sendToDevice/m.test/t1', {
    ...cs,
    body: { body: { messages: { [ada.userId]: { '*': { x: 1 } } } } },
  });
  const adaSync = await h.call('GET', '/sync', { session: ada.session });
  assert.deepEqual(adaSync.body.crypto.toDevice, []);

  // Unverified: a pending contact cannot message.
  const pending = await h.call('POST', '/contacts', { ...cs, body: { username: 'ada' } });
  const unverified = await h.call(
    'PUT',
    `/conversations/${pending.body.conversationId}/messages/${uuid7(h.clock.now())}`,
    { ...cs, body: { ciphertext: {} } },
  );
  assert.equal(unverified.body.error.code, 'not_verified');
  const notAccepted = await h.call('POST', `/contacts/${pending.body.conversationId}/verified`, {
    ...cs,
    body: { peerGeneration: 1 },
  });
  assert.equal(notAccepted.status, 409);

  // Blocked: neither side can send; the blocked side is not told.
  const blocked = await h.call('POST', `/contacts/${conversation}/block`, { session: bea.session });
  assert.equal(blocked.body.state, 'blocked');
  assert.equal(blocked.body.canMessage, false);
  const fromAda = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    {
      session: ada.session,
      body: { ciphertext: {} },
    },
  );
  assert.equal(fromAda.body.error.code, 'not_verified');
  const adaView = (await h.call('GET', '/contacts', { session: ada.session })).body.find(
    (c: any) => c.conversationId === conversation,
  );
  assert.equal(adaView.state, 'accepted');
  const fromBea = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    {
      session: bea.session,
      body: { ciphertext: {} },
    },
  );
  assert.equal(fromBea.body.error.code, 'blocked');
  // Unblocking restores the unchanged verified contact.
  const unblocked = await h.call('POST', `/contacts/${conversation}/unblock`, {
    session: bea.session,
  });
  assert.equal(unblocked.body.state, 'accepted');
  assert.equal(unblocked.body.canMessage, true);

  // Reports store the reported account and the reason only.
  assert.equal(
    (
      await h.call('POST', `/contacts/${conversation}/report`, {
        session: bea.session,
        body: { reason: 'spam' },
      })
    ).status,
    204,
  );
  const reports = await h.service.context.db.query('select * from reports');
  assert.deepEqual(Object.keys(reports.rows[0]).sort(), [
    'created_at',
    'id',
    'reason',
    'reported_account',
  ]);
  assert.equal(reports.rows[0].reported_account, ada.accountId);

  // Crossed requests accept; decline and cancel remove.
  const dee = await h.person('dee');
  const one = await h.call('POST', '/contacts', {
    session: dee.session,
    body: { username: 'cy_third' },
  });
  const crossed = await h.call('POST', '/contacts', { ...cs, body: { username: 'dee' } });
  assert.equal(crossed.body.conversationId, one.body.conversationId);
  assert.equal(crossed.body.state, 'accepted');
  const eve = await h.person('eve');
  const req = await h.call('POST', '/contacts', {
    session: eve.session,
    body: { username: 'dee' },
  });
  assert.equal(
    (await h.call('POST', `/contacts/${req.body.conversationId}/decline`, { session: eve.session }))
      .status,
    409,
  );
  assert.equal(
    (await h.call('POST', `/contacts/${req.body.conversationId}/decline`, { session: dee.session }))
      .status,
    204,
  );
  assert.deepEqual((await h.call('GET', '/contacts', { session: eve.session })).body, []);

  // A retired installation is refused everywhere, including the message it was sent.
  assert.equal((await h.call('POST', '/logout', { session: bea.session })).status, 204);
  for (const [method, path] of [
    ['GET', '/me'],
    ['GET', '/sync'],
    ['POST', `/messages/${id}/delivered`],
    ['PUT', '/me/preferences'],
  ] as const) {
    const response = await h.call(method, path, {
      session: bea.session,
      body: method === 'GET' ? undefined : { readIndicators: false },
    });
    assert.equal(response.body.error.code, 'installation_retired', path);
  }
  // Ada's undelivered message to the retired installation is cleared, not re-addressed.
  const after = await h.call('GET', '/sync', { session: ada.session });
  const update = after.body.updates.find((u: any) => u.messageId === id);
  assert.equal(update.cleared, true);
});

test('development pages are served only as configured', async (t) => {
  const h = await harness(t);
  const mail = await fetch(h.base + '/dev/mail');
  assert.equal(mail.status, 200);
  assert.match(mail.headers.get('content-type')!, /text\/html/);
  assert.equal((await fetch(h.base + '/dev/clock', { method: 'POST' })).status, 404);
  const missing = await fetch(h.base + '/chat/anything');
  assert.equal(missing.status, 503);
  assert.match(await missing.text(), /npm run export:live/);
  const preflight = await fetch(h.base + '/api/sync', {
    method: 'OPTIONS',
    headers: { origin: 'http://localhost:8081', 'access-control-request-method': 'GET' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:8081');
  assert.match(preflight.headers.get('access-control-allow-headers')!, /Authorization/);
  const foreign = await fetch(h.base + '/api/health', {
    headers: { origin: 'http://elsewhere.invalid' },
  });
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  const unknown = await h.call('GET', '/nope');
  assert.equal(unknown.body.error.code, 'not_found');
});

test('closing the service does not wait for clients that keep polling', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice');
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let polling = true;
  const poll = (async () => {
    while (polling) {
      await new Promise<void>((done) => {
        const request = httpRequest(
          h.base + '/api/sync?since=0&wait=1',
          { agent, headers: { authorization: 'Bearer ' + alice.session } },
          (response) => {
            response.resume();
            response.on('end', done);
            response.on('error', done);
          },
        );
        request.on('error', () => done());
        request.end();
      });
    }
  })();
  await new Promise((done) => setTimeout(done, 300));
  const outcome = await Promise.race([
    h.service.close().then(() => 'closed'),
    new Promise((done) => setTimeout(() => done('stuck'), 5000)),
  ]);
  polling = false;
  await poll;
  agent.destroy();
  assert.equal(outcome, 'closed');
  await h.service.close();
});
