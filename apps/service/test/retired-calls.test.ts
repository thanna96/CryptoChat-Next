/* eslint-disable @typescript-eslint/no-explicit-any */
// A call can be authenticated and then wait for its body while the installation is replaced. None
// of them may act afterwards. Also: a sign-in grant enrolls once and ends with the enrollment, and
// a new installation learns nothing about what an earlier one sent.
import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { fromEnrollment, harness, uuid7, type Harness, type Person } from './harness.ts';

/** Sends the headers now and the body when the returned function is called. */
async function held(h: Harness, method: string, path: string, session: string, body: unknown) {
  const url = new URL(h.base);
  const text = JSON.stringify(body);
  const socket = net.connect(Number(url.port), url.hostname);
  await new Promise<void>((done) => socket.once('connect', () => done()));
  let answer = '';
  socket.on('data', (data) => (answer += data));
  socket.write(
    `${method} /api${path} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${session}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n` +
      'Connection: close\r\n\r\n',
  );
  // Long enough for the service to authenticate the headers.
  await new Promise((done) => setTimeout(done, 200));
  return async () => {
    const closed = new Promise<void>((done) => socket.once('close', () => done()));
    socket.write(text);
    await closed;
    const status = Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1]);
    return { status, code: /"code":"([a-z_]+)"/.exec(answer)?.[1] };
  };
}

const enroll = (h: Harness, grant: string, current?: any, requestId = crypto.randomUUID()) =>
  h.call('POST', '/installations', {
    body: {
      grant,
      requestId,
      kind: 'browser',
      ...(current && {
        replace: {
          installationId: current.installationId,
          generation: current.generation,
          acknowledgeReset: true,
        },
      }),
    },
  });

async function replace(h: Harness, person: Person) {
  const { grant, body } = await h.signIn(person.email);
  const replaced = await enroll(h, grant, body.installation);
  assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
  return fromEnrollment(person.name, person.email, replaced.body);
}

const signingKeys = (person: Person, tag: string) => ({
  body: {
    master_key: { user_id: person.userId, usage: ['master'], keys: { ['ed25519:' + tag]: tag } },
  },
});

test('a call that was waiting for its body when its installation was replaced does nothing', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);
  const waiting = uuid7(h.clock.now());
  const sent = await h.call('PUT', `/conversations/${conversation}/messages/${waiting}`, {
    session: bea.session,
    body: { ciphertext: { a: 1 } },
  });
  assert.equal(sent.status, 200);
  await h.call('GET', '/sync', { session: ada.session });
  await h.call('POST', `/messages/${waiting}/delivered`, { session: ada.session });

  const late = uuid7(h.clock.now());
  const calls: [string, string, unknown][] = [
    ['POST', '/crypto/keys/device_signing/upload', signingKeys(ada, 'OLD')],
    ['POST', '/crypto/keys/upload', { body: { one_time_keys: { 'signed_curve25519:A': {} } } }],
    ['POST', '/crypto/keys/query', { body: { device_keys: { [bea.userId]: [] } } }],
    ['POST', '/crypto/keys/claim', { body: { one_time_keys: { [bea.userId]: {} } } }],
    ['POST', '/crypto/keys/signatures/upload', { body: { [bea.userId]: {} } }],
    [
      'PUT',
      '/crypto/sendToDevice/m.key.verification.request/late',
      { body: { messages: { [bea.userId]: { '*': { note: 'late' } } } } },
    ],
    ['PUT', '/me/preferences', { readIndicators: false }],
    ['POST', `/messages/${waiting}/delivered`, {}],
    ['POST', `/messages/${waiting}/read`, { readAt: h.clock.now() }],
    ['PUT', `/conversations/${conversation}/messages/${late}`, { ciphertext: { late: true } }],
    ['POST', '/contacts', { username: 'bea' }],
    ['POST', `/contacts/${conversation}/block`, {}],
    ['POST', `/contacts/${conversation}/verified`, { peerGeneration: 1 }],
    ['POST', `/contacts/${conversation}/report`, { reason: 'spam' }],
    ['POST', '/logout', {}],
    ['DELETE', '/account', {}],
  ];
  const release = await Promise.all(
    calls.map(([method, path, body]) => held(h, method, path, ada.session, body)),
  );

  const next = await replace(h, ada);
  await h.call('POST', '/crypto/keys/device_signing/upload', {
    session: next.session,
    body: signingKeys(ada, 'NEW'),
  });
  await h.call('POST', `/contacts/${conversation}/verified`, {
    session: next.session,
    body: { peerGeneration: 1 },
  });
  const verified = await h.call('POST', `/contacts/${conversation}/verified`, {
    session: bea.session,
    body: { peerGeneration: 2 },
  });
  assert.equal(verified.body.canMessage, true);
  const before = (await h.call('GET', '/sync', { session: bea.session })).body;

  for (const [index, [method, path]] of calls.entries()) {
    assert.deepEqual(
      await release[index]!(),
      { status: 401, code: 'installation_retired' },
      `${method} ${path}`,
    );
  }

  const me = await h.call('GET', '/me', { session: next.session });
  assert.equal(me.status, 200, 'the account and the new installation are still there');
  assert.equal(me.body.readIndicators, true);
  const keys = await h.call('POST', '/crypto/keys/query', {
    session: bea.session,
    body: { body: { device_keys: { [ada.userId]: [] } } },
  });
  assert.deepEqual(keys.body.master_keys[ada.userId].keys, { 'ed25519:NEW': 'NEW' });
  const contact = (await h.call('GET', '/contacts', { session: next.session })).body[0];
  assert.equal(contact.canMessage, true);
  assert.equal(contact.state, 'accepted');
  const after = (await h.call('GET', '/sync?since=' + before.next, { session: bea.session })).body;
  assert.deepEqual(after.messages, []);
  assert.deepEqual(after.crypto.toDevice, []);
  assert.deepEqual(after.updates, [], 'no receipt from the retired installation');
});

