// Client cases named by the M3 and M4 criteria: the visible-state truth table, receipts in every
// order, and a suspended tab resuming after a deadline, a block or a deleted contact. Synthetic
// text only. The fake crypto port is not encryption.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, type Envelope, type MessageUpdate } from '../packages/contracts/src/live.ts';
import { createApi } from '../apps/client/src/live/api.ts';
import { LiveEngine, type Account } from '../apps/client/src/live/engine.ts';
import {
  applyUpdate,
  failureText,
  toView,
  type LocalMessage,
  type OwnStatus,
  type SendFailure,
} from '../apps/client/src/live/model.ts';
import { uuidv7 } from '../apps/client/src/live/uuid.ts';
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

async function engine(handler: Handler, nowMs = t0 * 1000) {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  const clock = { ms: nowMs };
  const http = fakeFetch((call) => {
    const reply = handler(call);
    if (reply !== undefined) return reply;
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
  return { live, kv, http, clock };
}

function envelope(id: string, overrides: Partial<Envelope> = {}): Envelope {
  return {
    messageId: id,
    conversationId: 'c1',
    ciphertext: { body: [...'Invented note'].reverse().join('') },
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    ...overrides,
  };
}

function mine(overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: uuidv7(t0 * 1000),
    conversationId: 'c1',
    from: 'me',
    text: 'Invented outbox note',
    timeMs: t0 * 1000,
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    status: 'sent',
    attempts: 0,
    ...overrides,
  };
}

test('visible-state truth table: every status has its own text and a next step when it stops', () => {
  type Row = {
    status: OwnStatus;
    failure?: SendFailure;
    attempts?: number;
    delivery: string;
    note: RegExp | undefined;
  };
  const rows: Row[] = [
    // Stored in this browser, not yet accepted by the service.
    { status: 'queued', attempts: 0, delivery: 'queued', note: undefined },
    { status: 'queued', attempts: 2, delivery: 'queued', note: /retries automatically/ },
    // Durably accepted by the service, not yet confirmed on the recipient installation.
    { status: 'sent', delivery: 'sent', note: undefined },
    // Decrypted on the recipient's installation.
    { status: 'delivered', delivery: 'delivered', note: undefined },
    // First shown in the recipient's open conversation, while the recipient shows indicators.
    { status: 'read', delivery: 'read', note: undefined },
    // Stopped: each reason names what happened and what the person can do, without colour.
    { status: 'failed', failure: 'window', delivery: 'failed', note: /24 hours.*Retry/ },
    { status: 'failed', failure: 'storage', delivery: 'failed', note: /could not save.*Retry/ },
    { status: 'failed', failure: 'encryption', delivery: 'failed', note: /encrypted.*Retry/ },
    { status: 'failed', failure: 'blocked', delivery: 'failed', note: /blocked.*Unblock/ },
    { status: 'failed', failure: 'unverified', delivery: 'failed', note: /Verify each other/ },
    { status: 'failed', failure: 'expired', delivery: 'failed', note: /new message/ },
    { status: 'failed', failure: 'refused', delivery: 'failed', note: /new message/ },
    { status: 'failed', failure: 'offline', delivery: 'failed', note: /did not answer.*Retry/ },
  ];
  for (const row of rows) {
    const message = mine({ status: row.status, failure: row.failure, attempts: row.attempts });
    const view = toView({
      contacts: [contact()],
      messages: { [message.id]: message },
      drafts: {},
      favorites: {},
      held: {},
      offline: false,
      readIndicators: true,
      now: t0,
    });
    const shown = view.conversations[0]!.messages[0]!;
    const label = `${row.status}/${row.failure ?? '-'}/${row.attempts ?? 0}`;
    assert.equal(shown.delivery, row.delivery, label);
    if (row.note) assert.match(shown.note ?? '', row.note, label);
    else assert.equal(shown.note, undefined, label);
    // No note ever carries the message text.
    assert.ok(!(shown.note ?? '').includes('Invented'), label);
  }
  // Every failure reason has a distinct explanation, and none is the generic fallback.
  const failures: SendFailure[] = [
    'window',
    'storage',
    'encryption',
    'blocked',
    'unverified',
    'expired',
    'refused',
    'offline',
  ];
  const texts = failures.map(failureText);
  assert.equal(new Set(texts).size, texts.length);
  assert.ok(!texts.includes(failureText(undefined)));
  // A received message carries no sender status.
  const theirs: LocalMessage = {
    id: 'r1',
    conversationId: 'c1',
    from: 'contact',
    text: 'Invented reply',
    timeMs: t0 * 1000,
    acceptedAt: t0,
  };
  const view = toView({
    contacts: [contact()],
    messages: { r1: theirs },
    drafts: {},
    favorites: {},
    held: {},
    offline: false,
    readIndicators: true,
    now: t0,
  });
  assert.equal(view.conversations[0]!.messages[0]!.delivery, undefined);
});

test('status updates in every order, repeated or delayed, end at the furthest state', () => {
  const update = (status: 'sent' | 'delivered' | 'read'): MessageUpdate => ({
    messageId: 'x',
    conversationId: 'c1',
    status,
    deadline: t0 + limits.unreadSeconds,
    cleared: false,
  });
  const orders = (items: string[]): string[][] =>
    items.length <= 1
      ? [items]
      : items.flatMap((item, i) =>
          orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
        );
  for (const start of ['queued', 'failed', 'sent'] as const) {
    for (const order of orders(['sent', 'delivered', 'read'])) {
      // Each update arrives twice, the second copy after the others.
      let message: LocalMessage | null = mine({ status: start });
      for (const status of [...order, ...order]) {
        message = applyUpdate(message!, update(status as 'sent'), t0);
      }
      assert.equal(message?.status, 'read', `${start}: ${order.join(' → ')}`);
      assert.equal(message?.failure, undefined);
    }
    // With a hidden read the service never reports read; the furthest state is delivered.
    for (const order of orders(['sent', 'delivered'])) {
      let message: LocalMessage | null = mine({ status: start });
      for (const status of [...order, ...order])
        message = applyUpdate(message!, update(status as 'sent'), t0);
      assert.equal(message?.status, 'delivered', `${start}: ${order.join(' → ')}`);
    }
  }
});

test('a suspended tab resuming after the deadline removes the copy without reporting a read', async () => {
  const { live, http, clock, kv } = await engine(({ path }) =>
    path.endsWith('/delivered') ? { status: 204 } : undefined,
  );
  await live.applySync(syncResponse({ messages: [envelope('m1')], serverTime: t0 }), false);
  await settle();
  assert.ok(live.getState().messages.m1);
  // The thread is open but the tab is hidden, then suspended: no timers run.
  live.setVisible(false);
  live.setViewing('c1');
  live.setPresented('c1', ['m1']);
  await settle();
  clock.ms = (t0 + limits.unreadSeconds) * 1000;
  // Resuming applies deadlines before anything can count as a read.
  live.setVisible(true);
  await settle();
  assert.equal(live.getState().messages.m1, undefined);
  assert.equal(kv.data.has('msg:m1'), false);
  assert.equal(http.calls.filter((c) => c.path.endsWith('/read')).length, 0);
  // A repeat of the envelope from a delayed delivery is refused.
  await live.applySync(
    syncResponse({ messages: [envelope('m1', { deadline: t0 + 20 * 86_400 })], serverTime: t0 }),
    false,
  );
  assert.equal(live.getState().messages.m1, undefined);
  live.stop();
});

test('a suspended tab that missed a block, an unblock and a deletion keeps nothing from before', async () => {
  const { live, http, kv } = await engine(({ path }) =>
    path.endsWith('/delivered') ? { status: 204 } : undefined,
  );
  await live.applySync(
    syncResponse({
      contacts: [contact(), contact({ conversationId: 'c2', roomId: '!c2:local', username: 'x' })],
      messages: [envelope('m1'), envelope('m2', { conversationId: 'c2' })],
      serverTime: t0,
    }),
    false,
  );
  live.setDraft('c1', 'Invented draft');
  await settle();
  // While suspended, the person blocked and unblocked c1 elsewhere and c2's account was deleted.
  // The first sync on resume shows only the new boundary on c1 and no c2 at all.
  live.setVisible(false);
  live.setViewing('c1');
  await live.applySync(
    syncResponse({
      contacts: [contact({ clearedAt: t0 + 5, updatedAt: 9 })],
      serverTime: t0 + 10,
    }),
    false,
  );
  live.setVisible(true);
  await settle();
  assert.deepEqual(Object.keys(live.getState().messages), []);
  assert.equal(live.getState().drafts.c1, undefined);
  for (const key of kv.data.keys()) assert.ok(!key.startsWith('msg:'), key);
  assert.equal(http.calls.filter((c) => c.path.endsWith('/read')).length, 0);
  // Envelopes from before the boundary, replayed late, never come back.
  await live.applySync(
    syncResponse({
      contacts: [contact({ clearedAt: t0 + 5, updatedAt: 9 })],
      messages: [envelope('m1')],
      serverTime: t0 + 11,
    }),
    false,
  );
  assert.equal(live.getState().messages.m1, undefined);
  live.stop();
});

test('an offline first read just before day seven keeps this copy for its own seven days', async () => {
  let online = false;
  const { live, http, clock } = await engine(({ path, body }) => {
    if (path.endsWith('/delivered')) return { status: 204 };
    if (path === '/messages/m1/read') {
      if (!online) return 'network';
      const readAt = (body as { readAt: number }).readAt;
      // The other copies are already gone; the service only confirms this copy's deadline.
      return { status: 200, body: { outcome: 'expired', deadline: readAt + limits.readSeconds } };
    }
    return undefined;
  });
  await live.applySync(syncResponse({ messages: [envelope('m1')], serverTime: t0 }), false);
  await settle();
  // Offline, the person opens the thread one minute before the unread limit.
  const readAt = t0 + limits.unreadSeconds - 60;
  clock.ms = readAt * 1000;
  live.setViewing('c1');
  live.setPresented('c1', ['m1']);
  await settle();
  assert.equal(live.getState().messages.m1?.readAt, readAt);
  assert.equal(live.getState().messages.m1?.readPending, true);
  // Past the unread limit, still offline: the copy stays and the service clearing it elsewhere
  // does not remove it here.
  clock.ms = (t0 + limits.unreadSeconds + 10) * 1000;
  await live.tick();
  await live.applySync(
    syncResponse({
      updates: [
        {
          messageId: 'm1',
          conversationId: 'c1',
          deadline: t0 + limits.unreadSeconds,
          cleared: true,
        },
      ],
      serverTime: t0 + limits.unreadSeconds + 10,
    }),
    false,
  );
  assert.equal(live.getState().messages.m1?.deadline, readAt + limits.readSeconds);
  // Back online, the read is reported with its original time and the copy keeps its window.
  online = true;
  clock.ms += 60_000;
  await live.tick();
  await settle();
  const reads = http.calls.filter((c) => c.path === '/messages/m1/read');
  assert.ok(reads.length >= 2);
  assert.ok(reads.every((c) => (c.body as { readAt: number }).readAt === readAt));
  assert.equal(live.getState().messages.m1?.readPending, false);
  assert.equal(live.getState().messages.m1?.deadline, readAt + limits.readSeconds);
  // It goes exactly when its own seven days end.
  clock.ms = (readAt + limits.readSeconds - 1) * 1000;
  await live.tick();
  assert.ok(live.getState().messages.m1);
  clock.ms = (readAt + limits.readSeconds) * 1000;
  await live.tick();
  assert.equal(live.getState().messages.m1, undefined);
  live.stop();
});
