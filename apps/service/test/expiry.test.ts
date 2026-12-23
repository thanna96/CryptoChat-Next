/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits } from '@cryptochat/contracts/live';
import { sweep } from '../src/messages.ts';
import { harness, uuid7, type Harness, type Person } from './harness.ts';

async function pair(t: any) {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);
  return { h, ada, bea, conversation };
}

async function deliver(h: Harness, from: Person, to: Person, conversation: string) {
  const id = uuid7(h.clock.now());
  const sent = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: from.session,
    body: { ciphertext: { opaque: id } },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const inbox = await h.call('GET', '/sync', { session: to.session });
  assert.ok(inbox.body.messages.some((m: any) => m.messageId === id));
  return { id, acceptedAt: sent.body.acceptedAt as number, deadline: sent.body.deadline as number };
}

const update = async (h: Harness, p: Person, id: string) =>
  (await h.call('GET', '/sync', { session: p.session })).body.updates.find(
    (u: any) => u.messageId === id,
  );

const row = async (h: Harness, id: string) =>
  (await h.service.context.db.query('select * from messages where id = $1', [id])).rows[0];

test('acceptance window from the version 7 time', async (t) => {
  const { h, ada, conversation } = await pair(t);
  const now = h.clock.now();
  const put = (seconds: number) =>
    h.call('PUT', `/conversations/${conversation}/messages/${uuid7(seconds)}`, {
      session: ada.session,
      body: { ciphertext: { n: seconds } },
    });
  assert.equal((await put(now + 299)).status, 200);
  assert.equal((await put(now + 302)).body.error.code, 'expired');
  assert.equal((await put(now - limits.acceptSeconds + 5)).status, 200);
  assert.equal((await put(now - limits.acceptSeconds - 5)).body.error.code, 'expired');
  const v4 = await h.call('PUT', `/conversations/${conversation}/messages/${crypto.randomUUID()}`, {
    session: ada.session,
    body: { ciphertext: {} },
  });
  assert.equal(v4.status, 400);
  const sent = await put(now);
  assert.equal(sent.body.deadline, sent.body.acceptedAt + limits.unreadSeconds);
});

test('unread messages clear at the deadline on every path without the sweep', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const { id, deadline } = await deliver(h, ada, bea, conversation);
  h.clock.offset += deadline - h.clock.now() - 1;
  assert.equal((await update(h, ada, id)).cleared, false);
  const before = await h.call('GET', '/sync', { session: bea.session });
  assert.equal(before.body.messages.length, 1, 'still undelivered one second before');

  h.clock.offset += 1;
  const after = await h.call('GET', '/sync', { session: bea.session });
  assert.equal(after.body.messages.length, 0);
  const cleared = await update(h, ada, id);
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.deadline, deadline);
  assert.equal((await row(h, id)).ciphertext, null);
  const retry = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: ada.session,
    body: { ciphertext: { opaque: id } },
  });
  assert.equal(retry.body.error.code, 'expired');
  // A read at the unread limit itself is too late and changes nothing.
  const late = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: deadline },
  });
  assert.deepEqual(late.body, { outcome: 'expired', deadline });
});

test('a wrong clock on the service host never lets a message ID be used again', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const day = 24 * 3600;
  const right = h.clock.now;
  /** Moves the clock of the service host alone. The offset moves the database's clock as well. */
  const step = (seconds: number) => {
    h.clock.now = () => right.call(h.clock) + seconds;
  };
  const again = (id: string) =>
    h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
      session: ada.session,
      body: { ciphertext: { opaque: id } },
    });

  // Far ahead for a while. The content goes, and the record stays to refuse the ID.
  const { id } = await deliver(h, ada, bea, conversation);
  step(15 * day);
  await sweep(h.service.context);
  assert.equal((await row(h, id)).ciphertext, null);
  step(0);
  assert.equal((await again(id)).body.error.code, 'expired');

  // Far behind after the record went on time.
  h.clock.offset += 15 * day;
  await sweep(h.service.context);
  assert.equal(await row(h, id), undefined);
  step(-15 * day);
  assert.equal((await again(id)).body.error.code, 'expired');
  assert.equal(await row(h, id), undefined);
});

test('the sweep clears due rows and the horizon deletes records', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const { id, deadline, acceptedAt } = await deliver(h, ada, bea, conversation);
  h.clock.offset += deadline - h.clock.now();
  await sweep(h.service.context);
  const cleared = await row(h, id);
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.ciphertext, null);
  h.clock.offset += acceptedAt + limits.unreadSeconds + limits.readSeconds - h.clock.now();
  await sweep(h.service.context);
  assert.equal(await row(h, id), undefined);
});

