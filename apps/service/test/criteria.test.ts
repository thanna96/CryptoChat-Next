/* eslint-disable @typescript-eslint/no-explicit-any */
// Cases named by the M2 to M4 criteria that earlier service tests did not cover: receipts as a
// set, a stale read-indicator setting, concurrent sends, sends racing a replacement, recovery
// with no surviving installation and contact consent edge cases. Synthetic people only. The
// harness clock stands still; tests move it with `offset`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits } from '@cryptochat/contracts/live';
import { routes } from '../src/routes.ts';
import { fromEnrollment, harness, uuid7, type Harness, type Person } from './harness.ts';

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

const delivered = (h: Harness, p: Person, id: string) =>
  h.call('POST', `/messages/${id}/delivered`, { session: p.session });

const read = (h: Harness, p: Person, id: string, readAt: number) =>
  h.call('POST', `/messages/${id}/read`, { session: p.session, body: { readAt } });

/** The sender's view of one message from a full sync. */
const senderView = async (h: Harness, p: Person, id: string) =>
  (await h.call('GET', '/sync', { session: p.session })).body.updates.find(
    (u: any) => u.messageId === id,
  );

/** Replaces the person's installation from a clean device with a fresh sign-in. */
async function replace(h: Harness, p: Person) {
  const { grant, body } = await h.signIn(p.email);
  const current = body.installation;
  const enrolled = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: current.installationId,
        generation: current.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  return fromEnrollment(p.name, p.email, enrolled.body);
}

test('receipts: forged, delayed, duplicated and reordered receipts never regress or leak', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const cy = await h.person('cy_third');
  const other = await h.connect(bea, cy);

  // Forged: unknown and malformed IDs, the sender, a third account and the recipient's other
  // conversation partner never move a status.
  const id = uuid7(h.clock.now());
  assert.equal((await put(h, ada, conversation, id, { opaque: 'forged' })).status, 200);
  assert.equal((await delivered(h, bea, uuid7(h.clock.now()))).status, 404);
  assert.equal((await delivered(h, bea, 'not-a-uuid')).status, 400);
  for (const p of [ada, cy]) {
    assert.equal((await delivered(h, p, id)).status, 404);
    assert.equal((await read(h, p, id, h.clock.now())).status, 404);
  }
  // A message in another conversation of the same recipient answers only for its own recipient.
  const elsewhere = uuid7(h.clock.now());
  assert.equal((await put(h, cy, other, elsewhere, { opaque: 'elsewhere' })).status, 200);
  assert.equal((await delivered(h, ada, elsewhere)).status, 404);
  assert.equal((await senderView(h, ada, id)).status, 'sent');
  assert.equal((await senderView(h, cy, elsewhere)).status, 'sent');

  // A read before the envelope was fetched is refused and changes nothing.
  const early = await read(h, bea, id, h.clock.now());
  assert.equal(early.status, 409);
  assert.equal((await senderView(h, ada, id)).status, 'sent');

  // Duplicated: many concurrent receipts and reads give one status and one deadline.
  await h.call('GET', '/sync', { session: bea.session });
  const readAt = h.clock.now();
  const burst = await Promise.all([
    ...Array.from({ length: 6 }, () => delivered(h, bea, id)),
    ...Array.from({ length: 6 }, () => read(h, bea, id, readAt)),
  ]);
  assert.ok(burst.every((r) => r.status === 204 || r.status === 200));
  const deadlines = new Set(burst.filter((r) => r.status === 200).map((r) => r.body.deadline));
  assert.deepEqual([...deadlines], [readAt + limits.readSeconds]);
  const first = await senderView(h, ada, id);
  assert.equal(first.status, 'read');
  assert.equal(first.deadline, readAt + limits.readSeconds);

  // Delayed: a read stamped later and a delivery receipt arriving after the read move nothing.
  h.clock.offset += 3600;
  assert.equal((await read(h, bea, id, h.clock.now())).body.outcome, 'kept');
  assert.equal((await delivered(h, bea, id)).status, 204);
  assert.deepEqual(await senderView(h, ada, id), first);

  // Delayed past the deadline: receipts for a cleared message change nothing and restore nothing.
  h.clock.offset += limits.readSeconds;
  const gone = await senderView(h, ada, id);
  assert.equal(gone.cleared, true);
  assert.equal((await delivered(h, bea, id)).status, 204);
  const late = await read(h, bea, id, readAt - 10);
  assert.equal(late.body.outcome, 'expired');
  assert.deepEqual(await senderView(h, ada, id), gone);
  const beaSync = await h.call('GET', '/sync', { session: bea.session });
  assert.ok(!beaSync.body.messages.some((m: any) => m.messageId === id));
});

