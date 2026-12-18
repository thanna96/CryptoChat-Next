/* eslint-disable @typescript-eslint/no-explicit-any */
// Impersonation at the public entry points (#20): what an account can do to pass for another
// one. A username is the only public name, it is compared exactly, and nothing a caller sends
// can stand in for it. Invented people and `example.invalid` addresses only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { harness, uuid7, type Harness, type Person } from './harness.ts';

const contactOf = async (h: Harness, viewer: Person, conversationId: string) =>
  (await h.call('GET', '/contacts', { session: viewer.session })).body.find(
    (contact: any) => contact.conversationId === conversationId,
  );

test('a spelling that only looks like a taken username is refused or is the same name', async (t) => {
  const h = await harness(t);
  await h.person('test_kai');
  const bea = await h.person('test_bea');
  const { grant } = await h.signIn('lookalike@example.invalid');
  const pick = (username: unknown) => h.call('POST', '/account', { body: { grant, username } });

  // Capitals, padding and the Kelvin sign fold to the taken name. None makes a second account.
  for (const same of ['Test_Kai', 'TEST_KAI', '  test_kai\n', 'test_\u212Aai']) {
    const answer = await pick(same);
    assert.equal(answer.body.error?.code, 'username_taken', JSON.stringify(same));
  }

  // Letters from other scripts, wide forms, accents and invisible characters are not usernames.
  const disguised = [
    'test_k\u0430i', // Cyrillic a
    't\u0435st_kai', // Cyrillic e
    'test_ka\u0456', // Ukrainian i
    '\uFF54est_kai', // full-width t
    'test_ka\u0131', // dotless i
    'test_kai\u0301', // combining accent
    'test_\u200Bkai', // zero-width space
    'test_kai\u200D', // zero-width joiner
    '\u202Etest_kai', // right-to-left override
    'test kai',
    'test-kai',
    'test.kai',
    '@test_kai',
  ];
  for (const name of disguised) {
    const answer = await pick(name);
    assert.equal(answer.body.error?.code, 'username_invalid', JSON.stringify(name));
    // The same spelling finds nobody and reaches nobody.
    const found = await h.call('GET', '/users/' + encodeURIComponent(name), {
      session: bea.session,
    });
    assert.equal(found.body.error?.code, 'username_invalid', JSON.stringify(name));
    const asked = await h.call('POST', '/contacts', {
      session: bea.session,
      body: { username: name },
    });
    assert.equal(asked.body.error?.code, 'username_invalid', JSON.stringify(name));
  }
  // A NUL is refused before the name is looked at, wherever it is sent.
  const nul = 'test_kai\u0000';
  for (const answer of [
    await pick(nul),
    await h.call('GET', '/users/' + encodeURIComponent(nul), { session: bea.session }),
    await h.call('POST', '/contacts', { session: bea.session, body: { username: nul } }),
  ]) {
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
  }
  for (const notText of [['test_kai'], { username: 'test_kai' }, 7, null]) {
    assert.equal((await pick(notText)).body.error?.code, 'username_invalid');
  }

  // Nothing was stored along the way: the account still has no name and can take a free one.
  assert.equal((await h.signIn('lookalike@example.invalid')).body.account, null);
  assert.equal((await pick('test_kai2')).status, 201);
});

test('a look-alike account is a separate contact, carries no chosen text and inherits no trust', async (t) => {
  const h = await harness(t);
  const ada = await h.person('test_ada');
  const bea = await h.person('test_bea');
  const real = await h.connect(ada, bea);
  // A different exact name in plain letters is allowed. It is another account.
  const fake = await h.person('test_adaa');
  assert.notEqual(fake.userId, ada.userId);

  // Fields that would let it borrow Ada's name are ignored and never shown to Bea.
  const asked = await h.call('POST', '/contacts', {
    session: fake.session,
    body: {
      username: 'test_bea',
      displayName: 'test_ada',
      from: 'test_ada',
      accountId: ada.accountId,
      cryptoUserId: ada.userId,
      message: 'Synthetic claim: this is Ada on a new account.',
    },
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const request = await contactOf(h, bea, asked.body.conversationId);
  assert.deepEqual(
    {
      username: request.username,
      cryptoUserId: request.cryptoUserId,
      state: request.state,
      iVerified: request.iVerified,
      theyVerified: request.theyVerified,
      canMessage: request.canMessage,
    },
    {
      username: 'test_adaa',
      cryptoUserId: fake.userId,
      state: 'incoming',
      iVerified: false,
      theyVerified: false,
      canMessage: false,
    },
  );
  assert.deepEqual(Object.keys(request).sort(), [
    'canMessage',
    'conversationId',
    'cryptoUserId',
    'iVerified',
    'peerGeneration',
    'roomId',
    'state',
    'theyVerified',
    'updatedAt',
    'username',
  ]);
  const everything = JSON.stringify((await h.call('GET', '/sync', { session: bea.session })).body);
  assert.equal(everything.includes('Synthetic claim'), false);
  assert.equal(everything.includes('displayName'), false);

  // Bea's verified contact with the real Ada is a different conversation and is untouched.
  assert.notEqual(asked.body.conversationId, real);
  const trusted = await contactOf(h, bea, real);
  assert.equal(trusted.username, 'test_ada');
  assert.equal(trusted.canMessage, true);

  // Accepting opens verification only. The look-alike confirming its own side opens nothing.
  const id = asked.body.conversationId as string;
  assert.equal(
    (await h.call('POST', `/contacts/${id}/accept`, { session: bea.session })).status,
    200,
  );
  const selfConfirmed = await h.call('POST', `/contacts/${id}/verified`, {
    session: fake.session,
    body: { peerGeneration: bea.generation },
  });
  assert.equal(selfConfirmed.body.canMessage, false);
  const early = await h.call('PUT', `/conversations/${id}/messages/${uuid7(h.clock.now())}`, {
    session: fake.session,
    body: { ciphertext: { opaque: 'synthetic' } },
  });
  assert.equal(early.body.error?.code, 'not_verified');
  // It cannot write into the real conversation either.
  const intrusion = await h.call('PUT', `/conversations/${real}/messages/${uuid7(h.clock.now())}`, {
    session: fake.session,
    body: { ciphertext: { opaque: 'synthetic' } },
  });
  assert.ok([403, 404].includes(intrusion.status), JSON.stringify(intrusion.body));

  // The relay names the sender from the session, whatever the event claims.
  const since = (await h.call('GET', '/sync', { session: bea.session })).body.next as string;
  const relayed = await h.call('PUT', '/crypto/sendToDevice/m.key.verification.request/claim-1', {
    session: fake.session,
    body: {
      sender: ada.userId,
      body: {
        sender: ada.userId,
        messages: {
          [bea.userId]: {
            [bea.deviceId]: {
              transaction_id: 'claim-1',
              sender: ada.userId,
              from_device: ada.deviceId,
            },
          },
        },
      },
    },
  });
  assert.equal(relayed.status, 200, JSON.stringify(relayed.body));
  const events = (await h.call('GET', '/sync?since=' + since, { session: bea.session })).body.crypto
    .toDevice as any[];
  assert.equal(events.length, 1);
  assert.equal(events[0].sender, fake.userId);

  // Keys published under Ada's identifiers are refused.
  const forged = await h.call('POST', '/crypto/keys/upload', {
    session: fake.session,
    body: { body: { device_keys: { user_id: ada.userId, device_id: ada.deviceId, keys: {} } } },
  });
  assert.equal(forged.status, 403);
});
