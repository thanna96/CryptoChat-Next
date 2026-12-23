import assert from 'node:assert/strict';
import test from 'node:test';
import {
  limits,
  stateHeader,
  type Contact,
  type Envelope,
} from '../packages/contracts/src/live.ts';
import { ApiFailure, apiBase, createApi } from '../apps/client/src/live/api.ts';
import { CryptoRefused } from '../apps/client/src/live/crypto-port.ts';
import { LiveEngine, notices, type Account } from '../apps/client/src/live/engine.ts';
import {
  admit,
  afterTransientFailure,
  applyAccepted,
  applyUpdate,
  canRecordRead,
  deadlineOf,
  droppedCount,
  droppedSummary,
  droppedText,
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
  memoryVault,
  memoryWipe,
  syncResponse,
  verifiedPins,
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
  await api.requestCode('a@example.invalid', 'sign-in');
  await api.me();
  assert.deepEqual(seen, [null, 'Bearer secret-session']);
});

// A host in front of the service can answer for it, for example with a page while it wakes.
const wakingPage = () =>
  new Response('<!doctype html><title>Waking up</title>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  });

test('a success that is not the answer of the service counts as no answer', async () => {
  const cut = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"messageId":'));
          controller.error(new TypeError('The connection was lost.'));
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  for (const answer of [wakingPage, cut, () => new Response('', { status: 200 })]) {
    const api = createApi({ base: '/api', session: () => 'token', fetch: async () => answer() });
    const unanswered = (error: ApiFailure) =>
      error instanceof ApiFailure &&
      error.status === 0 &&
      error.code === 'network' &&
      error.transient &&
      !error.retired;
    await assert.rejects(api.requestCode('a@example.invalid', 'sign-in'), unanswered);
    await assert.rejects(api.send('c1', 'm1', {}), unanswered);
    await assert.rejects(api.read('m1', t0), unanswered);
    await assert.rejects(
      api.crypto('to_device', {}, { eventType: 'm.room.encrypted', txnId: 't1' }),
      unanswered,
    );
    await assert.rejects(api.sync(null, 0), unanswered);
  }
  // A 204 never has a body, and an aborted call stays an abort.
  const empty = createApi({
    base: '/api',
    session: () => 'token',
    fetch: async () => new Response(null, { status: 204 }),
  });
  assert.equal(await empty.delivered('m1'), undefined);
  const stop = new AbortController();
  const aborted = createApi({
    base: '/api',
    session: () => 'token',
    fetch: async () => {
      stop.abort();
      return cut();
    },
  });
  await assert.rejects(
    aborted.sync('1', 25, stop.signal),
    (error) => !(error instanceof ApiFailure),
  );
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
    timeMs: t0 * 1000,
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
  options: {
    kv?: ReturnType<typeof memoryKv>;
    now?: { ms: number };
    prepare?: (port: ReturnType<typeof fakeCrypto>) => void;
  } = {},
) {
  const kv = options.kv ?? memoryKv();
  const clock = options.now ?? { ms: t0 * 1000 };
  if (!kv.data.has('account')) await kv.set('account', account);
  if (!kv.data.has('pins')) await kv.set('pins', verifiedPins());
  const port = fakeCrypto();
  options.prepare?.(port);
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
    api: (session, state) => createApi({ base: '/api', session, state, fetch: http.fetch }),
    kv,
    vault: memoryVault(),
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

test('a page answered in place of the service leaves a message queued and sends it once later', async () => {
  let waking = 2;
  const { live, http, clock, port } = await engine(({ method, path }) => {
    if (method === 'PUT' && path.startsWith('/conversations/c1/messages/')) {
      if (waking-- > 0) return wakingPage();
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
  live.setDraft('c1', 'Invented note');
  const id = (await live.send('c1'))!;
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.getState().messages[id]?.status, 'queued');
  for (const ms of [1000, 5000]) {
    clock.ms += ms;
    await live.tick();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  }
  const puts = http.calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/conversations/'));
  assert.equal(puts.length, 3);
  assert.ok(puts.every((c) => c.path === puts[0]!.path));
  assert.ok(puts.every((c) => JSON.stringify(c.body) === JSON.stringify(puts[0]!.body)));
  assert.deepEqual(port.encrypted, ['Invented note']);
  assert.equal(live.getState().messages[id]?.status, 'sent');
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
  live.setPresented('c1', ['m1']);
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

test('a message that is cleared during its decryption is not stored', async () => {
  const text = 'Synthetic text that must not come back.';
  const incomingEnvelope = envelope({ ciphertext: { body: [...text].reverse().join('') } });
  const blocked = contact({ state: 'blocked', canMessage: false, clearedAt: t0 + 1 });
  const cases: [string, Contact[][]][] = [
    ['a block', [[blocked]]],
    ['a block and an unblock', [[blocked], [contact({ clearedAt: t0 + 1 })]]],
    ['a removal', [[]]],
    ['a removal and a new request', [[], [contact({ clearedAt: t0 + 1 })]]],
  ];
  for (const waiting of [false, true])
    for (const [name, lists] of cases) {
      const kv = memoryKv();
      if (waiting)
        await kv.set('msg:' + incomingEnvelope.messageId, {
          ...incoming({ text: null, awaitingKey: incomingEnvelope.ciphertext }),
        });
      const { live, port, http } = await engine(() => undefined, {
        kv,
        prepare: (fake) => {
          if (waiting) fake.decryptErrors.push({ code: 'missing_key' });
        },
      });
      const decrypt = port.session!.decrypt;
      let finish = () => {};
      const gate = new Promise<void>((resolve) => (finish = resolve));
      let started = false;
      port.session!.decrypt = async (input) => {
        started = true;
        await gate;
        return decrypt(input);
      };
      const receiving = live.applySync(
        syncResponse({ serverTime: t0, messages: [incomingEnvelope] }),
        false,
      );
      await settle();
      assert.ok(started, name);
      for (const contacts of lists)
        await live.applySync(syncResponse({ serverTime: t0 + 1, contacts }), false);
      finish();
      await receiving;
      await settle();
      assert.deepEqual(live.getState().messages, {}, name);
      assert.doesNotMatch(JSON.stringify([...kv.data]), /must not come back/, name);
      assert.ok(!http.calls.some((call) => call.path.endsWith('/delivered')), name);
      live.stop();
    }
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

test('a dropped message keeps its text and deadline, says why, survives a reload and expires', async () => {
  const kv = memoryKv();
  const mine: LocalMessage = {
    id: 'mine1',
    conversationId: 'c1',
    from: 'me',
    text: 'Invented note to a retired installation.',
    timeMs: t0 * 1000,
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    status: 'sent',
    ciphertext: { opaque: 'mine1' },
    submitted: true,
  };
  await kv.set('msg:mine1', mine);
  const first = await engine(() => undefined, { kv, now: { ms: (t0 + 60) * 1000 } });
  const dropped = {
    messageId: 'mine1',
    conversationId: 'c1',
    status: 'dropped' as const,
    deadline: t0 + limits.unreadSeconds,
    cleared: true,
  };
  await first.live.applySync(syncResponse({ updates: [dropped], serverTime: t0 + 60 }), false);
  const kept = first.live.getState().messages.mine1!;
  assert.equal(kept.status, 'dropped');
  assert.equal(kept.text, mine.text);
  assert.equal(kept.deadline, t0 + limits.unreadSeconds, 'the deadline is neither moved nor reset');
  assert.equal(kept.ciphertext, undefined, 'nothing is kept for a resend');
  const shown = toView({ ...first.live.getState(), now: t0 + 60 }).conversations[0]!.messages[0]!;
  assert.equal(shown.delivery, 'dropped');
  assert.equal(shown.note, droppedText);
  assert.equal(droppedCount(first.live.getState().messages, 'c1', t0 + 60), 1);
  assert.equal(droppedCount(first.live.getState().messages, 'c1', t0 + limits.unreadSeconds), 0);
  assert.equal(
    droppedSummary(1),
    '1 message you sent was not delivered: their installation was replaced or signed out first.',
  );
  assert.match(droppedSummary(2), /^2 messages you sent were not delivered/);
  // A later status never turns it back, and nothing was sent for it.
  await first.live.applySync(
    syncResponse({ updates: [{ ...dropped, status: 'sent' }], serverTime: t0 + 61 }),
    false,
  );
  assert.equal(first.live.getState().messages.mine1?.status, 'dropped');
  assert.equal(first.http.calls.filter((c) => c.path.includes('/messages/')).length, 0);
  first.live.stop();

  // A reload before the deadline shows the same.
  const second = await engine(() => undefined, {
    kv,
    now: { ms: (t0 + limits.unreadSeconds - 1) * 1000 },
  });
  assert.equal(second.live.getState().messages.mine1?.status, 'dropped');
  second.live.stop();
  // A reload at the deadline removes it, and a later full sync never brings it back.
  const third = await engine(() => undefined, {
    kv,
    now: { ms: (t0 + limits.unreadSeconds) * 1000 },
  });
  assert.equal(third.live.getState().messages.mine1, undefined);
  await third.live.applySync(
    syncResponse({ updates: [dropped], serverTime: t0 + limits.unreadSeconds }),
    true,
  );
  assert.equal(third.live.getState().messages.mine1, undefined);
  third.live.stop();
});

test('a message stopped silently, as by a block, keeps showing Sent without a notice', () => {
  const mine: LocalMessage = {
    id: 'mine2',
    conversationId: 'c1',
    from: 'me',
    text: 'Invented note stopped by a block.',
    timeMs: t0 * 1000,
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    status: 'sent',
  };
  const next = applyUpdate(
    mine,
    {
      messageId: 'mine2',
      conversationId: 'c1',
      status: 'sent',
      deadline: t0 + limits.unreadSeconds,
      cleared: true,
    },
    t0 + 60,
  );
  assert.equal(next?.status, 'sent');
  assert.equal(next?.deadline, t0 + limits.unreadSeconds);
});

test('expired copies are removed on load before anything renders', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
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
  await kv.set('pins', verifiedPins());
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
    vault: memoryVault(),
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

// ---------------------------------------------------------------------------------------------
// Failure handling: one visible copy, no silent retries, reconciliation before resubmission
// ---------------------------------------------------------------------------------------------

const settle = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

const isPut = (c: { method: string; path: string }) =>
  c.method === 'PUT' && c.path.startsWith('/conversations/c1/messages/');

const acceptedReply = (path: string, acceptedAt = t0) => ({
  status: 200,
  body: {
    messageId: path.split('/').at(-1),
    acceptedAt,
    deadline: acceptedAt + limits.unreadSeconds,
  },
});

function mine(overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: uuidv7(t0 * 1000),
    conversationId: 'c1',
    from: 'me',
    text: 'Invented outbox note',
    timeMs: t0 * 1000,
    status: 'queued',
    attempts: 0,
    ...overrides,
  };
}

/** Starts an engine whose outbox already holds `message`, as after a reload. */
async function reloaded(message: LocalMessage, handler: Handler, nowMs: number) {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('msg:' + message.id, message);
  return engine(handler, { kv, now: { ms: nowMs } });
}

const mineIn = (live: LiveEngine) =>
  Object.values(live.getState().messages).filter((m) => m.from === 'me');

test('the acceptance window covers the full 24 hours plus the tolerated skew (option b)', () => {
  assert.equal(limits.acceptSeconds, limits.retrySeconds + limits.skewSeconds);
  const first = t0 * 1000;
  // Every automatic retry inside the 24 hours is still acceptable under its own ID.
  assert.ok(idStillAcceptable(first, first + limits.retrySeconds * 1000));
  assert.ok(idStillAcceptable(first, first + (limits.retrySeconds + 299) * 1000));
  assert.ok(!idStillAcceptable(first, first + (limits.retrySeconds + 300) * 1000));
});

test('a queued message older than 24 hours is not sent on its own after a reload', async () => {
  const old = mine({
    timeMs: (t0 - limits.retrySeconds - 3600) * 1000,
    id: uuidv7((t0 - limits.retrySeconds - 3600) * 1000),
  });
  const { live, http } = await reloaded(
    old,
    ({ method, path }) => (method === 'PUT' ? acceptedReply(path) : undefined),
    t0 * 1000,
  );
  await live.tick();
  await settle();
  assert.equal(http.calls.filter(isPut).length, 0, 'nothing is submitted without a person');
  const failed = live.getState().messages[old.id]!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failure, 'window');
  const view = toView({ ...live.getState(), now: t0 });
  assert.match(view.conversations[0]!.messages[0]!.note!, /24 hours/);

  // Confirmed: it was never encrypted or submitted, and its ID is too old, so it goes as a new
  // message and the old entry disappears. One visible copy.
  await live.retry(old.id);
  await settle();
  const puts = http.calls.filter(isPut);
  assert.equal(puts.length, 1);
  assert.ok(!puts[0]!.path.endsWith(old.id));
  assert.equal(live.getState().messages[old.id], undefined);
  assert.equal(mineIn(live).length, 1);
  assert.equal(mineIn(live)[0]!.status, 'sent');
  live.stop();
});

test('the 24 hours are measured by the highest service time, even while offline', async () => {
  const message = mine({ ciphertext: { a: 1 }, submitted: true, attempts: 3 });
  const { live, http, clock } = await reloaded(message, () => 'network', t0 * 1000);
  // The device clock stays behind; a sync shows the service a day later.
  await live.applySync(syncResponse({ serverTime: t0 + limits.retrySeconds + 1 }), false);
  assert.equal(live.getState().offline, true, 'every call fails, so the client is offline');
  clock.ms = t0 * 1000 + 1000;
  await live.tick();
  await settle();
  assert.equal(live.getState().messages[message.id]?.status, 'failed');
  assert.equal(live.getState().messages[message.id]?.failure, 'window');
  assert.equal(http.calls.filter(isPut).length, 0);
  live.stop();
});

test('a confirmed retry after 24 hours reuses the ID once and does not restart the 24 hours', async () => {
  const attempt = t0 - limits.retrySeconds - 60;
  const message = mine({
    id: uuidv7(attempt * 1000),
    timeMs: attempt * 1000,
    ciphertext: { a: 1 },
    submitted: true,
    attempts: 12,
    status: 'failed',
    needsConfirmation: true,
    failure: 'window',
  });
  let fail = true;
  const { live, http, port } = await reloaded(
    message,
    ({ method, path }) => {
      if (method !== 'PUT') return undefined;
      if (fail) return 'network';
      return acceptedReply(path);
    },
    t0 * 1000,
  );
  await live.retry(message.id);
  await settle();
  // The full sync found no copy on the service, so the same bytes went once under the same ID.
  assert.ok(http.calls.some((c) => c.path === '/sync'));
  let puts = http.calls.filter(isPut);
  assert.equal(puts.length, 1);
  assert.ok(puts[0]!.path.endsWith(message.id));
  assert.deepEqual(puts[0]!.body, { ciphertext: { a: 1 } });
  // It failed again: straight back to confirmation, no new automatic retries.
  assert.equal(live.getState().messages[message.id]?.status, 'failed');
  assert.equal(live.getState().messages[message.id]?.failure, 'window');
  await live.tick();
  await settle();
  assert.equal(http.calls.filter(isPut).length, 1);

  fail = false;
  await live.retry(message.id);
  await settle();
  puts = http.calls.filter(isPut);
  assert.equal(puts.length, 2);
  assert.ok(puts.every((c) => c.path.endsWith(message.id)));
  const sent = live.getState().messages[message.id]!;
  assert.equal(sent.status, 'sent');
  assert.equal(sent.deadline, t0 + limits.unreadSeconds);
  assert.equal(sent.timeMs, attempt * 1000, 'the attempt time is never moved');
  assert.deepEqual(port.encrypted, [], 'nothing was encrypted again');
  live.stop();
});

test('a lost acknowledgement is reconciled through sync before any resubmission', async () => {
  const { live, http, clock } = await engine(({ method }) =>
    method === 'PUT' ? 'network' : undefined,
  );
  live.setDraft('c1', 'Invented note with a lost reply');
  const id = (await live.send('c1'))!;
  assert.equal(live.getState().messages[id]?.status, 'queued');
  assert.equal(live.getState().messages[id]?.submitted, true);
  // The service had accepted it. The sender's sync reports it.
  await live.applySync(
    syncResponse({
      serverTime: t0 + 1,
      updates: [
        {
          messageId: id,
          conversationId: 'c1',
          status: 'sent',
          deadline: t0 + limits.unreadSeconds,
          cleared: false,
        },
      ],
    }),
    false,
  );
  assert.equal(live.getState().messages[id]?.status, 'sent');
  assert.equal(live.getState().messages[id]?.deadline, t0 + limits.unreadSeconds);
  clock.ms += 120_000;
  await live.tick();
  await settle();
  assert.equal(http.calls.filter(isPut).length, 1, 'no resubmission after reconciliation');
  live.stop();
});

test('a confirmed retry of a message the service already holds sends nothing', async () => {
  const message = mine({
    ciphertext: { a: 1 },
    submitted: true,
    status: 'failed',
    needsConfirmation: true,
    failure: 'window',
  });
  const { live, http } = await reloaded(
    message,
    ({ method, path }) => {
      if (method === 'PUT') return acceptedReply(path);
      if (path === '/sync')
        return {
          status: 200,
          body: syncResponse({
            serverTime: t0,
            updates: [
              {
                messageId: message.id,
                conversationId: 'c1',
                status: 'delivered',
                deadline: t0 + limits.unreadSeconds,
                cleared: false,
              },
            ],
          }),
        };
      return undefined;
    },
    t0 * 1000,
  );
  // The first full sync on start already reconciles it.
  assert.equal(live.getState().messages[message.id]?.status, 'delivered');
  await live.retry(message.id);
  await settle();
  assert.equal(http.calls.filter(isPut).length, 0);
  assert.equal(mineIn(live).length, 1);
  live.stop();
});

test('a lost connection during encryption retries automatically; an SDK refusal waits', async () => {
  const { live, http, port, clock } = await engine(({ method, path }) =>
    method === 'PUT' ? acceptedReply(path) : undefined,
  );
  port.failEncrypt.push(new ApiFailure(0, 'network', 'The local service did not answer.'));
  live.setDraft('c1', 'Invented note during a key fetch');
  const id = (await live.send('c1'))!;
  let message = live.getState().messages[id]!;
  assert.equal(message.status, 'queued');
  assert.equal(message.ciphertext, undefined);
  assert.equal(message.submitted, undefined);
  assert.equal(http.calls.filter(isPut).length, 0);
  clock.ms += 2000;
  await live.tick();
  await settle();
  assert.equal(live.getState().messages[id]?.status, 'sent');
  assert.equal(http.calls.filter(isPut).length, 1);

  port.failEncrypt.push(new Error('An SDK failure'));
  live.setDraft('c1', 'Invented note the SDK refuses');
  const second = (await live.send('c1'))!;
  message = live.getState().messages[second]!;
  assert.equal(message.status, 'failed');
  assert.equal(message.failure, 'encryption');
  clock.ms += 120_000;
  await live.tick();
  await settle();
  assert.equal(http.calls.filter(isPut).length, 1, 'no silent retry after a refusal');
  await live.retry(second);
  await settle();
  assert.equal(live.getState().messages[second]?.status, 'sent');
  assert.equal(mineIn(live).length, 2);
  live.stop();
});

test('if the ciphertext cannot be stored, nothing is submitted', async () => {
  const kv = memoryKv();
  let refuse = true;
  const set = kv.set;
  kv.set = async (key, value) => {
    if (refuse && key.startsWith('msg:') && (value as LocalMessage).ciphertext !== undefined)
      throw new Error('QuotaExceededError');
    return set(key, value);
  };
  const { live, http, port } = await engine(
    ({ method, path }) => (method === 'PUT' ? acceptedReply(path) : undefined),
    { kv },
  );
  live.setDraft('c1', 'Invented note that cannot be stored');
  const id = (await live.send('c1'))!;
  const message = live.getState().messages[id]!;
  assert.equal(message.status, 'failed');
  assert.equal(message.failure, 'storage');
  assert.equal(message.ciphertext, undefined);
  assert.equal(http.calls.filter(isPut).length, 0);
  assert.equal((await kv.get<LocalMessage>('msg:' + id))?.ciphertext, undefined);

  refuse = false;
  await live.retry(id);
  await settle();
  assert.equal(live.getState().messages[id]?.status, 'sent');
  assert.equal(port.encrypted.length, 2, 'encrypted again: the first bytes were never sent');
  assert.equal(http.calls.filter(isPut).length, 1);
  live.stop();
});

test('if the outbox entry cannot be stored, the draft stays and nothing is sent', async () => {
  const kv = memoryKv();
  const set = kv.set;
  kv.set = async (key, value) => {
    if (key.startsWith('msg:')) throw new Error('QuotaExceededError');
    return set(key, value);
  };
  const { live, http } = await engine(() => undefined, { kv });
  live.setDraft('c1', 'Invented note kept in the composer');
  assert.equal(await live.send('c1'), null);
  assert.deepEqual(mineIn(live), []);
  assert.equal(live.getState().drafts.c1, 'Invented note kept in the composer');
  assert.match(live.getState().alert ?? '', /could not save/);
  assert.equal(http.calls.filter(isPut).length, 0);
  live.stop();
});

test('queued work stops when chatting stops and needs a person afterwards', async () => {
  const message = mine({ ciphertext: { a: 1 }, submitted: true, attempts: 1 });
  let ready = false;
  const { live, http, clock } = await reloaded(
    message,
    ({ method, path }) => {
      if (method === 'PUT') return acceptedReply(path);
      if (path === '/sync')
        return {
          status: 200,
          body: syncResponse({ serverTime: t0, contacts: [contact({ canMessage: ready })] }),
        };
      if (path === '/contacts') return { status: 200, body: [contact({ canMessage: ready })] };
      return undefined;
    },
    t0 * 1000,
  );
  // The contact blocked me or a verification lapsed: I am not told which.
  clock.ms += 5000;
  await live.tick();
  await settle();
  assert.equal(live.getState().messages[message.id]?.status, 'failed');
  assert.equal(live.getState().messages[message.id]?.failure, 'unverified');
  // Retry while chatting is still off explains again and sends nothing.
  await live.retry(message.id);
  assert.equal(live.getState().messages[message.id]?.failure, 'unverified');
  assert.equal(http.calls.filter(isPut).length, 0);

  ready = true;
  await live.applySync(syncResponse({ serverTime: t0 + 10, contacts: [contact()] }), false);
  clock.ms += 120_000;
  await live.tick();
  await settle();
  assert.equal(live.getState().messages[message.id]?.status, 'failed', 'resuming sends nothing');
  assert.equal(http.calls.filter(isPut).length, 0);
  await live.retry(message.id);
  await settle();
  // Not on the service, and the bytes may predate a block: a new message, freshly encrypted.
  const puts = http.calls.filter(isPut);
  assert.equal(puts.length, 1);
  assert.ok(!puts[0]!.path.endsWith(message.id));
  assert.equal(mineIn(live).length, 1);
  assert.equal(mineIn(live)[0]!.status, 'sent');
  live.stop();
});

test('blocking removes my own queued work instead of sending it later', async () => {
  const message = mine({ ciphertext: { a: 1 }, submitted: true, attempts: 1 });
  const { live, http, clock } = await reloaded(
    message,
    ({ method, path }) => (method === 'PUT' ? acceptedReply(path) : undefined),
    t0 * 1000,
  );
  await live.applySync(
    syncResponse({ serverTime: t0, contacts: [contact({ state: 'blocked', canMessage: false })] }),
    false,
  );
  assert.equal(live.getState().messages[message.id], undefined);
  await live.applySync(syncResponse({ serverTime: t0 + 1, contacts: [contact()] }), false);
  clock.ms += 120_000;
  await live.tick();
  await settle();
  assert.equal(http.calls.filter(isPut).length, 0);
  assert.deepEqual(mineIn(live), []);
  live.stop();
});

test('after an identity change the old ciphertext is never forwarded', async () => {
  const message = mine({ ciphertext: { stale: true }, submitted: true, attempts: 1 });
  const { live, http, port, clock } = await reloaded(
    message,
    ({ method, path }) => (method === 'PUT' ? acceptedReply(path) : undefined),
    t0 * 1000,
  );
  port.peer = { known: true, verified: false, changed: true };
  await live.refreshPeers();
  assert.equal(live.getState().held.c1, true);
  clock.ms += 5000;
  await live.tick();
  await settle();
  assert.equal(live.getState().messages[message.id]?.failure, 'unverified');
  assert.equal(live.getState().messages[message.id]?.stale, true);
  assert.equal(http.calls.filter(isPut).length, 0);

  // A fresh verification clears the hold. The retry reconciles, then encrypts again.
  port.peer = { known: true, verified: true, changed: false };
  const held = { ...live.getState().held };
  delete held.c1;
  (live as unknown as { set(p: object): void }).set({ held });
  await live.retry(message.id);
  await settle();
  const puts = http.calls.filter(isPut);
  assert.equal(puts.length, 1);
  assert.ok(!puts[0]!.path.endsWith(message.id));
  assert.notDeepEqual(puts[0]!.body, { ciphertext: { stale: true } });
  assert.deepEqual(port.encrypted, ['Invented outbox note']);
  assert.equal(mineIn(live).length, 1);
  live.stop();
});

test('a confirmed retry that cannot reach the service sends nothing', async () => {
  const message = mine({
    ciphertext: { a: 1 },
    submitted: true,
    status: 'failed',
    needsConfirmation: true,
    failure: 'window',
  });
  let down = false;
  const { live, http } = await reloaded(
    message,
    ({ path }) => (down && path === '/sync' ? 'network' : undefined),
    t0 * 1000,
  );
  down = true;
  await live.retry(message.id);
  assert.equal(live.getState().messages[message.id]?.failure, 'offline');
  assert.equal(http.calls.filter(isPut).length, 0);
  live.stop();
});

test('status updates for another conversation, a received message or an older state are ignored', async () => {
  const sent = mine({ status: 'read', acceptedAt: t0, deadline: t0 + 8 * day });
  const { live } = await reloaded(sent, () => undefined, t0 * 1000);
  const update = (overrides: object) =>
    live.applySync(
      syncResponse({
        serverTime: t0,
        updates: [
          {
            messageId: sent.id,
            conversationId: 'c1',
            status: 'delivered',
            deadline: t0 + 8 * day,
            cleared: false,
            ...overrides,
          },
        ],
      }),
      false,
    );
  await update({});
  assert.equal(
    live.getState().messages[sent.id]?.status,
    'read',
    'a delayed receipt never regresses',
  );
  await update({ conversationId: 'c2', status: 'read', deadline: t0 + 60 });
  assert.equal(live.getState().messages[sent.id]?.deadline, t0 + 8 * day);
  await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await live.applySync(
    syncResponse({
      serverTime: t0,
      updates: [
        {
          messageId: 'm1',
          conversationId: 'c1',
          status: 'read',
          deadline: t0 + day,
          cleared: false,
        },
      ],
    }),
    false,
  );
  assert.equal(live.getState().messages.m1?.status, undefined, 'no status on a received copy');
  live.stop();
});

test('both transcripts order by the original attempt time, not by arrival', () => {
  const at = (s: number) => uuidv7(s * 1000);
  const late = at(t0 + 1);
  const early = at(t0);
  const view = toView({
    contacts: [contact()],
    messages: {
      // Sent first, accepted last after retries.
      [early]: incoming({ id: early, timeMs: (t0 + 600) * 1000, acceptedAt: t0 + 600 }),
      [late]: incoming({ id: late, timeMs: (t0 + 2) * 1000, acceptedAt: t0 + 2 }),
    },
    drafts: {},
    favorites: {},
    held: {},
    offline: false,
    readIndicators: true,
    now: t0 + 700,
  });
  assert.deepEqual(
    view.conversations[0]!.messages.map((m) => m.id),
    [early, late],
  );
});

test('a device clock behind the service still gets an acceptable attempt time', async () => {
  const { live, http } = await engine(({ method, path }) =>
    method === 'PUT' ? acceptedReply(path, t0 + 3600) : undefined,
  );
  await live.applySync(syncResponse({ serverTime: t0 + 3600 }), false);
  live.setDraft('c1', 'Invented note from a slow clock');
  const id = (await live.send('c1'))!;
  assert.equal(uuidv7Time(id), (t0 + 3600) * 1000);
  assert.equal(http.calls.filter(isPut).length, 1);
  live.stop();
});

test('text typed while a send is being stored is kept', async () => {
  const kv = memoryKv();
  const set = kv.set;
  let typed: (() => void) | null = null;
  kv.set = async (key, value) => {
    // The person types the next message while the first one is being stored.
    if (key.startsWith('msg:') && typed) {
      const type = typed;
      typed = null;
      type();
    }
    return set(key, value);
  };
  const { live } = await engine(() => undefined, { kv });
  live.setDraft('c1', 'Invented first note');
  typed = () => live.setDraft('c1', 'Invented second note');
  await live.send('c1');
  assert.equal(live.getState().drafts.c1, 'Invented second note');
  live.stop();
});

test('a block stops queued work at once, so an unblock before the next attempt sends nothing', async () => {
  const message = mine({ ciphertext: { a: 1 }, submitted: true, attempts: 4 });
  const { live, http, clock } = await reloaded(
    { ...message, nextAttemptMs: t0 * 1000 + 60_000 },
    ({ method, path }) => (method === 'PUT' ? acceptedReply(path) : undefined),
    t0 * 1000,
  );
  await live.applySync(
    syncResponse({ serverTime: t0, contacts: [contact({ canMessage: false })] }),
    false,
  );
  assert.equal(live.getState().messages[message.id]?.status, 'failed');
  await live.applySync(syncResponse({ serverTime: t0 + 1, contacts: [contact()] }), false);
  clock.ms += 120_000;
  await live.tick();
  await settle();
  assert.equal(live.getState().messages[message.id]?.status, 'failed');
  assert.equal(http.calls.filter(isPut).length, 0);
  live.stop();
});

// -- Rollback check ----------------------------------------------------------------------------

const stateOf = (call: { headers?: Record<string, string> }) => call.headers?.[stateHeader];
test('every call reports both counters once the crypto counter is known', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('generation', 7);
  const { live, http } = await engine(
    ({ method, path }) => {
      if (method === 'GET' && path === '/me') return { status: 200, body: {} };
      if (path === '/messages/m1/delivered') return { status: 204 };
      return undefined;
    },
    {
      kv,
      prepare: (port) => {
        port.checkState = true;
        port.generation = 4;
      },
    },
  );
  // The check runs before anything else, with the counters read from both stores.
  const first = http.calls[0]!;
  assert.equal(first.path, '/me');
  const [run, crypto, app] = stateOf(first)!.split(':');
  assert.match(run!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([crypto, app], ['4', '7']);
  assert.deepEqual(await kv.get('runs'), [run]);
  assert.ok(http.calls.every((call) => stateOf(call)?.startsWith(run + ':')));

  // A decryption advances the crypto counter and the stored text advances the app counter
  // before the receipt reports them. Pinning the first contacts list already advanced it once.
  const before = (await kv.get<number>('generation'))!;
  assert.ok(before >= 7);
  await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await settle();
  const receipt = http.calls.find((c) => c.path === '/messages/m1/delivered')!;
  assert.equal(stateOf(receipt), `${run}:5:${before + 1}`);
  assert.equal(await kv.get('generation'), before + 1);

  live.stop();

  // A reload reads the committed counters again under a new run.
  const later = await engine(
    ({ method, path }) =>
      method === 'GET' && path === '/me' ? { status: 200, body: {} } : undefined,
    {
      kv,
      prepare: (port) => {
        port.checkState = true;
        port.generation = 5;
      },
    },
  );
  // It names the earlier page load until the service accepts a call, then stops.
  const [nextRun, ...counters] = stateOf(later.http.calls[0]!)!.split(':');
  assert.notEqual(nextRun, run);
  assert.deepEqual(counters, ['5', String(before + 1), run]);
  assert.deepEqual(await kv.get('runs'), [run, nextRun]);
  assert.ok(later.http.calls.length > 1);
  assert.ok(later.http.calls.slice(1).every((call) => stateOf(call)!.split(':').length === 3));
  later.live.stop();
});

test('a copy the service finds rolled back is signed out before crypto opens', async () => {
  const { live, http, wipe, port, reloads } = await engine(
    ({ method, path }) =>
      method === 'GET' && path === '/me'
        ? {
            status: 401,
            body: { error: { code: 'state_rolled_back', message: 'Older than reported.' } },
          }
        : undefined,
    { prepare: (port) => void (port.checkState = true) },
  );
  assert.equal(port.session, null, 'the store never opened');
  assert.equal(wipe.get()?.notice, notices.rolledBack);
  assert.equal(live.getState().phase, 'signed-out');
  assert.equal(reloads(), 1);
  assert.equal(http.calls.filter((c) => c.path.startsWith('/sync')).length, 0);
});

test('a rollback found by the adapter retires the installation and sends nothing', async () => {
  for (const where of ['encrypt', 'decrypt'] as const) {
    const refusal = new CryptoRefused('rolled_back', 'The store is older than its records.');
    const { live, http, wipe } = await engine(
      ({ method, path }) => (method === 'POST' && path === '/logout' ? { status: 204 } : undefined),
      {
        prepare: (port) => {
          if (where === 'encrypt') port.failEncrypt.push(refusal);
          else port.decryptErrors.push(refusal);
        },
      },
    );
    if (where === 'encrypt') {
      live.setDraft('c1', 'Invented note');
      await live.send('c1');
    } else {
      await live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
    }
    await settle();
    assert.equal(http.calls.filter((c) => c.path === '/logout').length, 1, where);
    assert.equal(wipe.get()?.notice, notices.rolledBack, where);
    assert.equal(
      http.calls.filter((c) => c.method === 'PUT' || c.path.endsWith('/delivered')).length,
      0,
      where,
    );
  }
});

/**
 * The service's rule from `checkState`: the highest counters per installation and the runs seen.
 * A run it has not seen that reports a lower counter is a restored copy.
 */
function stateRule() {
  const runs = new Set<string>();
  let high = { crypto: 0, app: 0 };
  const flagged: string[] = [];
  return {
    flagged,
    /** True when the service would retire the installation for this call. */
    check(call: { headers?: Record<string, string> }) {
      const state = stateOf(call);
      if (!state) return false;
      const [run, c, a, earlier] = state.split(':');
      const crypto = Number(c);
      const app = Number(a);
      const lower = crypto < high.crypto || app < high.app;
      if (!runs.has(run!) && lower) {
        flagged.push(state);
        return true;
      }
      for (const seen of [...(earlier?.split(',') ?? []), run!]) runs.add(seen);
      high = { crypto: Math.max(high.crypto, crypto), app: Math.max(high.app, app) };
      return false;
    },
  };
}

test('a crash, a failed commit, a lost reply, a retry and an offline reload never look like a restore', async () => {
  const rule = stateRule();
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('generation', 3);
  let crypto = 2;
  const online =
    (extra: Handler = () => undefined): Handler =>
    (call) => {
      if (rule.check(call)) {
        return { status: 401, body: { error: { code: 'state_rolled_back', message: 'x' } } };
      }
      const reply = extra(call);
      if (reply !== undefined) return reply;
      if (call.method === 'GET' && call.path === '/me') return { status: 200, body: {} };
      return undefined;
    };
  const prepare = (port: ReturnType<typeof fakeCrypto>) => {
    port.checkState = true;
    port.generation = crypto;
  };

  // A receipt whose reply is lost after the service applied it, then retried by the same run.
  let lost = true;
  const first = await engine(
    online(({ path }) => {
      if (path !== '/messages/m1/delivered') return undefined;
      if (lost) {
        lost = false;
        return 'network';
      }
      return { status: 204 };
    }),
    { kv, prepare },
  );
  await first.live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await settle();
  // The app counter's write fails once: the decryption still advances the crypto counter, but the
  // reported app counter stays at the committed value.
  const set = kv.set.bind(kv);
  let failOnce = true;
  kv.set = async (key, value) => {
    if (key === 'generation' && failOnce) {
      failOnce = false;
      throw new Error('Local storage failed.');
    }
    return set(key, value);
  };
  await first.live.applySync(
    syncResponse({ messages: [envelope({ messageId: 'm2' })], serverTime: t0 }),
    false,
  );
  await settle();
  kv.set = set;
  crypto = first.port.generation;
  const reported = first.http.calls.map(stateOf).filter(Boolean);
  assert.ok(reported.length > 2);
  // A crash after a local change and before any report: the stored counter is ahead.
  await kv.set('generation', ((await kv.get<number>('generation')) ?? 0) + 1);
  first.live.stop();

  // A reload while offline reports nothing the service sees.
  const offline = await engine(() => 'network', { kv, prepare });
  offline.live.stop();

  // Back online under a new run: the committed counters are reported and accepted.
  const back = await engine(online(), { kv, prepare });
  const [, c, a] = stateOf(back.http.calls[0]!)!.split(':');
  assert.equal(Number(c), crypto);
  assert.equal(Number(a), await kv.get('generation'));
  assert.equal(back.live.getState().account?.username, account.username);
  back.live.stop();
  assert.deepEqual(rule.flagged, []);
});

test('a tab that takes over reports what the closed tab committed, not what it loaded', async () => {
  const rule = stateRule();
  const handler: Handler = (call) => {
    if (rule.check(call)) {
      return { status: 401, body: { error: { code: 'state_rolled_back', message: 'x' } } };
    }
    if (call.method === 'GET' && call.path === '/me') return { status: 200, body: {} };
    if (call.path.endsWith('/delivered')) return { status: 204 };
    return undefined;
  };
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('generation', 5);

  // The first tab reports, stores a message and reports the higher counters.
  const first = await engine(handler, {
    kv,
    prepare: (port) => {
      port.checkState = true;
      port.generation = 2;
    },
  });
  await first.live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await settle();
  const last = stateOf(first.http.calls.at(-1)!)!.split(':');
  const committed = Number(last[2]);
  assert.ok(committed > 5);

  // The second tab loaded its records while the first still held them. Just before its
  // crypto store opens, the first tab commits one more change and closes.
  const second = await engine(handler, {
    kv,
    prepare: (port) => {
      port.checkState = true;
      port.generation = 3;
      const open = port.open.bind(port);
      port.open = async (options) => {
        await kv.set('generation', committed + 1);
        // The first tab reports that change before it closes.
        rule.check({ headers: { [stateHeader]: `${last[0]}:${last[1]}:${committed + 1}` } });
        return open(options);
      };
    },
  });
  first.live.stop();
  const [run, , app] = stateOf(second.http.calls[0]!)!.split(':');
  assert.notEqual(run, last[0]);
  assert.equal(Number(app), committed + 1);
  assert.equal(second.live.getState().account?.username, account.username);
  second.live.stop();
  assert.deepEqual(rule.flagged, []);
});

test('a first report held up until a later page load advanced does not look like a restore', async () => {
  const rule = stateRule();
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('generation', 5);
  const prepare = (port: ReturnType<typeof fakeCrypto>) => {
    port.checkState = true;
    port.generation = 2;
  };
  // The first tab closes before its first call reaches the service.
  const closing = await engine(() => 'network', { kv, prepare });
  const held = closing.http.calls.find((call) => stateOf(call))!;
  closing.live.stop();

  const next = await engine(
    (call) => {
      if (rule.check(call)) {
        return { status: 401, body: { error: { code: 'state_rolled_back', message: 'x' } } };
      }
      if (call.method === 'GET' && call.path === '/me') return { status: 200, body: {} };
      return call.path.endsWith('/delivered') ? { status: 204 } : undefined;
    },
    { kv, prepare },
  );
  await next.live.applySync(syncResponse({ messages: [envelope()], serverTime: t0 }), false);
  await settle();
  const reported = next.http.calls.map(stateOf).filter(Boolean).at(-1)!.split(':').map(Number);
  assert.ok(reported[2]! > 5);
  assert.equal(rule.check(held), false);
  assert.deepEqual(rule.flagged, []);
  next.live.stop();
});
