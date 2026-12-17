import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultRateLimits } from '../src/context.ts';
import { harness, type Harness, type Person } from './harness.ts';

const claimLimit = defaultRateLimits.claimPair.count;

async function upload(h: Harness, person: Person, count: number) {
  const keys = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`signed_curve25519:K${i}`, { key: `synthetic-${i}` }]),
  );
  const uploaded = await h.call('POST', '/crypto/keys/upload', {
    session: person.session,
    body: { body: { one_time_keys: keys } },
  });
  assert.equal(uploaded.status, 200);
}

const claim = (h: Harness, from: Person, of: Person) =>
  h.call('POST', '/crypto/keys/claim', {
    session: from.session,
    body: { body: { one_time_keys: { [of.userId]: { [of.deviceId]: 'signed_curve25519' } } } },
  });

test('one contact cannot drain another contact’s one-time keys', async (t) => {
  const h = await harness(t, { rateLimits: { claimPair: defaultRateLimits.claimPair } });
  const alice = await h.person('alice_claim');
  const bob = await h.person('bob_claim');
  const carol = await h.person('carol_claim');
  await h.connect(alice, bob);
  await h.connect(carol, bob);
  await upload(h, bob, 50);

  for (let i = 0; i < claimLimit; i += 1) {
    const claimed = await claim(h, alice, bob);
    assert.equal(claimed.status, 200);
    assert.ok(claimed.body.one_time_keys[bob.userId], 'a normal claim gets a key');
  }
  const refused = await claim(h, alice, bob);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.code, 'rate_limited');

  // Other contacts are unaffected, and Bob keeps most of his keys.
  assert.equal((await claim(h, carol, bob)).status, 200);
  const sync = await h.call('GET', '/sync', { session: bob.session });
  assert.equal(sync.body.crypto.oneTimeKeyCounts.signed_curve25519, 50 - claimLimit - 1);

  // A day later the pair may claim again.
  h.clock.offset += defaultRateLimits.claimPair.seconds;
  assert.equal((await claim(h, alice, bob)).status, 200);
});

test('a blocked contact meets the same claim limit as anyone else', async (t) => {
  const h = await harness(t, { rateLimits: { claimPair: defaultRateLimits.claimPair } });
  const alice = await h.person('alice_claimb');
  const bob = await h.person('bob_claimb');
  const id = await h.connect(alice, bob);
  await upload(h, bob, 20);
  await h.call('POST', `/contacts/${id}/block`, { session: bob.session });
  const answers: number[] = [];
  for (let i = 0; i <= claimLimit; i += 1) answers.push((await claim(h, alice, bob)).status);
  assert.deepEqual(answers, [...Array(claimLimit).fill(200), 429]);
});