test('a call held while the account is deleted is unknown', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const release = await held(h, 'PUT', '/me/preferences', ada.session, { readIndicators: false });
  assert.equal((await h.call('DELETE', '/account', { session: ada.session })).status, 204);
  assert.deepEqual(await release(), { status: 401, code: 'unauthenticated' });
});

test('a grant enrolls once, and an enrollment or sign-out ends every other grant', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const other = await h.signIn(ada.email);
  const mine = await h.signIn(ada.email);
  const requestId = crypto.randomUUID();
  const first = await enroll(h, mine.grant, mine.body.installation, requestId);
  assert.equal(first.status, 201);

  // The lost reply: the same request with the same grant still answers, and replaces nothing.
  const retry = await enroll(h, mine.grant, mine.body.installation, requestId);
  assert.equal(retry.status, 201);
  assert.deepEqual(retry.body.installation, first.body.installation);

  for (const [name, grant] of Object.entries({ used: mine.grant, unused: other.grant })) {
    const again = await enroll(h, grant, first.body.installation);
    assert.equal(again.body.error.code, 'grant_expired', name);
  }
  assert.equal((await h.call('GET', '/me', { session: retry.body.session })).status, 200);

  // A second sign-in that only repeats the enrollment is used up by that as well.
  const repeat = await h.signIn(ada.email);
  assert.equal((await enroll(h, repeat.grant, undefined, requestId)).status, 201);
  const reused = await enroll(h, repeat.grant, first.body.installation);
  assert.equal(reused.body.error.code, 'grant_expired', 'repeated');

  // A refused attempt does not use the grant up.
  const third = await h.signIn(ada.email);
  assert.equal((await enroll(h, third.grant)).body.error.code, 'installation_active');
  const fourth = await h.signIn(ada.email);
  const replaced = await enroll(h, third.grant, third.body.installation);
  assert.equal(replaced.status, 201);
  assert.equal((await enroll(h, fourth.grant)).body.error.code, 'grant_expired');

  const fifth = await h.signIn(ada.email);
  await h.call('POST', '/logout', { session: replaced.body.session });
  assert.equal((await enroll(h, fifth.grant)).body.error.code, 'grant_expired');
  const fresh = await h.signIn(ada.email);
  assert.equal((await enroll(h, fresh.grant)).status, 201);
});

test('a new installation is not told about messages an earlier one sent', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);
  const id = uuid7(h.clock.now());
  await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: ada.session,
    body: { ciphertext: { a: 1 } },
  });
  await h.call('GET', '/sync', { session: bea.session });
  const sender = (await h.call('GET', '/sync', { session: ada.session })).body;
  assert.equal(sender.updates.length, 1, 'the installation that sent it is told');

  h.clock.offset += 60;
  const next = await replace(h, ada);
  const start = (await h.call('GET', '/sync', { session: next.session })).body;
  assert.deepEqual(start.updates, []);
  h.clock.offset += 60;
  const read = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  assert.equal(read.body.outcome, 'recorded');
  const later = await h.call('GET', '/sync?since=' + start.next, { session: next.session });
  assert.deepEqual(later.body.updates, [], 'nor about when it is read');
});

test('many full syncs at once answer, and other calls are not held up', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const started = Date.now();
  const answers = await Promise.all([
    ...Array.from({ length: 40 }, () => h.call('GET', '/sync', { session: ada.session })),
    h.call('GET', '/me', { session: bea.session }),
  ]);
  assert.deepEqual([...new Set(answers.map((answer) => answer.status))], [200]);
  assert.ok(Date.now() - started < 8_000, 'nothing waited for the pool to time out');
});
