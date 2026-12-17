import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, type Harness, type Person } from './harness.ts';

let txn = 0;
async function toDevice(h: Harness, from: Person, to: Person) {
  txn += 1;
  return h.call('PUT', `/crypto/sendToDevice/m.key.verification.request/block-${txn}`, {
    session: from.session,
    body: { body: { messages: { [to.userId]: { [to.deviceId]: { transaction_id: `t${txn}` } } } } },
  });
}

async function received(h: Harness, person: Person, since: string) {
  const sync = await h.call('GET', '/sync?since=' + since, { session: person.session });
  assert.equal(sync.status, 200);
  return { events: sync.body.crypto.toDevice as unknown[], next: sync.body.next as string };
}

test('a blocked person cannot reach the blocker through the crypto relay', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_block');
  const bob = await h.person('bob_block');
  const id = await h.connect(alice, bob);
  let aliceAt = (await h.call('GET', '/sync', { session: alice.session })).body.next as string;
  let bobAt = (await h.call('GET', '/sync', { session: bob.session })).body.next as string;

  assert.equal(
    (await h.call('POST', `/contacts/${id}/block`, { session: alice.session })).status,
    200,
  );
  aliceAt = (await received(h, alice, aliceAt)).next;
  bobAt = (await received(h, bob, bobAt)).next;

  // Bob gets the same answer as before the block, and Alice gets nothing.
  const sent = await toDevice(h, bob, alice);
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body, {});
  const blocked = await received(h, alice, aliceAt);
  assert.deepEqual(blocked.events, []);
  aliceAt = blocked.next;

  // The blocker's own events still flow.
  await toDevice(h, alice, bob);
  const fromBlocker = await received(h, bob, bobAt);
  assert.equal(fromBlocker.events.length, 1);

  // After an unblock the relay carries Bob's events again.
  assert.equal(
    (await h.call('POST', `/contacts/${id}/unblock`, { session: alice.session })).status,
    200,
  );
  aliceAt = (await received(h, alice, aliceAt)).next;
  await toDevice(h, bob, alice);
  assert.equal((await received(h, alice, aliceAt)).events.length, 1);
});
