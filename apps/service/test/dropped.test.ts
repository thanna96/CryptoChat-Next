/* eslint-disable @typescript-eslint/no-explicit-any */
// A message dropped because its recipient switched installations is reported to its sender, with
// the deadline it already had. Nothing else changes, and nothing reveals a block or a hidden read.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits } from '@cryptochat/contracts/live';
import { fromEnrollment, harness, uuid7, type Harness, type Person } from './harness.ts';

async function trio(t: any) {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);
  return { h, ada, bea, conversation };
}

async function put(h: Harness, from: Person, conversation: string, label: string) {
  const id = uuid7(h.clock.now());
  const sent = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: from.session,
    body: { ciphertext: { opaque: label } },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  return { id, deadline: sent.body.deadline as number };
}

async function replace(h: Harness, p: Person) {
  const { grant } = await h.signIn(p.email);
  const replaced = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: p.installationId,
        generation: p.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
  return fromEnrollment(p.name, p.email, replaced.body);
}

const sync = async (h: Harness, p: Person, since?: string) =>
  (await h.call('GET', '/sync' + (since ? `?since=${since}` : ''), { session: p.session })).body;

const find = (body: any, id: string) => body.updates.find((u: any) => u.messageId === id);

test('a replacement reports each undelivered message dropped, with its deadline, and nothing else', async (t) => {
  const { h, ada, bea, conversation } = await trio(t);
  // Bea turns read indicators off, so a read she hides must look like a delivery that was not read.
  const hidden = await put(h, ada, conversation, 'hidden');
  const shown = await put(h, ada, conversation, 'shown');
  const unread = await put(h, ada, conversation, 'unread');
  await sync(h, bea);
  for (const { id } of [hidden, shown, unread]) {
    assert.equal(
      (await h.call('POST', `/messages/${id}/delivered`, { session: bea.session })).status,
      204,
    );
  }
  const read = (id: string) =>
    h.call('POST', `/messages/${id}/read`, {
      session: bea.session,
      body: { readAt: h.clock.now() },
    });
  assert.equal((await read(shown.id)).status, 200);
  await h.call('PUT', '/me/preferences', { session: bea.session, body: { readIndicators: false } });
  assert.equal((await read(hidden.id)).status, 200);
  h.clock.offset += 60;
  // Two never reached Bea's installation: one fetched without a receipt, one never fetched.
  const fetched = await put(h, ada, conversation, 'fetched');
  await sync(h, bea);
  const queued = await put(h, ada, conversation, 'queued');
  const cursor = (await sync(h, ada)).next as string;
  const before = await sync(h, ada);

  h.clock.offset += 60;
  await replace(h, bea);

  // Ada was offline throughout. Her first sync from the old cursor brings the notice with the
  // verification reset, in the same response.
  for (const view of [await sync(h, ada, cursor), await sync(h, ada)]) {
    for (const { id } of [fetched, queued]) {
      const update = find(view, id);
      assert.equal(update.status, 'dropped');
      assert.equal(update.cleared, true);
      assert.equal(update.deadline, find(before, id).deadline, 'the deadline is unchanged');
      assert.equal(update.deadline, (id === fetched.id ? fetched : queued).deadline);
    }
    const contact = view.contacts.find((c: any) => c.conversationId === conversation);
    assert.equal(contact.canMessage, false, 'the contact must be verified again');
  }
  // Delivered messages are unchanged, and a hidden read looks exactly like no read.
  const full = await sync(h, ada);
  assert.deepEqual(find(full, unread.id), find(before, unread.id));
  assert.deepEqual(find(full, hidden.id), find(before, hidden.id));
  assert.equal(find(full, unread.id).status, 'delivered');
  assert.equal(find(full, hidden.id).status, 'delivered');
  assert.equal(find(full, hidden.id).cleared, false);
  assert.equal(find(full, shown.id).status, 'read');
  assert.deepEqual(find(full, shown.id), find(before, shown.id));
  // The payload is gone and cannot be sent again.
  const again = await h.call('PUT', `/conversations/${conversation}/messages/${queued.id}`, {
    session: ada.session,
    body: { ciphertext: { opaque: 'queued' } },
  });
  assert.notEqual(again.status, 200);
  const rows = await h.service.context.db.query(
    'select count(*)::int as n from messages where ciphertext is not null',
  );
  assert.equal(rows.rows[0].n, 0, 'no payload stays for the retired installation');

  // Past the deadline the notice goes with the copy, and nothing comes back.
  h.clock.offset += limits.unreadSeconds;
  const late = await sync(h, ada);
  assert.equal(find(late, queued.id).deadline, queued.deadline);
  assert.ok(find(late, queued.id).deadline <= h.clock.now());
  h.clock.offset += limits.readSeconds;
  assert.equal(find(await sync(h, ada), queued.id), undefined);
});