test('receipts: a read that overtakes its delivery receipt still shows as delivered', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  // Indicators off, so the read itself is never shown to the sender.
  await h.call('PUT', '/me/preferences', { session: bea.session, body: { readIndicators: false } });
  h.clock.offset += limits.skewSeconds + 1;
  const id = uuid7(h.clock.now());
  await put(h, ada, conversation, id, { opaque: 'reordered' });
  await h.call('GET', '/sync', { session: bea.session });
  // The delivery receipt is lost or delayed; the read arrives first.
  assert.equal((await read(h, bea, id, h.clock.now())).body.outcome, 'recorded');
  const update = await senderView(h, ada, id);
  assert.equal(update.status, 'delivered', 'a read implies the copy reached the installation');
  // The late delivery receipt keeps it there.
  assert.equal((await delivered(h, bea, id)).status, 204);
  assert.equal((await senderView(h, ada, id)).status, 'delivered');
});

test('a stale read-indicator setting never discloses a read and enabling never backfills', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const one = uuid7(h.clock.now());
  const two = uuid7(h.clock.now());
  for (const id of [one, two]) await put(h, ada, conversation, id, { opaque: id });
  await h.call('GET', '/sync', { session: bea.session });

  // One tab turns indicators off. Another tab of the same profile still holds the old setting,
  // reads offline and reports the reads when it reconnects. The reported time before the switch
  // is hidden too: the setting in force when the report arrives decides.
  h.clock.offset += 60;
  const off = h.clock.now();
  const turned = await h.call('PUT', '/me/preferences', {
    session: bea.session,
    body: { readIndicators: false },
  });
  assert.equal(turned.body.readIndicators, false);
  h.clock.offset += 3600;
  const afterSwitch = await read(h, bea, one, off + 120);
  assert.equal(afterSwitch.body.deadline, off + 120 + limits.readSeconds, 'expiry still moves');
  const beforeSwitch = await read(h, bea, two, off - 30);
  assert.equal(beforeSwitch.body.deadline, off - 30 + limits.readSeconds);
  for (const id of [one, two]) {
    const update = await senderView(h, ada, id);
    assert.equal(update.status, 'delivered', 'a hidden read shows as delivered at most');
  }

  // Turning indicators back on later does not reveal either read, even when a stale tab reports
  // an earlier read time again after the switch.
  await h.call('PUT', '/me/preferences', { session: bea.session, body: { readIndicators: true } });
  h.clock.offset += limits.skewSeconds + 60;
  assert.equal((await read(h, bea, one, off + 100)).body.outcome, 'recorded');
  assert.equal((await read(h, bea, two, h.clock.now())).body.outcome, 'kept');
  for (const id of [one, two]) {
    assert.equal((await senderView(h, ada, id)).status, 'delivered');
  }
  // The earlier read time moved the shared deadline earlier, never later.
  assert.equal((await senderView(h, ada, one)).deadline, off + 100 + limits.readSeconds);

  // A message read only after indicators have been on for longer than the skew shows as read.
  const three = uuid7(h.clock.now());
  await put(h, ada, conversation, three, { opaque: 'three' });
  await h.call('GET', '/sync', { session: bea.session });
  await read(h, bea, three, h.clock.now());
  assert.equal((await senderView(h, ada, three)).status, 'read');
});

test('concurrent sends in both directions give each side one copy in one order', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const sends: { from: Person; id: string }[] = [];
  for (let i = 0; i < 12; i++) {
    sends.push({ from: ada, id: uuid7(h.clock.now()) });
    sends.push({ from: bea, id: uuid7(h.clock.now()) });
  }
  // Every send goes out at once, and each is repeated as a lost reply would cause.
  const results = await Promise.all(
    [...sends, ...sends].map((s) => put(h, s.from, conversation, s.id, { opaque: s.id })),
  );
  assert.ok(
    results.every((r) => r.status === 200),
    JSON.stringify(results.find((r) => r.status !== 200)?.body),
  );
  for (const [me, peer] of [
    [ada, bea],
    [bea, ada],
  ] as const) {
    const full = (await h.call('GET', '/sync', { session: me.session })).body;
    const received = full.messages.map((m: any) => m.messageId);
    const expected = sends.filter((s) => s.from === peer).map((s) => s.id);
    assert.equal(received.length, expected.length, 'one envelope per message');
    assert.deepEqual([...received].sort(), [...expected].sort());
    // The service order is stable: a second full sync lists the same order.
    const again = (await h.call('GET', '/sync', { session: me.session })).body;
    assert.deepEqual(
      again.messages.map((m: any) => m.messageId),
      received,
    );
    const mine = full.updates.filter((u: any) => u.status !== undefined);
    assert.deepEqual(
      mine.map((u: any) => u.messageId).sort(),
      sends
        .filter((s) => s.from === me)
        .map((s) => s.id)
        .sort(),
    );
  }
});

