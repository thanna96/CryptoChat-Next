// What the live client enforces by itself when the service, the connection or the device clock
// cannot be relied on: deadlines, hidden text, bounded waits and events that must not get lost.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, type Envelope } from '../packages/contracts/src/live.ts';
import { ApiFailure, createApi } from '../apps/client/src/live/api.ts';
import { CryptoRefused } from '../apps/client/src/live/crypto-port.ts';
import {
  answerWaitMs,
  closeWaitMs,
  LiveEngine,
  type Account,
} from '../apps/client/src/live/engine.ts';
import {
  clockBehindText,
  day,
  deadlineOf,
  toView,
  type LocalMessage,
} from '../apps/client/src/live/model.ts';
import { uuidv7 } from '../apps/client/src/live/uuid.ts';
import {
  onlySigningKey,
  vouchedKeys,
  vouchesFor,
} from '../apps/client/src/platform/crypto/helpers.ts';
import {
  contact,
  fakeCrypto,
  fakeFetch,
  memoryKv,
  memoryVault,
  memoryWipe,
  syncResponse,
  verifiedPins,
  type FakeCrypto,
  type Handler,
} from './live-client-fakes.ts';

const t0 = 1_800_000_000;
const week = limits.unreadSeconds;
const account: Account = {
  session: 'session-1',
  accountId: 'a1',
  username: 'test_alex',
  installation: { installationId: 'i1', kind: 'browser', generation: 1, enrolledAt: t0 },
  cryptoUserId: '@alex:local',
  cryptoDeviceId: 'DEVICE',
  storeName: 'cryptochat-i1',
};
const id = uuidv7(t0 * 1000);
const envelope = (overrides: Partial<Envelope> = {}): Envelope => ({
  messageId: id,
  conversationId: 'c1',
  ciphertext: { body: 'olleh' },
  acceptedAt: t0,
  deadline: t0 + week,
  ...overrides,
});
const turn = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function engine(
  handler: Handler,
  options: { port?: FakeCrypto; kv?: ReturnType<typeof memoryKv>; now?: number } = {},
) {
  const kv = options.kv ?? memoryKv();
  if (!options.kv) {
    await kv.set('account', account);
    await kv.set('pins', verifiedPins());
  }
  const clock = { s: options.now ?? t0 };
  const port = options.port ?? fakeCrypto();
  const http = fakeFetch(handler);
  let reloads = 0;
  const live = new LiveEngine({
    api: (session, state) => createApi({ base: '/api', session, state, fetch: http.fetch }),
    kv,
    vault: memoryVault(),
    port,
    wipe: memoryWipe(),
    reload: () => void (reloads += 1),
    nowMs: () => clock.s * 1000,
    // Only the bounded wait of a lock or wipe runs out here, and it runs out at once.
    setTimer: (callback, ms) => (ms === closeWaitMs ? setTimeout(callback, 5) : 0),
    clearTimer: () => {},
  });
  await live.start();
  await turn();
  return { live, kv, port, http, clock, reloads: () => reloads };
}

const read = async (live: LiveEngine) => {
  live.setVisible(true);
  live.setViewing('c1');
  live.setPresented('c1', [id]);
  await turn();
};
const texts = (live: LiveEngine) =>
  toView({ ...live.getState(), now: live.now() }).conversations.flatMap((c) =>
    c.messages.map((m) => m.text),
  );