test('a sign-out reports the same, and a message sent afterwards is refused', async (t) => {
  const { h, ada, bea, conversation } = await trio(t);
  const queued = await put(h, ada, conversation, 'queued');
  assert.equal((await h.call('POST', '/logout', { session: bea.session })).status, 204);
  const update = find(await sync(h, ada), queued.id);
  assert.equal(update.status, 'dropped');
  assert.equal(update.deadline, queued.deadline);
  const refused = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    { session: ada.session, body: { ciphertext: { opaque: 'after' } } },
  );
  assert.equal(refused.body.error.code, 'not_verified');
});

test('a blocked sender sees silence, and a later replacement looks as it does without a block', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const cy = await h.person('cyd');
  const dee = await h.person('dee');
  const blocked = await h.connect(ada, bea);
  const silent = await h.connect(cy, dee);

  // Ada's message is stopped by Bea's block. Cy's waits for Dee, who stays offline.
  const stopped = await put(h, ada, blocked, 'stopped');
  const waiting = await put(h, cy, silent, 'waiting');
  const adaBefore = await sync(h, ada);
  const cyBefore = await sync(h, cy);
  assert.equal(
    (await h.call('POST', `/contacts/${blocked}/block`, { session: bea.session })).status,
    200,
  );
  const shape = (u: any, d: number) => ({ status: u.status, deadline: u.deadline - d });
  const adaAfter = await sync(h, ada, adaBefore.next);
  const cyAfter = await sync(h, cy, cyBefore.next);
  // Neither is told anything about the message.
  assert.equal(find(adaAfter, stopped.id), undefined);
  assert.equal(find(cyAfter, waiting.id), undefined);
  // A full sync shows the same status and lifetime for both.
  assert.deepEqual(
    shape(find(await sync(h, ada), stopped.id), stopped.deadline),
    shape(find(await sync(h, cy), waiting.id), waiting.deadline),
  );
  assert.equal(find(await sync(h, ada), stopped.id).status, 'sent');

  // Bea and Dee each replace their installation. Both senders see the same notice.
  await replace(h, bea);
  await replace(h, dee);
  const adaUpdate = find(await sync(h, ada, adaBefore.next), stopped.id);
  const cyUpdate = find(await sync(h, cy, cyBefore.next), waiting.id);
  assert.deepEqual(adaUpdate, { ...cyUpdate, messageId: stopped.id, conversationId: blocked });
  assert.equal(adaUpdate.status, 'dropped');
  assert.equal(adaUpdate.deadline, stopped.deadline);
});

test('account deletion still removes the conversation without a notice', async (t) => {
  const { h, ada, bea, conversation } = await trio(t);
  const queued = await put(h, ada, conversation, 'queued');
  const cursor = (await sync(h, ada)).next as string;
  assert.equal((await h.call('DELETE', '/account', { session: bea.session })).status, 204);
  for (const view of [await sync(h, ada, cursor), await sync(h, ada)]) {
    assert.equal(find(view, queued.id), undefined, 'no update names the message');
    assert.equal(
      view.contacts.some((c: any) => c.conversationId === conversation),
      false,
      'the conversation is gone',
    );
  }
  const dropped = await h.service.context.db.query(
    'select count(*)::int as n from messages where dropped',
  );
  assert.equal(dropped.rows[0].n, 0);
});