test('the earliest read sets the deadline to read time plus the read lifetime', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const { id, acceptedAt } = await deliver(h, ada, bea, conversation);
  h.clock.offset += 3600;
  const now = h.clock.now();
  const first = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: now },
  });
  assert.deepEqual(first.body, { outcome: 'recorded', deadline: now + limits.readSeconds });
  // An earlier read from before (at most back to the fetch) moves it earlier.
  const earlier = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: now - 600 },
  });
  assert.deepEqual(earlier.body, { outcome: 'recorded', deadline: now - 600 + limits.readSeconds });
  // A read before the fetch is clamped to the fetch.
  const beforeFetch = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: acceptedAt - 1000 },
  });
  assert.equal(beforeFetch.body.deadline, acceptedAt + limits.readSeconds);
  const later = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: now },
  });
  assert.equal(later.body.outcome, 'kept');
  const shared = await update(h, ada, id);
  assert.equal(shared.deadline, acceptedAt + limits.readSeconds);
  assert.equal(shared.status, 'read');

  // The read-based deadline is reached and every later report returns expired.
  h.clock.offset += acceptedAt + limits.readSeconds - h.clock.now();
  assert.equal((await update(h, ada, id)).cleared, true);
  const after = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: acceptedAt },
  });
  assert.equal(after.body.outcome, 'expired');
  assert.equal(after.body.deadline, acceptedAt + limits.readSeconds);
});

test('a late report of an in-time read moves the shared deadline without restoring access', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const { id, deadline, acceptedAt } = await deliver(h, ada, bea, conversation);
  const readAt = deadline - 10;
  h.clock.offset += deadline + 3600 - h.clock.now();
  const late = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt },
  });
  assert.deepEqual(late.body, { outcome: 'expired', deadline: readAt + limits.readSeconds });
  assert.ok(readAt + limits.readSeconds <= acceptedAt + limits.unreadSeconds + limits.readSeconds);
  const sender = await update(h, ada, id);
  assert.equal(sender.cleared, true);
  assert.equal(sender.deadline, readAt + limits.readSeconds);
  assert.equal((await row(h, id)).ciphertext, null);
  const again = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: readAt - 100 },
  });
  assert.equal(again.body.outcome, 'expired');
  assert.equal(again.body.deadline, readAt + limits.readSeconds);
});

test('device clock skew is clamped or rejected', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const { id } = await deliver(h, ada, bea, conversation);
  const now = h.clock.now();
  const ahead = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: now + limits.skewSeconds + 5 },
  });
  assert.equal(ahead.status, 400);
  const clamped = await h.call('POST', `/messages/${id}/read`, {
    session: bea.session,
    body: { readAt: now + limits.skewSeconds - 5 },
  });
  assert.equal(clamped.body.outcome, 'recorded');
  assert.ok(clamped.body.deadline <= h.clock.now() + limits.readSeconds);
});

test('read status shows only while the reader keeps indicators on', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  // Indicators off: the sender sees delivered, expiry still synchronizes.
  const off = await h.call('PUT', '/me/preferences', {
    session: bea.session,
    body: { readIndicators: false },
  });
  assert.equal(off.body.readIndicators, false);
  const one = await deliver(h, ada, bea, conversation);
  await h.call('POST', `/messages/${one.id}/delivered`, { session: bea.session });
  const read = await h.call('POST', `/messages/${one.id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  const hidden = await update(h, ada, one.id);
  assert.equal(hidden.status, 'delivered');
  assert.equal(hidden.deadline, read.body.deadline);

  // Turning them on right before a read keeps that read hidden (skew margin).
  await h.call('PUT', '/me/preferences', { session: bea.session, body: { readIndicators: true } });
  const two = await deliver(h, ada, bea, conversation);
  await h.call('POST', `/messages/${two.id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  // No delivery receipt was posted, but a read implies delivery.
  assert.equal((await update(h, ada, two.id)).status, 'delivered');

  h.clock.offset += limits.skewSeconds + 1;
  const three = await deliver(h, ada, bea, conversation);
  await h.call('POST', `/messages/${three.id}/read`, {
    session: bea.session,
    body: { readAt: h.clock.now() },
  });
  assert.equal((await update(h, ada, three.id)).status, 'read');
  // The recipient sees deadline updates without a status.
  const mine = await update(h, bea, three.id);
  assert.equal(mine.status, undefined);
});

test('no delivery to a later installation', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const { id } = await deliver(h, ada, bea, conversation);
  const { grant } = await h.signIn(bea.email);
  const replaced = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: { installationId: bea.installationId, generation: 1, acknowledgeReset: true },
    },
  });
  assert.equal(replaced.status, 201);
  const fresh = await h.call('GET', '/sync', { session: replaced.body.session });
  assert.deepEqual(fresh.body.messages, []);
  assert.equal(
    (
      await h.call('POST', `/messages/${id}/read`, {
        session: replaced.body.session,
        body: { readAt: h.clock.now() },
      })
    ).status,
    404,
  );
  assert.equal((await update(h, ada, id)).cleared, true);
});
