import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, type Envelope } from '../packages/contracts/src/live.ts';
import { ApiFailure, apiBase, createApi } from '../apps/client/src/live/api.ts';
import { LiveEngine, notices, type Account } from '../apps/client/src/live/engine.ts';
import {
  admit,
  afterTransientFailure,
  applyAccepted,
  applyUpdate,
  canRecordRead,
  deadlineOf,
  idStillAcceptable,
  markerFor,
  mergeContacts,
  recordRead,
  retryDelayMs,
  retryWindowOpen,
  sweep,
  syncBackoffMs,
  syncQuery,
  toView,
  undecryptable,
  type LocalMessage,
} from '../apps/client/src/live/model.ts';
import { uuidv4, uuidv7, uuidv7Time } from '../apps/client/src/live/uuid.ts';
import {
  contact,
  fakeCrypto,
  fakeFetch,
  memoryKv,
  memoryWipe,
  syncResponse,
  type Handler,
} from './live-client-fakes.ts';

const t0 = 1_800_000_000; // seconds
const day = 86_400;

function incoming(overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: 'm1',
    conversationId: 'c1',
    from: 'contact',
    text: 'Invented hello',
    timeMs: t0 * 1000,
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    ...overrides,
  };
}

function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    messageId: 'm1',
    conversationId: 'c1',
    ciphertext: { body: 'olleh' },
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    ...overrides,
  };
}