test('sends racing a replacement never reach the new installation', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const ids = Array.from({ length: 10 }, () => uuid7(h.clock.now()));
  const [replaced, ...results] = await Promise.all([
    replace(h, bea),
    ...ids.map((id) => put(h, ada, conversation, id, { opaque: id })),
  ]);
  // Each send was either accepted for the old installation or refused as unverified.
  for (const r of results) {
    assert.ok(r.status === 200 || r.body.error.code === 'not_verified', JSON.stringify(r.body));
  }
  const fresh = (await h.call('GET', '/sync', { session: replaced.session })).body;
  assert.deepEqual(fresh.messages, [], 'the new installation starts empty');
  assert.deepEqual(fresh.updates, []);
  // Every accepted copy is reported cleared to the sender, so its queue does not wait on it.
  const adaView = (await h.call('GET', '/sync', { session: ada.session })).body.updates;
  results.forEach((r, i) => {
    if (r.status !== 200) return;
    const update = adaView.find((u: any) => u.messageId === ids[i]);
    assert.equal(update.cleared, true, 'accepted for the retired installation, then cleared');
  });
  // A retry of any of them, accepted or not, is refused until both verify again.
  for (const id of ids) {
    const retry = await put(h, ada, conversation, id, { opaque: id });
    assert.ok(
      ['expired', 'not_verified'].includes(retry.body.error?.code),
      JSON.stringify(retry.body),
    );
  }
  const later = await h.call('GET', '/sync', { session: replaced.session });
  assert.deepEqual(later.body.messages, []);
});

test('recovery with no surviving installation: fresh identity, no history, verify again', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  // A message Bea read, and one she never fetched before her only device was lost.
  const seen = uuid7(h.clock.now());
  await put(h, ada, conversation, seen, { opaque: 'seen' });
  await h.call('GET', '/sync', { session: bea.session });
  await delivered(h, bea, seen);
  await read(h, bea, seen, h.clock.now());
  h.clock.offset += 60;
  const lost = uuid7(h.clock.now());
  assert.equal((await put(h, ada, conversation, lost, { opaque: 'lost' })).status, 200);

  // A wrong code and a reused code do not open anything.
  assert.equal((await h.call('POST', '/auth/code', { body: { email: bea.email } })).status, 202);
  const wrong = await h.call('POST', '/auth/verify', {
    body: { email: bea.email, code: '000000' },
  });
  assert.equal(wrong.status, 400);
  // Email access alone reads nothing: the grant is not a session.
  const { grant, body } = await h.signIn(bea.email);
  assert.equal(body.installation.installationId, bea.installationId);
  for (const path of ['/sync', '/contacts', '/me']) {
    const denied = await h.call('GET', path, { session: grant });
    assert.equal(denied.status, 401, path);
  }
  // Signing in alone changes nothing; recovery is an explicit reset.
  const plain = await h.call('POST', '/installations', {
    body: { grant, requestId: crypto.randomUUID(), kind: 'browser' },
  });
  assert.equal(plain.body.error.code, 'installation_active');
  const recovered = await replace(h, bea);
  assert.equal(recovered.generation, bea.generation + 1);
  assert.notEqual(recovered.deviceId, bea.deviceId);

  // The new installation holds no history and no trust.
  const full = (await h.call('GET', '/sync', { session: recovered.session })).body;
  assert.deepEqual(full.messages, []);
  assert.deepEqual(full.updates, []);
  const beaContact = full.contacts.find((c: any) => c.conversationId === conversation);
  assert.equal(beaContact.state, 'accepted');
  assert.equal(beaContact.canMessage, false);
  assert.equal(beaContact.iVerified, false);

  // Ada is told the identity changed and cannot send until both verify again.
  const adaSync = (await h.call('GET', '/sync', { session: ada.session })).body;
  const adaContact = adaSync.contacts.find((c: any) => c.conversationId === conversation);
  assert.equal(adaContact.peerGeneration, recovered.generation);
  assert.equal(adaContact.canMessage, false);
  assert.ok(adaSync.crypto.deviceListsChanged.includes(bea.userId));
  assert.equal(adaSync.updates.find((u: any) => u.messageId === lost).cleared, true);
  const blocked = await put(h, ada, conversation, uuid7(h.clock.now()), { opaque: 'early' });
  assert.equal(blocked.body.error.code, 'not_verified');
  // The old session is retired everywhere.
  assert.equal(
    (await h.call('GET', '/sync', { session: bea.session })).body.error.code,
    'installation_retired',
  );
  assert.equal((await delivered(h, bea, lost)).body.error.code, 'installation_retired');

  // Verifying the old generation is refused; the current one restores messaging.
  const stale = await h.call('POST', `/contacts/${conversation}/verified`, {
    session: ada.session,
    body: { peerGeneration: bea.generation },
  });
  assert.equal(stale.body.error.code, 'replacement_stale');
  await h.call('POST', `/contacts/${conversation}/verified`, {
    session: ada.session,
    body: { peerGeneration: recovered.generation },
  });
  const both = await h.call('POST', `/contacts/${conversation}/verified`, {
    session: recovered.session,
    body: { peerGeneration: ada.generation },
  });
  assert.equal(both.body.canMessage, true);
  h.clock.offset += 1;
  const next = uuid7(h.clock.now());
  assert.equal((await put(h, ada, conversation, next, { opaque: 'next' })).status, 200);
  const arrived = (await h.call('GET', '/sync', { session: recovered.session })).body.messages;
  assert.deepEqual(
    arrived.map((m: any) => m.messageId),
    [next],
  );
});