test('no copy outlives its limit, whatever deadline the service gives', async () => {
  const far = t0 + 3650 * day;
  const { live, clock } = await engine(() => undefined);
  const sync = (overrides = {}) =>
    live.applySync(syncResponse({ serverTime: clock.s, ...overrides }), false);
  await sync({ messages: [envelope({ deadline: far })] });
  assert.equal(deadlineOf(live.getState().messages[id]!), t0 + week, 'unread: seven days');
  await read(live);
  await sync({ updates: [{ messageId: id, conversationId: 'c1', deadline: far, cleared: false }] });
  assert.ok(deadlineOf(live.getState().messages[id]!)! <= t0 + 2 * week, 'read: 14 days in all');
  clock.s = t0 + 2 * week;
  await live.expire();
  assert.deepEqual(live.getState().messages, {});
  live.stop();

  // An acceptance time far after the attempt time in the ID lengthens nothing.
  const late = { ...envelope(), acceptedAt: far, deadline: far, from: 'contact', id } as unknown;
  assert.equal(
    deadlineOf(late as LocalMessage),
    t0 + limits.acceptSeconds + 2 * week,
    'bounded by the attempt time',
  );
});

test('a submitted message without an answer is removed after 14 days', async () => {
  const mine: LocalMessage = {
    id,
    conversationId: 'c1',
    from: 'me',
    text: 'Invented',
    timeMs: t0 * 1000,
    status: 'failed',
    submitted: true,
  };
  assert.equal(deadlineOf(mine), t0 + limits.acceptSeconds + 2 * week);
  assert.equal(deadlineOf({ ...mine, submitted: undefined }), undefined, 'never left this browser');
});

test('a device clock that is hours fast still reports the read, in service time', async () => {
  const reads: number[] = [];
  const { live, clock } = await engine(({ path, body }) => {
    if (!path.endsWith('/read')) return undefined;
    const { readAt } = body as { readAt: number };
    reads.push(readAt);
    if (readAt > t0 + limits.skewSeconds)
      return { status: 400, body: { error: { code: 'invalid_request', message: 'x' } } };
    return { status: 200, body: { result: 'recorded', deadline: readAt + limits.readSeconds } };
  });
  clock.s = t0 + 6 * 3600;
  await live.applySync(syncResponse({ serverTime: t0, messages: [envelope()] }), false);
  await read(live);
  assert.deepEqual(reads, [t0]);
  const message = live.getState().messages[id]!;
  assert.equal(message.readPending, false);
  assert.equal(message.deadline, t0 + limits.readSeconds);
  live.stop();
});

test('a read refused before the service said what time it is stays pending', async () => {
  let refuse = true;
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('msg:' + id, {
    id,
    conversationId: 'c1',
    from: 'contact',
    text: 'hello',
    timeMs: t0 * 1000,
    acceptedAt: t0,
    deadline: t0 + week,
    receipted: true,
  } satisfies LocalMessage);
  await kv.set('contacts', [contact()]);
  const { live, clock } = await engine(
    ({ path }) => {
      if (!path.endsWith('/read')) return path.startsWith('/sync') ? 'network' : undefined;
      return refuse
        ? { status: 400, body: { error: { code: 'invalid_request', message: 'x' } } }
        : { status: 200, body: { result: 'recorded', deadline: t0 + limits.readSeconds } };
    },
    { kv, now: t0 + 3600 },
  );
  await read(live);
  assert.equal(live.getState().messages[id]?.readPending, true);
  refuse = false;
  await live.applySync(syncResponse({ serverTime: t0 + 3600 }), false);
  clock.s += 60;
  await live.tick();
  await turn();
  assert.equal(live.getState().messages[id]?.readPending, false);
  live.stop();
});

test('a read refused as too early is reported again once a later answer corrects the time', async () => {
  const reads: number[] = [];
  const service = { s: t0 + 600 };
  const { live, clock } = await engine(({ path, body }) => {
    if (!path.endsWith('/read')) return undefined;
    const { readAt } = body as { readAt: number };
    reads.push(readAt);
    if (readAt > service.s + limits.skewSeconds)
      return { status: 400, body: { error: { code: 'invalid_request', message: 'x' } } };
    return { status: 200, body: { result: 'recorded', deadline: readAt + limits.readSeconds } };
  });
  // The device clock is ten minutes slow, and is set right after the last answer.
  clock.s = t0;
  await live.applySync(syncResponse({ serverTime: service.s, messages: [envelope()] }), false);
  clock.s = service.s;
  await read(live);
  assert.deepEqual(reads, [service.s + 600], 'ten minutes ahead of the service');
  assert.equal(live.getState().messages[id]?.readPending, true, 'not given up');
  service.s = clock.s += 60;
  await live.applySync(syncResponse({ serverTime: service.s }), false);
  await live.tick();
  await turn();
  assert.equal(reads.at(-1), service.s);
  const message = live.getState().messages[id]!;
  assert.equal(message.readPending, false);
  assert.equal(message.deadline, service.s + limits.readSeconds);
  live.stop();
});

