// A message counts as read only when it is presented: on screen in the open thread of a visible,
// focused tab with no dialog over it. Opening a conversation alone never counts. Synthetic text
// only. The fake crypto port is not encryption.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, type Envelope } from '../packages/contracts/src/live.ts';
import { createApi } from '../apps/client/src/live/api.ts';
import { LiveEngine, type Account } from '../apps/client/src/live/engine.ts';
import { shownEnough } from '../apps/client/src/platform/presence.ts';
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

const t0 = 1_800_000_000;

const account: Account = {
  session: 'session-1',
  accountId: 'a1',
  username: 'test_alex',
  installation: { installationId: 'i1', kind: 'browser', generation: 1, enrolledAt: t0 },
  cryptoUserId: '@alex:local',
  cryptoDeviceId: 'DEVICE',
  storeName: 'cryptochat-i1',
};

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** An engine whose reads succeed unless `online` is false. */
async function engine(extra: Handler = () => undefined) {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  const clock = { ms: t0 * 1000 };
  const net = { online: true };
  const http = fakeFetch((call) => {
    const reply = extra(call);
    if (reply !== undefined) return reply;
    if (call.path.endsWith('/delivered')) return { status: 204 };
    if (call.path.endsWith('/read')) {
      if (!net.online) return 'network';
      const readAt = (call.body as { readAt: number }).readAt;
      return { status: 200, body: { outcome: 'recorded', deadline: readAt + limits.readSeconds } };
    }
    if (call.path === '/sync')
      return { status: 200, body: syncResponse({ contacts: [contact()], serverTime: t0 }) };
    return undefined;
  });
  const live = new LiveEngine({
    api: (session) => createApi({ base: '/api', session, fetch: http.fetch }),
    kv,
    vault: memoryVault(),
    port: fakeCrypto(),
    wipe: memoryWipe(),
    reload: () => {},
    nowMs: () => clock.ms,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  await live.start();
  await settle();
  return { live, http, clock, net };
}

function envelope(id: string, overrides: Partial<Envelope> = {}): Envelope {
  return {
    messageId: id,
    conversationId: 'c1',
    ciphertext: { body: [...`Invented note ${id}`].reverse().join('') },
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    ...overrides,
  };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${String(i).padStart(2, '0')}`);
const reads = (http: { calls: { path: string; body: unknown }[] }) =>
  http.calls
    .filter((c) => c.path.endsWith('/read'))
    .map((c) => [c.path.split('/')[2], (c.body as { readAt: number }).readAt] as const);

test('the rule: at least half a bubble, or half the visible thread for a tall one', () => {
  // A short bubble in a 600 pixel thread.
  assert.equal(shownEnough(0, 40, 600), false, 'below the fold');
  assert.equal(shownEnough(19, 40, 600), false, 'less than half');
  assert.equal(shownEnough(20, 40, 600), true, 'exactly half');
  assert.equal(shownEnough(40, 40, 600), true);
  // A bubble taller than the thread counts once it fills half of the thread.
  assert.equal(shownEnough(299, 1500, 600), false);
  assert.equal(shownEnough(300, 1500, 600), true);
  // Nothing measured, nothing shown.
  assert.equal(shownEnough(10, 0, 600), false);
  assert.equal(shownEnough(10, 40, 0), false);
});

test('opening a long thread at the bottom reads only what is on screen, and later reads start later', async () => {
  const { live, http, clock } = await engine();
  const all = ids(30);
  await live.applySync(
    syncResponse({ messages: all.map((id) => envelope(id)), serverTime: t0 }),
    false,
  );
  await settle();
  // Opening alone counts nothing.
  live.setViewing('c1');
  await settle();
  assert.deepEqual(reads(http), []);
  // The thread opens at the bottom: the newest five are on screen.
  const bottom = all.slice(-5);
  clock.ms = (t0 + 60) * 1000;
  live.setPresented('c1', bottom);
  await settle();
  assert.deepEqual(
    reads(http).map(([id]) => id),
    bottom,
  );
  for (const id of all.slice(0, 25)) assert.equal(live.getState().messages[id]?.readAt, undefined);
  for (const id of bottom) {
    assert.equal(live.getState().messages[id]?.readAt, t0 + 60);
    assert.equal(live.getState().messages[id]?.deadline, t0 + 60 + limits.readSeconds);
  }
  // An hour later the person scrolls to the top: those reads start then, not at the opening.
  const top = all.slice(0, 5);
  clock.ms = (t0 + 3660) * 1000;
  live.setPresented('c1', top);
  await settle();
  for (const id of top) {
    assert.equal(live.getState().messages[id]?.readAt, t0 + 3660);
    assert.equal(live.getState().messages[id]?.deadline, t0 + 3660 + limits.readSeconds);
  }
  // The messages in between were never on screen and stay unread with the unread deadline.
  for (const id of all.slice(5, 25)) {
    assert.equal(live.getState().messages[id]?.readAt, undefined);
    assert.equal(live.getState().messages[id]?.deadline, t0 + limits.unreadSeconds);
  }
  // Each read is reported once.
  const counted = reads(http).map(([id]) => id);
  assert.equal(new Set(counted).size, counted.length);
  live.stop();
});

test('a hidden tab, a dialog, another conversation and my own messages never count', async () => {
  const { live, http, clock } = await engine(({ method, path }) => {
    if (method !== 'PUT' || !path.startsWith('/conversations/c1/messages/')) return undefined;
    const messageId = path.split('/').at(-1)!;
    return { status: 200, body: { messageId, acceptedAt: t0, deadline: t0 + 99 } };
  });
  await live.applySync(
    syncResponse({
      contacts: [
        contact(),
        contact({
          conversationId: 'c2',
          roomId: '!c2:local',
          username: 'test_sam',
          cryptoUserId: '@sam:local',
        }),
      ],
      messages: [envelope('m1'), envelope('m2', { conversationId: 'c2' })],
      serverTime: t0,
    }),
    false,
  );
  await settle();
  // Hidden or unfocused tab: on screen but not presented.
  live.setVisible(false);
  live.setViewing('c1');
  live.setPresented('c1', ['m1']);
  await settle();
  assert.deepEqual(reads(http), []);
  // A dialog over the thread: the conversation is not being viewed.
  clock.ms = (t0 + 30) * 1000;
  live.setViewing(null);
  live.setVisible(true);
  await settle();
  assert.deepEqual(reads(http), []);
  // Another conversation's thread reporting does not count for the viewed one, and vice versa.
  live.setPresented('c2', ['m2']);
  await settle();
  assert.deepEqual(reads(http), []);
  // The dialog closes: the thread under it still shows m1, so it counts now, at this time.
  clock.ms = (t0 + 45) * 1000;
  live.setViewing('c1');
  await settle();
  assert.deepEqual(reads(http), [['m1', t0 + 45]]);
  // My own message on screen never records a read.
  live.setDraft('c1', 'Invented reply');
  const mine = await live.send('c1');
  assert.ok(mine);
  assert.equal(live.getState().messages[mine]?.status, 'sent');
  live.setPresented('c1', ['m1', mine]);
  await settle();
  assert.equal(reads(http).length, 1);
  // A thread that unmounts withdraws its report; reopening alone reads nothing new.
  live.setPresented('c2', []);
  live.setViewing('c2');
  await settle();
  assert.equal(reads(http).length, 1);
  live.stop();
});

test('an offline presentation keeps its own time and is reported when back online', async () => {
  const { live, http, clock, net } = await engine();
  await live.applySync(
    syncResponse({ messages: [envelope('m1'), envelope('m2')], serverTime: t0 }),
    false,
  );
  await settle();
  net.online = false;
  live.setViewing('c1');
  clock.ms = (t0 + 600) * 1000;
  live.setPresented('c1', ['m2']);
  await settle();
  assert.equal(live.getState().messages.m2?.readPending, true);
  assert.equal(live.getState().messages.m2?.readAt, t0 + 600);
  assert.equal(live.getState().messages.m1?.readAt, undefined);
  // Back online two hours later: the read carries the time it was presented, not now.
  net.online = true;
  clock.ms = (t0 + 600 + 7200) * 1000;
  await live.tick();
  await settle();
  const sent = reads(http).filter(([id]) => id === 'm2');
  assert.ok(sent.length >= 2);
  assert.ok(sent.every(([, at]) => at === t0 + 600));
  assert.equal(live.getState().messages.m2?.readPending, false);
  assert.equal(live.getState().messages.m2?.deadline, t0 + 600 + limits.readSeconds);
  assert.ok(!reads(http).some(([id]) => id === 'm1'), 'm1 was never on screen');
  live.stop();
});