test('contact consent edge cases never confer trust or open messaging', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const bea = await h.person('bea');
  const self = await h.call('POST', '/contacts', {
    session: ada.session,
    body: { username: 'ada' },
  });
  assert.equal(self.status, 400);
  const asked = await h.call('POST', '/contacts', {
    session: ada.session,
    body: { username: 'bea' },
  });
  const id = asked.body.conversationId;
  // A duplicate request is the same pending request, not a second one or an acceptance.
  const again = await h.call('POST', '/contacts', {
    session: ada.session,
    body: { username: 'bea' },
  });
  assert.equal(again.body.conversationId, id);
  assert.equal(again.body.state, 'outgoing');
  // The requester cannot accept their own request; nobody can verify or message before accept.
  assert.equal(
    (await h.call('POST', `/contacts/${id}/accept`, { session: ada.session })).status,
    409,
  );
  for (const p of [ada, bea]) {
    const early = await h.call('POST', `/contacts/${id}/verified`, {
      session: p.session,
      body: { peerGeneration: 1 },
    });
    assert.equal(early.status, 409);
    const message = await put(h, p, id, uuid7(h.clock.now()), { opaque: 'early' });
    assert.equal(message.body.error.code, 'not_verified');
  }
  // After acceptance, one-sided verification is not enough in either direction.
  await h.call('POST', `/contacts/${id}/accept`, { session: bea.session });
  const half = await h.call('POST', `/contacts/${id}/verified`, {
    session: ada.session,
    body: { peerGeneration: bea.generation },
  });
  assert.equal(half.body.iVerified, true);
  assert.equal(half.body.canMessage, false);
  for (const p of [ada, bea]) {
    const message = await put(h, p, id, uuid7(h.clock.now()), { opaque: 'half' });
    assert.equal(message.body.error.code, 'not_verified');
  }
  // A verification for a generation that does not exist is refused, never stored.
  const invented = await h.call('POST', `/contacts/${id}/verified`, {
    session: bea.session,
    body: { peerGeneration: ada.generation + 1 },
  });
  assert.equal(invented.body.error.code, 'replacement_stale');
  // Only the blocker can unblock; the other side's unblock changes nothing.
  await h.call('POST', `/contacts/${id}/verified`, {
    session: bea.session,
    body: { peerGeneration: ada.generation },
  });
  await h.call('POST', `/contacts/${id}/block`, { session: bea.session });
  const notMine = await h.call('POST', `/contacts/${id}/unblock`, { session: ada.session });
  assert.equal(notMine.body.canMessage, false);
  const still = await put(h, ada, id, uuid7(h.clock.now()), { opaque: 'blocked' });
  assert.equal(still.body.error.code, 'not_verified');
  // Verifying while blocked is refused for the blocker.
  const whileBlocked = await h.call('POST', `/contacts/${id}/verified`, {
    session: bea.session,
    body: { peerGeneration: ada.generation },
  });
  assert.equal(whileBlocked.body.error.code, 'blocked');
});