test('an answer a second behind an earlier one still corrects a fast device clock', async () => {
  const reads: number[] = [];
  const { live, clock } = await engine(({ path, body }) => {
    if (!path.endsWith('/read')) return undefined;
    reads.push((body as { readAt: number }).readAt);
    return { status: 200, body: { result: 'recorded', deadline: t0 + limits.readSeconds } };
  });
  clock.s = t0 + 600;
  await live.applySync(syncResponse({ serverTime: t0, messages: [envelope()] }), false);
  await live.applySync(syncResponse({ serverTime: t0 - 1 }), false);
  await read(live);
  assert.deepEqual(reads, [t0 - 1]);
  live.stop();
});

test('a clock set back hides text until the service answers, then deadlines apply', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  await kv.set('contacts', [contact()]);
  await kv.set('clock', t0);
  await kv.set('msg:' + id, {
    id,
    conversationId: 'c1',
    from: 'contact',
    text: 'hello',
    timeMs: t0 * 1000,
    acceptedAt: t0,
    deadline: t0 + week,
  } satisfies LocalMessage);
  // Twenty days later in fact, offline, with the device clock set back by thirty.
  const { live, http } = await engine(
    ({ path }) => (path.startsWith('/sync') ? 'network' : undefined),
    { kv, now: t0 - 10 * day },
  );
  assert.equal(live.getState().clockBehind, true);
  assert.deepEqual(texts(live), [clockBehindText]);
  await read(live);
  assert.ok(!http.calls.some((c) => c.path.endsWith('/read')), 'hidden text is not read');
  await live.applySync(syncResponse({ serverTime: t0 + 20 * day }), false);
  assert.equal(live.getState().clockBehind, false);
  assert.deepEqual(live.getState().messages, {});
  live.stop();
});

test('a clock set back while the page is open hides text too', async () => {
  const { live, clock } = await engine(() => undefined);
  await live.applySync(syncResponse({ serverTime: t0, messages: [envelope()] }), false);
  assert.deepEqual(texts(live), ['hello']);
  clock.s = t0 - 3 * day;
  await live.tick();
  assert.deepEqual(texts(live), [clockBehindText]);
  await live.applySync(syncResponse({ serverTime: t0 + 60 }), false);
  assert.deepEqual(texts(live), ['hello']);
  // The device clock is still three days behind, and time still passes at the service's pace.
  clock.s += week;
  assert.equal(live.now(), t0 + 60 + week);
  live.stop();
});

for (const what of ['lock', 'wipe'] as const) {
  test(`a stalled request does not hold a ${what} open`, async () => {
    const port = fakeCrypto();
    const open = port.open.bind(port);
    port.open = async (options) => ({
      ...(await open(options)),
      close: () => new Promise<void>(() => {}),
    });
    const { live, reloads } = await engine(() => undefined, { port });
    await live.applySync(syncResponse({ serverTime: t0, messages: [envelope()] }), false);
    const done = what === 'lock' ? live.lock() : live.wipe('Invented notice');
    if (what === 'wipe') assert.deepEqual(live.getState().messages, {}, 'cleared before waiting');
    await done;
    assert.equal(reloads(), 1);
  });
}

