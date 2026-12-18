import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromEnrollment, harness, uuid7 } from './harness.ts';

test('a send right after the contact replaced their installation is refused', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_swap');
  const bob = await h.person('bob_swap');
  const conversation = await h.connect(alice, bob);

  // Bob replaces his installation. Alice does not sync before she sends.
  const { grant } = await h.signIn(bob.email);
  const replaced = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: bob.installationId,
        generation: bob.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(replaced.status, 201);
  const newBob = fromEnrollment('bob_swap', bob.email, replaced.body);
  assert.equal(newBob.userId, bob.userId);

  const sent = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    { session: alice.session, body: { ciphertext: { synthetic: true } } },
  );
  assert.equal(sent.status, 403);
  assert.equal(sent.body.error.code, 'not_verified');
});