test('UUID version 7 carries the attempt time and the version bits', () => {
  const at = Date.UTC(2026, 11, 16, 12, 0, 0, 123);
  const id = uuidv7(at, (bytes) => bytes.fill(0xff));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(uuidv7Time(id), at);
  assert.equal(uuidv7Time(uuidv4()), null);
  assert.match(uuidv4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const ids = new Set(Array.from({ length: 200 }, () => uuidv7(at)));
  assert.equal(ids.size, 200);
  assert.ok(uuidv7(at) < uuidv7(at + 1));
});

test('the API base accepts an origin or an /api path', () => {
  assert.equal(apiBase(undefined), '/api');
  assert.equal(apiBase(''), '/api');
  assert.equal(apiBase('http://127.0.0.1:4430/'), 'http://127.0.0.1:4430/api');
  assert.equal(apiBase('http://127.0.0.1:4430/api'), 'http://127.0.0.1:4430/api');
});

test('API errors keep their code and installation without bodies in messages', async () => {
  const installation = { installationId: 'i1', kind: 'browser', generation: 2, enrolledAt: t0 };
  const { fetch, calls } = fakeFetch(({ path }) => {
    if (path === '/installations')
      return {
        status: 409,
        body: { error: { code: 'installation_active', message: 'Active', installation } },
      };
    if (path === '/me')
      return { status: 401, body: { error: { code: 'installation_retired', message: 'x' } } };
    if (path === '/contacts') return 'network';
    if (path === '/logout') return { status: 204 };
    if (path.startsWith('/crypto/')) return { status: 200, body: {} };
    return undefined;
  });
  const api = createApi({ base: '/api', session: () => 'token', fetch });
  await assert.rejects(
    api.enroll({ grant: 'g', requestId: 'r', kind: 'browser' }),
    (error: ApiFailure) =>
      error.code === 'installation_active' &&
      error.status === 409 &&
      error.installation?.generation === 2 &&
      !error.transient,
  );
  await assert.rejects(api.me(), (error: ApiFailure) => error.retired);
  await assert.rejects(
    api.contacts(),
    (error: ApiFailure) => error.transient && error.status === 0,
  );
  assert.equal(await api.logout(), undefined);
  const enroll = calls.find((c) => c.path === '/installations');
  assert.deepEqual(enroll?.body, { grant: 'g', requestId: 'r', kind: 'browser' });
  await api.crypto('to_device', { messages: {} }, { eventType: 'm.room.encrypted', txnId: 't/1' });
  assert.equal(calls.at(-1)?.path, '/crypto/sendToDevice/m.room.encrypted/t%2F1');
  assert.equal(calls.at(-1)?.method, 'PUT');
});

test('sign-in calls send no session token', async () => {
  const seen: (string | null)[] = [];
  const api = createApi({
    base: '/api',
    session: () => 'secret-session',
    fetch: async (_url, init) => {
      seen.push(new Headers(init.headers).get('Authorization'));
      return new Response('{}', { status: 200 });
    },
  });
  await api.requestCode('a@example.invalid');
  await api.me();
  assert.deepEqual(seen, [null, 'Bearer secret-session']);
});

test('outbox timing backs off and stops after the retry window', () => {
  assert.equal(retryDelayMs(1), 1000);
  assert.equal(retryDelayMs(3), 4000);
  assert.equal(retryDelayMs(20), 60_000);
  assert.equal(retryDelayMs(1, 30), 30_000);
  const first = t0 * 1000;
  assert.ok(retryWindowOpen(first, first + limits.retrySeconds * 1000 - 1));
  assert.ok(!retryWindowOpen(first, first + limits.retrySeconds * 1000));
  assert.ok(idStillAcceptable(first, first + (limits.acceptSeconds - 1) * 1000));
  assert.ok(!idStillAcceptable(first, first + limits.acceptSeconds * 1000));
  const queued: LocalMessage = {
    id: 'x',
    conversationId: 'c1',
    from: 'me',
    text: 'Invented',
    timeMs: first,
    status: 'queued',
    ciphertext: { a: 1 },
  };
  const early = afterTransientFailure(queued, first + 1000);
  assert.equal(early.status, 'queued');
  assert.equal(early.nextAttemptMs, first + 2000);
  assert.deepEqual(early.ciphertext, { a: 1 });
  const late = afterTransientFailure(queued, first + limits.retrySeconds * 1000 - 500);
  assert.equal(late.status, 'failed');
  assert.equal(late.needsConfirmation, true);
  const accepted = applyAccepted(late, { messageId: 'x', acceptedAt: t0, deadline: t0 + 5 });
  assert.equal(accepted.status, 'sent');
  assert.equal(accepted.deadline, t0 + 5);
});

test('the first read may move the deadline later once, then it only moves earlier', () => {
  const message = incoming();
  const update = (deadline: number, cleared = false) => ({
    messageId: 'm1',
    conversationId: 'c1',
    deadline,
    cleared,
  });
  assert.equal(deadlineOf(message), t0 + limits.unreadSeconds);
  // A read on day six replaces the unread limit with a later read deadline.
  const lateRead = t0 + 6 * day;
  const read = recordRead(message, lateRead);
  assert.equal(read.readAt, lateRead);
  assert.equal(read.readPending, true);
  assert.equal(deadlineOf(read), lateRead + limits.readSeconds);
  assert.ok(deadlineOf(read)! > t0 + limits.unreadSeconds);
  // After that, a later deadline never extends the copy and an earlier one applies.
  assert.equal(
    applyUpdate(read, update(t0 + 30 * day), t0)?.deadline,
    lateRead + limits.readSeconds,
  );
  assert.equal(applyUpdate(read, update(t0 + 10), t0)?.deadline, t0 + 10);
  // The sender adopts the reader's later deadline exactly once.
  const mine: LocalMessage = {
    id: 'm1',
    conversationId: 'c1',
    from: 'me',
    text: 'Invented',
    timeMs: t0 * 1000,
    status: 'sent',
  };
  const sent = applyAccepted(mine, {
    messageId: 'm1',
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
  });
  const extended = applyUpdate(
    sent,
    { ...update(lateRead + limits.readSeconds), status: 'read' },
    t0,
  );
  assert.equal(extended?.deadline, lateRead + limits.readSeconds);
  assert.equal(extended?.status, 'read');
  assert.equal(
    applyUpdate(extended!, update(t0 + 40 * day), t0)?.deadline,
    lateRead + limits.readSeconds,
  );
  // A cleared copy goes at its deadline, unless this device displayed it before the unread limit.
  assert.equal(applyUpdate(message, update(t0, true), t0), null);
  assert.equal(applyUpdate(message, update(t0 + 50, true), t0)?.deadline, t0 + 50);
  const readEarly = recordRead(message, t0 + 100);
  assert.equal(
    applyUpdate(readEarly, update(t0 + 200, true), t0 + 150)?.deadline,
    t0 + 100 + limits.readSeconds,
  );
  assert.equal(applyUpdate(message, update(t0 + 10), t0 + 10), null);
  // A clock behind acceptance still records a valid read.
  assert.equal(recordRead(message, t0 - 50).readAt, t0);
});

test('sent status never moves backwards', () => {
  const mine: LocalMessage = {
    id: 'x',
    conversationId: 'c1',
    from: 'me',
    text: 'Invented',
    timeMs: 0,
    status: 'read',
  };
  const update = applyUpdate(
    mine,
    {
      messageId: 'x',
      conversationId: 'c1',
      status: 'delivered',
      deadline: t0 + day,
      cleared: false,
    },
    t0,
  );
  assert.equal(update?.status, 'read');
});

test('a read counts once, only for a received copy inside its unread window', () => {
  assert.ok(canRecordRead(incoming(), t0 + 1));
  assert.ok(!canRecordRead(incoming({ readAt: t0 }), t0 + 1));
  assert.ok(!canRecordRead(incoming({ from: 'me' }), t0 + 1));
  assert.ok(!canRecordRead(incoming({ text: null }), t0 + 1));
  assert.ok(!canRecordRead(incoming(), t0 + limits.unreadSeconds));
  assert.ok(!canRecordRead(incoming({ deadline: t0 + 5 }), t0 + 5));
});

test('sweep removes copies at the deadline and keeps a marker with a pending read', () => {
  const read = { ...recordRead(incoming(), t0 + 10) };
  const records = {
    messages: { m1: read, m2: incoming({ id: 'm2', deadline: t0 + 50 }) },
    markers: {},
  };
  assert.equal(sweep(records, t0 + 49), null);
  const swept = sweep(records, t0 + 50);
  assert.ok(swept);
  assert.deepEqual(swept.removed, ['m2']);
  assert.ok(swept.messages.m1);
  assert.ok(swept.markers.m2);
  const gone = sweep(records, t0 + 10 + limits.readSeconds);
  assert.ok(gone);
  assert.equal(gone.markers.m1?.pendingAt, t0 + 10);
  // The marker outlives the longest possible deadline and is then dropped.
  const marker = markerFor(read, t0);
  assert.ok(marker && marker.until > t0 + limits.unreadSeconds + limits.readSeconds);
  assert.ok(
    sweep({ messages: {}, markers: { m1: marker } }, marker.until)?.markers.m1 === undefined,
  );
});

test('one copy per message ID: replays, retired IDs and expired envelopes are refused', () => {
  assert.equal(admit(undefined, undefined, envelope(), t0), 'new');
  assert.equal(admit(incoming(), undefined, envelope(), t0), 'repeat');
  assert.equal(admit(incoming({ text: null }), undefined, envelope(), t0), 'decrypt-again');
  assert.equal(admit(undefined, { until: t0 + 20 * day }, envelope(), t0), 'refuse');
  assert.equal(admit(undefined, undefined, envelope({ deadline: t0 + 5 }), t0 + 5), 'refuse');
  assert.equal(admit(incoming({ conversationId: 'other' }), undefined, envelope(), t0), 'refuse');
  assert.equal(admit(incoming({ from: 'me' }), undefined, envelope(), t0), 'refuse');
});

test('sync cursor and contact merging', () => {
  assert.deepEqual(syncQuery(null), { since: null, wait: 0 });
  assert.deepEqual(syncQuery('abc'), { since: 'abc', wait: limits.syncWaitSeconds });
  assert.equal(syncBackoffMs(0), 0);
  assert.equal(syncBackoffMs(1), 1000);
  assert.equal(syncBackoffMs(10), 30_000);
  const a = contact();
  const b = contact({ conversationId: 'c2', username: 'test_sam' });
  assert.deepEqual(
    mergeContacts([a, b], [contact({ canMessage: false, updatedAt: 2 })], false).map((c) => [
      c.conversationId,
      c.canMessage,
    ]),
    [
      ['c1', false],
      ['c2', true],
    ],
  );
  assert.deepEqual(mergeContacts([a, b], [b], true), [b]);
  assert.equal(
    mergeContacts(
      [contact({ updatedAt: 5 })],
      [contact({ updatedAt: 4, canMessage: false })],
      false,
    )[0]?.canMessage,
    true,
  );
});

test('the view model matches the messenger shape', () => {
  const view = toView({
    contacts: [
      contact(),
      contact({ conversationId: 'c2', username: 'test_sam', canMessage: false, iVerified: false }),
      contact({ conversationId: 'c3', username: 'test_pending', state: 'incoming' }),
    ],
    messages: {
      m1: incoming(),
      m2: incoming({ id: 'm2', text: null, timeMs: (t0 + 2) * 1000, acceptedAt: t0 + 2 }),
      m3: incoming({ id: 'm3', deadline: t0 + 1 }),
      m4: {
        id: 'm4',
        conversationId: 'c1',
        from: 'me',
        text: 'Mine',
        timeMs: (t0 + 1) * 1000,
        status: 'sent',
      },
    },
    drafts: { c1: 'Draft' },
    favorites: { c2: true },
    held: {},
    offline: true,
    readIndicators: false,
    now: t0 + 5,
  });
  assert.deepEqual(
    view.conversations.map((c) => [c.id, c.checked, c.favorite, c.unread]),
    [
      ['c1', true, false, 2],
      ['c2', false, true, 0],
    ],
  );
  const thread = view.conversations[0]!;
  assert.deepEqual(
    thread.messages.map((m) => [m.id, m.text, m.from, m.delivery]),
    [
      ['m1', 'Invented hello', 'contact', undefined],
      ['m4', 'Mine', 'me', 'sent'],
      ['m2', undecryptable, 'contact', undefined],
    ],
  );
  assert.equal(view.offline, true);
  assert.equal(view.readIndicators, false);
  assert.equal(view.drafts.c1, 'Draft');
  const held = toView({
    ...view,
    contacts: [contact()],
    messages: {},
    favorites: {},
    held: { c1: true },
    now: t0,
  });
  assert.equal(held.conversations[0]?.checked, false);
});

// ---------------------------------------------------------------------------------------------
// Engine with test-only fakes
// ---------------------------------------------------------------------------------------------

const account: Account = {
  session: 'session-1',
  accountId: 'a1',
  username: 'test_alex',
  installation: { installationId: 'i1', kind: 'browser', generation: 1, enrolledAt: t0 },
  cryptoUserId: '@alex:local',
  cryptoDeviceId: 'DEVICE',
  storeName: 'cryptochat-i1',
};

async function engine(
  handler: Handler,
  options: { kv?: ReturnType<typeof memoryKv>; now?: { ms: number } } = {},
) {
  const kv = options.kv ?? memoryKv();
  const clock = options.now ?? { ms: t0 * 1000 };
  if (!kv.data.has('account')) await kv.set('account', account);
  const port = fakeCrypto();
  const wipe = memoryWipe();
  const http = fakeFetch((call) => {
    const reply = handler(call);
    if (reply !== undefined) return reply;
    if (call.path === '/sync')
      return { status: 200, body: syncResponse({ contacts: [contact()], serverTime: t0 }) };
    return undefined;
  });
  let reloads = 0;
  const live = new LiveEngine({
    api: (session) => createApi({ base: '/api', session, fetch: http.fetch }),
    kv,
    port,
    wipe,
    reload: () => void (reloads += 1),
    nowMs: () => clock.ms,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  await live.start();
  // Let the crypto session open and the first full sync apply.
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  return { live, kv, port, wipe, http, clock, reloads: () => reloads };
}

test('sending encrypts once and retries the identical ciphertext under the same ID', async () => {
  let failures = 2;
  const { live, port, http, clock, kv } = await engine(({ method, path }) => {
    if (method === 'PUT' && path.startsWith('/conversations/c1/messages/')) {
      if (failures-- > 0) return 'network';
      return {
        status: 200,
        body: {
          messageId: path.split('/').at(-1),
          acceptedAt: t0 + 3,
          deadline: t0 + 3 + limits.unreadSeconds,
        },
      };
    }
    return undefined;
  });
  assert.equal(live.getState().crypto, 'ready');
  live.setDraft('c1', '  Invented note  ');
  const id = await live.send('c1');
  assert.ok(id && uuidv7Time(id) === t0 * 1000);
  assert.equal(live.getState().messages[id]?.status, 'queued');
  const stored = await kv.get<LocalMessage>('msg:' + id);
  assert.ok(stored?.ciphertext, 'ciphertext is persisted before submission');
  clock.ms += 1000;
  await live.tick();
  await new Promise((resolve) => setImmediate(resolve));
  clock.ms += 5000;
  await live.tick();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  const puts = http.calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/conversations/'));
  assert.equal(puts.length, 3);
  assert.ok(puts.every((c) => c.path === puts[0]!.path));
  assert.ok(puts.every((c) => JSON.stringify(c.body) === JSON.stringify(puts[0]!.body)));
  assert.deepEqual(port.encrypted, ['Invented note']);
  assert.equal(live.getState().messages[id]?.status, 'sent');
  assert.equal(live.getState().drafts.c1, '');
  live.stop();
});

test('receiving decrypts once, posts delivered, reads once and refuses a replay after deletion', async () => {
  const kv = memoryKv();
  let readReplies = 0;
  const { live, http, clock } = await engine(
    ({ path, body }) => {
      if (path === '/messages/m1/delivered') return { status: 204 };
      if (path === '/messages/m1/read') {
        readReplies += 1;
        if (readReplies === 1) return 'network';
        return {
          status: 200,
          body: {
            outcome: 'recorded',
            deadline: (body as { readAt: number }).readAt + limits.readSeconds,
          },
        };
      }
      return undefined;
    },
    { kv },
  );
  await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.getState().messages.m1?.text, 'hello');
  assert.equal(http.calls.filter((c) => c.path === '/messages/m1/delivered').length, 1);

  // Not visible: no read.
  live.setVisible(false);
  live.setViewing('c1');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.getState().messages.m1?.readAt, undefined);
  clock.ms += 60_000;
  live.setVisible(true);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  const readAt = t0 + 60;
  assert.equal(live.getState().messages.m1?.readAt, readAt);
  assert.equal(live.getState().messages.m1?.readPending, true);
  // The lost reply is retried with the same original time.
  clock.ms += 10_000;
  await live.tick();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  const reads = http.calls.filter((c) => c.path === '/messages/m1/read');
  assert.equal(reads.length, 2);
  assert.ok(reads.every((c) => (c.body as { readAt: number }).readAt === readAt));
  assert.equal(live.getState().messages.m1?.readPending, false);

  // At the deadline the copy is removed from memory and storage, and a replay is refused.
  clock.ms = (readAt + limits.readSeconds) * 1000;
  await live.tick();
  assert.equal(live.getState().messages.m1, undefined);
  assert.equal(kv.data.has('msg:m1'), false);
  assert.ok(kv.data.has('marker:m1'));
  await live.applySync(
    syncResponse({
      messages: [envelope({ deadline: t0 + 20 * day })],
      serverTime: readAt + limits.readSeconds,
    }),
    false,
  );
  assert.equal(live.getState().messages.m1, undefined);
  live.stop();
});

test('a failed decryption stores a neutral placeholder and no receipt', async () => {
  const { live, port, http } = await engine(() => undefined);
  port.failDecrypt.add('m1');
  await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  assert.equal(live.getState().messages.m1?.text, null);
  assert.equal(http.calls.filter((c) => c.path.endsWith('/delivered')).length, 0);
  const view = toView({ ...live.getState(), now: t0 });
  assert.equal(view.conversations[0]?.messages[0]?.text, undecryptable);
  live.stop();
});

test('a cleared update removes the local copy at its deadline', async () => {
  const { live, kv, clock } = await engine(({ path }) =>
    path.endsWith('/delivered') ? { status: 204 } : undefined,
  );
  await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await live.applySync(
    syncResponse({
      updates: [{ messageId: 'm1', conversationId: 'c1', deadline: t0 + day, cleared: true }],
      serverTime: t0,
    }),
    false,
  );
  assert.equal(live.getState().messages.m1?.deadline, t0 + day);
  clock.ms = (t0 + day) * 1000;
  await live.tick();
  assert.equal(live.getState().messages.m1, undefined);
  assert.equal(kv.data.has('msg:m1'), false);
  // The ID stays refused after deletion.
  await live.applySync(
    syncResponse({ messages: [envelope({ deadline: t0 + 3 * day })], serverTime: t0 + day }),
    false,
  );
  assert.equal(live.getState().messages.m1, undefined);
  live.stop();
});

test('expired copies are removed on load before anything renders', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('msg:m1', incoming({ deadline: t0 + 5 }));
  await kv.set('msg:m2', incoming({ id: 'm2' }));
  const { live } = await engine(() => undefined, { kv, now: { ms: (t0 + 5) * 1000 } });
  assert.equal(live.getState().messages.m1, undefined);
  assert.ok(live.getState().messages.m2);
  assert.equal(kv.data.has('msg:m1'), false);
  live.stop();
});