test('encrypted chat starts once the service answers, without a reload', async () => {
  const port = fakeCrypto();
  port.checkState = true;
  let up = false;
  const { live } = await engine(
    ({ path }) => {
      if (!up) return 'network';
      if (path === '/me') return { status: 200, body: {} };
      if (path === '/sync') return { status: 200, body: syncResponse({ serverTime: t0 }) };
      return undefined;
    },
    { port },
  );
  assert.equal(live.getState().crypto, 'opening', 'not reported as a browser without encryption');
  up = true;
  live.reconnect();
  await turn();
  assert.equal(live.getState().crypto, 'ready');
  live.stop();
});

test('crypto events lost to a dropped connection are asked for again', async () => {
  const port = fakeCrypto();
  const open = port.open.bind(port);
  const applied: unknown[] = [];
  let failures = 1;
  const { ApiFailure } = await import('../apps/client/src/live/api.ts');
  port.open = async (options) => ({
    ...(await open(options)),
    receiveSync: async (crypto) => {
      if (failures-- > 0) throw new ApiFailure(0, 'network', 'x');
      applied.push(...crypto.toDevice);
    },
  });
  const event = { type: 'm.key.verification.mac' };
  const { live, http } = await engine(
    ({ path }) =>
      path === '/sync'
        ? {
            status: 200,
            body: syncResponse({
              serverTime: t0,
              crypto: { ...syncResponse().crypto, toDevice: [event] },
            }),
          }
        : undefined,
    { port },
  );
  live.reconnect();
  await turn();
  assert.deepEqual(applied, [event]);
  const syncs = http.calls.filter((c) => c.path.startsWith('/sync')).map((c) => c.path);
  assert.deepEqual(syncs.slice(0, 2), ['/sync', '/sync'], 'the cursor waited');
  live.stop();
});

test('a message from a contact to verify again waits, then is read once', async () => {
  const { live, port, http } = await engine(() => undefined);
  port.decryptErrors.push(new CryptoRefused('not_verified', 'Verify this contact.'));
  await live.applySync(syncResponse({ serverTime: t0, messages: [envelope()] }), false);
  assert.deepEqual(texts(live), [], 'not shown as unreadable');
  assert.ok(live.getState().messages[id]?.awaitingKey, 'the ciphertext is kept');
  assert.ok(!http.calls.some((call) => call.path.endsWith('/delivered')));

  // Two syncs at once must not decrypt twice: a message key works once.
  let decrypts = 0;
  const decrypt = port.session!.decrypt;
  port.session!.decrypt = async (item) => {
    decrypts += 1;
    if (decrypts > 1) throw new CryptoRefused('undecryptable', 'The key is gone.');
    await turn();
    return decrypt(item);
  };
  const sync = () => live.applySync(syncResponse({ serverTime: t0 }), false);
  await Promise.all([sync(), sync()]);
  await turn();
  assert.equal(decrypts, 1);
  assert.deepEqual(texts(live), ['hello']);
  assert.ok(http.calls.some((call) => call.path.endsWith('/delivered')));
  live.stop();
});

test('a store found older while events are read signs this browser out at once', async () => {
  const { live, port, http, kv } = await engine(() => undefined);
  port.session!.receiveSync = async () => {
    throw new CryptoRefused('rolled_back', 'The store is older than its records.');
  };
  await live.applySync(syncResponse({ serverTime: t0, messages: [envelope()] }), false);
  await turn();
  assert.ok(http.calls.some((call) => call.path === '/logout'));
  assert.equal(await kv.get('account'), undefined);
  assert.deepEqual(live.getState().messages, {});
});

test('a call without an answer ends by itself', async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const api = createApi({
    base: '/api',
    fetch: async (_url, init) => {
      signals.push(init.signal);
      return new Response('{}', { status: 200 });
    },
  });
  await api.me();
  const abort = new AbortController();
  await api.sync('5', 25, abort.signal);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal && !signal.aborted));
  abort.abort();
  assert.equal(signals[1]?.aborted, true, 'the caller can still end a long poll');
});

