/* eslint-disable @typescript-eslint/no-explicit-any */
// Failure handling on the service: the retry window, lost acknowledgements, repeats and status
// order. Synthetic people only. The harness clock stands still; tests move it with `offset`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits } from '@cryptochat/contracts/live';
import { harness, uuid7, type Harness, type Person } from './harness.ts';

async function pair(t: any) {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);
  return { h, ada, bea, conversation };
}

const put = (h: Harness, p: Person, conversation: string, id: string, ciphertext: unknown) =>
  h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: p.session,
    body: { ciphertext },
  });

const cursorOf = async (h: Harness, p: Person) =>
  (await h.call('GET', '/sync', { session: p.session })).body.next as string;

test('option (b): an ID is accepted until 24 hours 5 minutes after its attempt time', async (t) => {
  const { h, ada, conversation } = await pair(t);
  assert.equal(limits.acceptSeconds, 24 * 3600 + 300);
  const now = h.clock.now();
  // The last automatic retry at 24 hours, with the device clock five minutes slow.
  const slow = await put(h, ada, conversation, uuid7(now - 24 * 3600 - 300 + 5), { n: 1 });
  assert.equal(slow.status, 200, JSON.stringify(slow.body));
  // Exactly 24 hours after the attempt is accepted at any skew the service tolerates.
  assert.equal((await put(h, ada, conversation, uuid7(now - 24 * 3600), { n: 2 })).status, 200);
  const late = await put(h, ada, conversation, uuid7(now - 24 * 3600 - 300 - 5), { n: 3 });
  assert.equal(late.body.error.code, 'expired');
});

test('a repeat after a lost reply returns the original acceptance, even after the window', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const id = uuid7(h.clock.now());
  const first = await put(h, ada, conversation, id, { opaque: 'one' });
  assert.equal(first.status, 200);
  const envelopes = (await h.call('GET', '/sync', { session: bea.session })).body.messages;
  assert.equal(envelopes.filter((m: any) => m.messageId === id).length, 1);
  const beaCursor = (await h.call('GET', '/sync', { session: bea.session })).body.next;

  // Two days later, past any acceptance window, the same bytes are answered, not refused.
  h.clock.offset += 2 * 24 * 3600;
  const repeat = await put(h, ada, conversation, id, { opaque: 'one' });
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.body, first.body, 'the deadline is not extended');
  // Different bytes under the same ID are a conflict, never a second message.
  assert.equal(
    (await put(h, ada, conversation, id, { opaque: 'two' })).body.error.code,
    'conflict',
  );
  // The repeat delivered nothing new.
  const later = await h.call('GET', `/sync?since=${beaCursor}&wait=0`, { session: bea.session });
  assert.deepEqual(later.body.messages, []);
});

test('a repeat after a block never delivers the message', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const id = uuid7(h.clock.now());
  assert.equal((await put(h, ada, conversation, id, { opaque: 'x' })).status, 200);
  const beaCursor = await cursorOf(h, bea);
  await h.call('POST', `/contacts/${conversation}/block`, { session: bea.session });
  await h.call('POST', `/contacts/${conversation}/unblock`, { session: bea.session });
  // The block cleared the undelivered copy. A repeat after the unblock is refused, not resent.
  const repeat = await put(h, ada, conversation, id, { opaque: 'x' });
  assert.equal(repeat.body.error.code, 'expired');
  const later = await h.call('GET', `/sync?since=${beaCursor}&wait=0`, { session: bea.session });
  assert.deepEqual(later.body.messages, []);
  // A new attempt after the unblock is a new message and arrives.
  h.clock.offset += 1;
  const fresh = uuid7(h.clock.now());
  assert.equal((await put(h, ada, conversation, fresh, { opaque: 'y' })).status, 200);
});

test('the sender learns an acceptance through sync, so a lost reply needs no resubmission', async (t) => {
  const { h, ada, conversation } = await pair(t);
  const cursor = await cursorOf(h, ada);
  const id = uuid7(h.clock.now());
  const sent = await put(h, ada, conversation, id, { opaque: 'lost reply' });
  assert.equal(sent.status, 200);
  const next = await h.call('GET', `/sync?since=${cursor}&wait=5`, { session: ada.session });
  const update = next.body.updates.find((u: any) => u.messageId === id);
  assert.ok(update, 'the sender sync reports the accepted ID');
  assert.equal(update.status, 'sent');
  assert.equal(update.deadline, sent.body.deadline);
  assert.equal(update.cleared, false);
  // A full sync lists it too, which is how a confirmed retry reconciles before sending.
  const full = await h.call('GET', '/sync', { session: ada.session });
  assert.ok(full.body.updates.some((u: any) => u.messageId === id && u.status === 'sent'));
  // An ID the service never accepted is absent from the full sync.
  assert.ok(!full.body.updates.some((u: any) => u.messageId === uuid7(h.clock.now())));
});

test('receipts are idempotent, never regress and only count from the addressed installation', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const id = uuid7(h.clock.now());
  await put(h, ada, conversation, id, { opaque: 'status' });
  const status = async () =>
    (await h.call('GET', '/sync', { session: ada.session })).body.updates.find(
      (u: any) => u.messageId === id,
    ).status;
  assert.equal(await status(), 'sent');
  // The sender's own installation cannot confirm receipt or read.
  assert.equal(
    (await h.call('POST', `/messages/${id}/delivered`, { session: ada.session })).status,
    404,
  );
  assert.equal(
    (
      await h.call('POST', `/messages/${id}/read`, {
        session: ada.session,
        body: { readAt: h.clock.now() },
      })
    ).status,
    404,
  );
  assert.equal(await status(), 'sent');
  // A read before the delivery receipt counts once the envelope was fetched.
  await h.call('GET', '/sync', { session: bea.session });
  const read = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  assert.equal(read.body.outcome, 'recorded');
  assert.equal(await status(), 'read');
  // A delayed delivery receipt and duplicate reads leave read and the deadline alone.
  for (let i = 0; i < 2; i++) {
    assert.equal(
      (await h.call('POST', `/messages/${id}/delivered`, { session: bea.session })).status,
      204,
    );
  }
  h.clock.offset += 60;
  const again = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  assert.equal(again.body.outcome, 'kept');
  assert.equal(again.body.deadline, read.body.deadline);
  assert.equal(await status(), 'read');
});

test('with read indicators off the sender never sees read, through retries and repeats', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  await h.call('PUT', '/me/preferences', { session: bea.session, body: { readIndicators: false } });
  h.clock.offset += limits.skewSeconds + 1;
  const id = uuid7(h.clock.now());
  await put(h, ada, conversation, id, { opaque: 'hidden' });
  await h.call('GET', '/sync', { session: bea.session });
  await h.call('POST', `/messages/${id}/delivered`, { session: bea.session });
  const read = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  // A lost reply repeated after the read is answered with the original acceptance only.
  const repeat = await put(h, ada, conversation, id, { opaque: 'hidden' });
  assert.equal(repeat.status, 200);
  const update = (await h.call('GET', '/sync', { session: ada.session })).body.updates.find(
    (u: any) => u.messageId === id,
  );
  assert.equal(update.status, 'delivered');
  assert.equal(update.deadline, read.body.deadline);
  // Turning indicators on later does not backfill the hidden read.
  await h.call('PUT', '/me/preferences', { session: bea.session, body: { readIndicators: true } });
  h.clock.offset += limits.skewSeconds + 1;
  await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  const after = (await h.call('GET', '/sync', { session: ada.session })).body.updates.find(
    (u: any) => u.messageId === id,
  );
  assert.equal(after.status, 'delivered');
});
