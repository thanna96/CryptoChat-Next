import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toDeviceQueuePerSender, toDeviceQueueTotal, toDeviceTxnSeconds } from '../src/context.ts';
import { harness, type Harness, type Person } from './harness.ts';

let txn = 0;
function send(h: Harness, from: Person, to: Person, id = `limit-${++txn}`) {
  return h.call('PUT', `/crypto/sendToDevice/m.room.encrypted/${id}`, {
    session: from.session,
    body: { body: { messages: { [to.userId]: { [to.deviceId]: { ciphertext: 'synthetic' } } } } },
  });
}

test('one sender cannot fill a recipient’s to-device queue', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_queue');
  const bob = await h.person('bob_queue');
  const carol = await h.person('carol_queue');
  await h.connect(bob, alice);
  await h.connect(carol, alice);
  const start = (await h.call('GET', '/sync', { session: alice.session })).body.next as string;

  for (let i = 0; i < toDeviceQueuePerSender; i += 1) {
    assert.equal((await send(h, bob, alice)).status, 200);
  }
  const full = await send(h, bob, alice, 'kept-for-retry');
  assert.equal(full.status, 429);
  assert.equal(full.body.error.code, 'rate_limited');
  // Someone else still reaches Alice.
  assert.equal((await send(h, carol, alice)).status, 200);

  // Once Alice has caught up, the refused request goes through under the same ID.
  const caughtUp = await h.call('GET', '/sync?since=' + start, { session: alice.session });
  assert.equal(caughtUp.body.crypto.toDevice.length, toDeviceQueuePerSender + 1);
  await h.call('GET', '/sync?since=' + caughtUp.body.next, { session: alice.session });
  assert.equal((await send(h, bob, alice, 'kept-for-retry')).status, 200);
});

test('a recipient’s whole to-device queue is bounded', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_total');
  const senders: Person[] = [];
  const count = Math.ceil(toDeviceQueueTotal / toDeviceQueuePerSender);
  for (let i = 0; i < count + 1; i += 1) {
    const sender = await h.person(`sender_total_${i}`);
    await h.connect(sender, alice);
    senders.push(sender);
  }
  let accepted = 0;
  for (const sender of senders.slice(0, count)) {
    for (let i = 0; i < toDeviceQueuePerSender && accepted < toDeviceQueueTotal; i += 1) {
      assert.equal((await send(h, sender, alice)).status, 200);
      accepted += 1;
    }
  }
  assert.equal((await send(h, senders.at(-1)!, alice)).status, 429);
});

test('to-device sends are rate limited per account', async (t) => {
  const h = await harness(t, { rateLimits: { toDevice: { count: 5, seconds: 3600 } } });
  const alice = await h.person('alice_rate');
  const bob = await h.person('bob_rate');
  await h.connect(bob, alice);
  for (let i = 0; i < 5; i += 1) assert.equal((await send(h, bob, alice)).status, 200);
  assert.equal((await send(h, bob, alice)).status, 429);
  h.clock.offset += 3600;
  assert.equal((await send(h, bob, alice)).status, 200);
});

test('transaction IDs are forgotten after the repeat window', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_txn');
  const bob = await h.person('bob_txn');
  await h.connect(bob, alice);
  const rows = async () =>
    (
      await h.service.context.db.query<{ count: number }>(
        'select count(*)::int as count from to_device_txns where installation_id = $1',
        [bob.installationId],
      )
    ).rows[0]!.count;
  for (let i = 0; i < 10; i += 1) await send(h, bob, alice, `old-${i}`);
  assert.equal(await rows(), 10);
  // Inside the window a repeat is still ignored.
  const start = (await h.call('GET', '/sync', { session: alice.session })).body.next as string;
  await send(h, bob, alice, 'old-0');
  const repeat = await h.call('GET', '/sync?since=' + start, { session: alice.session });
  assert.equal(repeat.body.crypto.toDevice.length, 0);
  h.clock.offset += toDeviceTxnSeconds + 1;
  await send(h, bob, alice, 'new-0');
  assert.equal(await rows(), 1);
});