test('an interrupted sign-in resumes safely and never displaces an installation by itself', async (t) => {
  const h = await harness(t);
  // A code verified, then the page closed before a username was picked: the grant lapses.
  const { grant } = await h.signIn('ada@example.invalid');
  h.clock.offset += limits.codeSeconds + 1;
  const late = await h.call('POST', '/account', { body: { grant, username: 'ada' } });
  assert.equal(late.body.error.code, 'grant_expired');
  const lateEnroll = await h.call('POST', '/installations', {
    body: { grant, requestId: crypto.randomUUID(), kind: 'browser' },
  });
  assert.equal(lateEnroll.body.error.code, 'grant_expired');
  // Starting again with a fresh code works, and the name was never taken by the lapsed attempt.
  const fresh = await h.signIn('ada@example.invalid', 'ada');
  assert.equal(fresh.body.account, null, 'the account did not exist before this attempt');
  // The enrollment reply is lost. Repeating the same request returns the same installation.
  const requestId = crypto.randomUUID();
  const first = await h.call('POST', '/installations', {
    body: { grant: fresh.grant, requestId, kind: 'browser' },
  });
  assert.equal(first.status, 201);
  const repeat = await h.call('POST', '/installations', {
    body: { grant: fresh.grant, requestId, kind: 'browser' },
  });
  assert.equal(repeat.status, 201);
  assert.equal(repeat.body.installation.installationId, first.body.installation.installationId);
  assert.equal(repeat.body.replaced, false);
  // The grant is spent: under a new request ID it neither replaces that installation nor asks to.
  const other = await h.call('POST', '/installations', {
    body: { grant: fresh.grant, requestId: crypto.randomUUID(), kind: 'browser' },
  });
  assert.equal(other.body.error.code, 'grant_expired');
  for (const session of [first.body.session, repeat.body.session]) {
    assert.equal((await h.call('GET', '/me', { session })).status, 200);
  }
});

test('every route that needs a session refuses anonymous callers and a retired installation', async (t) => {
  const { h, ada, bea, conversation } = await pair(t);
  const id = uuid7(h.clock.now());
  await put(h, ada, conversation, id, { opaque: 'matrix' });
  // One concrete path per route, so a route added later without a case fails here.
  const samples: Record<string, string> = {
    '/me': '/me',
    '/me/preferences': '/me/preferences',
    '/logout': '/logout',
    '/account': '/account',
    '/users': '/users/ada',
    '/contacts': '/contacts',
    '/contacts/action': `/contacts/${conversation}/block`,
    '/contacts/verified': `/contacts/${conversation}/verified`,
    '/contacts/report': `/contacts/${conversation}/report`,
    '/crypto/keys/upload': '/crypto/keys/upload',
    '/crypto/keys/query': '/crypto/keys/query',
    '/crypto/keys/claim': '/crypto/keys/claim',
    '/crypto/keys/signatures/upload': '/crypto/keys/signatures/upload',
    '/crypto/keys/device_signing/upload': '/crypto/keys/device_signing/upload',
    '/crypto/sendToDevice': '/crypto/sendToDevice/m.test/txn1',
    '/sync': '/sync',
    '/conversations/messages': `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    '/messages/delivered': `/messages/${id}/delivered`,
    '/messages/read': `/messages/${id}/read`,
  };
  const guarded = routes().filter((route) => !route.open);
  const cases = guarded.map((route) => {
    const path = Object.values(samples).find((sample) => route.pattern.test(sample));
    assert.ok(path, `no sample for ${route.method} ${route.pattern}`);
    return { method: route.method, path };
  });
  // Bea is replaced, so her old session belongs to a retired installation.
  await replace(h, bea);
  const body = { body: {}, readAt: h.clock.now(), readIndicators: false, reason: 'spam' };
  for (const { method, path } of cases) {
    const options = { body: method === 'GET' ? undefined : body };
    const anonymous = await h.call(method, path, options);
    assert.equal(anonymous.status, 401, `${method} ${path}`);
    assert.equal(anonymous.body.error.code, 'unauthenticated', `${method} ${path}`);
    const retired = await h.call(method, path, { ...options, session: bea.session });
    assert.equal(retired.status, 401, `${method} ${path}`);
    assert.equal(retired.body.error.code, 'installation_retired', `${method} ${path}`);
  }
  // Nothing the refused calls carried changed Ada's view.
  const contact = (await h.call('GET', '/contacts', { session: ada.session })).body.find(
    (c: any) => c.conversationId === conversation,
  );
  assert.equal(contact.state, 'accepted');
});