test('a retired installation wipes local data, reloads and removes the crypto store on start', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('msg:m2', incoming({ id: 'm2' }));
  const { live, wipe, reloads } = await engine(
    ({ path }) =>
      path === '/sync'
        ? { status: 401, body: { error: { code: 'installation_retired', message: 'x' } } }
        : undefined,
    { kv },
  );
  assert.equal(live.getState().phase, 'signed-out');
  assert.equal(reloads(), 1);
  assert.equal(kv.data.size, 0);
  assert.deepEqual(wipe.get(), { storeName: 'cryptochat-i1', notice: notices.retired });
  // The reloaded page removes the crypto store before opening anything.
  const port = fakeCrypto();
  const next = new LiveEngine({
    api: (session) => createApi({ base: '/api', session, fetch: async () => new Response('{}') }),
    kv,
    port,
    wipe,
    reload: () => {},
    setTimer: () => 0,
    clearTimer: () => {},
  });
  await next.start();
  assert.deepEqual(port.destroyed, ['cryptochat-i1']);
  assert.equal(port.session, null);
  assert.equal(next.getState().notice, notices.retired);
  assert.equal(wipe.get(), null);
});

test('a not_verified answer holds the conversation and fails the message for confirmation', async () => {
  const { live } = await engine(({ method, path }) => {
    if (method === 'PUT' && path.startsWith('/conversations/'))
      return { status: 403, body: { error: { code: 'not_verified', message: 'x' } } };
    if (path === '/contacts')
      return {
        status: 200,
        body: [contact({ canMessage: false, iVerified: false, peerGeneration: 2 })],
      };
    return undefined;
  });
  live.setDraft('c1', 'Invented');
  const id = await live.send('c1');
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(id);
  assert.equal(live.getState().messages[id]?.status, 'failed');
  assert.equal(live.getState().messages[id]?.stale, true);
  assert.equal(live.getState().held.c1, true);
  assert.equal(live.canSend('c1'), false);
  live.stop();
});