test('an identity key counts only when it is the one key under its own name', () => {
  const key = (keys: Record<string, unknown>) => JSON.stringify({ usage: ['master'], keys });
  assert.equal(onlySigningKey(key({ 'ed25519:AAA': 'AAA' })), 'AAA');
  for (const bad of [
    key({ 'ed25519:AAA': 'AAA', 'ed25519:BBB': 'BBB' }),
    key({ 'ed25519:AAA': 'BBB' }),
    key({ 'curve25519:AAA': 'AAA' }),
    key({}),
    '{}',
    'null',
    'not json',
  ])
    assert.equal(onlySigningKey(bad), undefined, bad);
});

test('a comparison counts only for the identity key the contact vouched for in it', () => {
  const mac = (keys: string[], flow: unknown = 'flow') => ({
    type: 'm.key.verification.mac',
    content: { transaction_id: flow, mac: Object.fromEntries(keys.map((name) => [name, 'x'])) },
  });
  const genuine = ['ed25519:DEVICE', 'ed25519:NEW'];
  assert.deepEqual(vouchedKeys(mac(genuine)), { flowId: 'flow', names: genuine });
  assert.deepEqual(
    vouchedKeys({ type: 'm.key.verification.mac', content: { transaction_id: 'flow' } }),
    { flowId: 'flow', names: [] },
    'a closing event without a list still counts as one that vouched for nothing',
  );
  for (const other of [null, 'text', {}, mac(genuine, 1), { ...mac(genuine), type: 'm.dummy' }])
    assert.equal(vouchedKeys(other), undefined);

  assert.equal(vouchesFor([genuine], 'DEVICE', 'NEW'), true);
  assert.equal(vouchesFor([genuine], 'DEVICE', 'OLD'), false, 'a replaced key');
  assert.equal(vouchesFor([], 'DEVICE', 'NEW'), false, 'no closing event');
  assert.equal(vouchesFor([genuine], undefined, 'NEW'), false, 'no installation');
  const forged = ['ed25519:DEVICE', 'ed25519:OLD'];
  for (const seen of [
    [forged, genuine],
    [genuine, forged],
  ])
    assert.equal(vouchesFor(seen, 'DEVICE', 'OLD'), false, 'a forged event beside the genuine one');
  assert.equal(
    vouchesFor([['ed25519:OLD', 'ed25519:NEW']], 'OLD', 'OLD'),
    false,
    'an installation ID that equals the replaced key',
  );
});

test('stored messages stay hidden until the service answers, for a few seconds at most', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  const start = async (open: (port: FakeCrypto) => void) => {
    const port = fakeCrypto();
    open(port);
    const timers: [() => void, number][] = [];
    const live = new LiveEngine({
      api: (session, state) =>
        createApi({ base: '/api', session, state, fetch: fakeFetch(() => undefined).fetch }),
      kv,
      vault: memoryVault(),
      port,
      wipe: memoryWipe(),
      reload: () => {},
      nowMs: () => t0 * 1000,
      setTimer: (callback, ms) => timers.push([callback, ms]),
      clearTimer: () => {},
    });
    await live.start();
    await turn();
    return { live, expire: () => timers.find(([, ms]) => ms === answerWaitMs)![0]() };
  };
  // The adapter opens only once the service accepted this copy.
  const accepted = await start(() => {});
  assert.equal(accepted.live.getState().waiting, false);
  accepted.live.stop();

  const offline = await start((port) => {
    port.open = async () => {
      throw new ApiFailure(0, 'network', 'No answer.');
    };
  });
  assert.equal(offline.live.getState().waiting, false, 'offline shows what is stored');
  offline.live.stop();

  const silent = await start((port) => {
    port.open = () => new Promise(() => {});
  });
  assert.equal(silent.live.getState().phase, 'ready');
  assert.equal(silent.live.getState().waiting, true);
  silent.expire();
  assert.equal(silent.live.getState().waiting, false);
  silent.live.stop();
});
