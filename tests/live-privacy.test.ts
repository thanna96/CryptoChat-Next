import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, type Envelope } from '../packages/contracts/src/live.ts';
import { createApi } from '../apps/client/src/live/api.ts';
import { LiveEngine, type Account } from '../apps/client/src/live/engine.ts';
import type { LocalMessage } from '../apps/client/src/live/model.ts';
import { conversationsToClear } from '../apps/client/src/live/privacy.ts';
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

const message = (id: string, conversationId = 'c1'): LocalMessage => ({
  id,
  conversationId,
  from: 'contact',
  text: 'Invented text ' + id,
  timeMs: t0 * 1000,
  acceptedAt: t0,
  deadline: t0 + limits.unreadSeconds,
});

const envelope = (id: string, conversationId = 'c1'): Envelope => ({
  messageId: id,
  conversationId,
  ciphertext: { body: id },
  acceptedAt: t0,
  deadline: t0 + limits.unreadSeconds,
});

test('which conversations lose their local history', () => {
  const held = { m1: message('m1'), m2: message('m2', 'c2') };
  const accepted = contact();
  const other = contact({ conversationId: 'c2', username: 'test_sam' });
  // Nothing changes: nothing is cleared.
  assert.deepEqual([...conversationsToClear([accepted, other], [accepted, other], held)], []);
  // A block clears that thread only.
  const blocked = contact({ state: 'blocked', canMessage: false, clearedAt: t0 });
  assert.deepEqual([...conversationsToClear([accepted, other], [blocked, other], held)], ['c1']);
  // A boundary this installation has not applied: a tab that missed the block and the unblock.
  const unblocked = contact({ clearedAt: t0 });
  assert.deepEqual([...conversationsToClear([accepted, other], [unblocked, other], held)], ['c1']);
  // Once applied it stays applied.
  assert.deepEqual([...conversationsToClear([unblocked, other], [unblocked, other], held)], []);
  // A conversation that is no longer listed, and any message or draft without a contact.
  assert.deepEqual([...conversationsToClear([accepted, other], [other], held)], ['c1']);
  assert.deepEqual([...conversationsToClear([], [other], held)], ['c1']);
  assert.deepEqual([...conversationsToClear([], [accepted], {}, { c9: 'Invented draft' })], ['c9']);
  // Nothing held: nothing to do.
  assert.deepEqual([...conversationsToClear([accepted], [blocked], {})], []);
});

const account: Account = {
  session: 'session-1',
  accountId: 'a1',
  username: 'test_alex',
  installation: { installationId: 'i1', kind: 'browser', generation: 1, enrolledAt: t0 },
  cryptoUserId: '@alex:local',
  cryptoDeviceId: 'DEVICE',
  storeName: 'cryptochat-i1',
};

async function engine(handler: Handler) {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins());
  const http = fakeFetch((call) => {
    const reply = handler(call);
    if (reply !== undefined) return reply;
    if (call.path === '/sync')
      return { status: 200, body: syncResponse({ contacts: [contact()], serverTime: t0 }) };
    if (call.path.endsWith('/delivered')) return { status: 204 };
    return undefined;
  });
  const live = new LiveEngine({
    api: (session) => createApi({ base: '/api', session, fetch: http.fetch }),
    kv,
    vault: memoryVault(),
    port: fakeCrypto(),
    wipe: memoryWipe(),
    reload: () => {},
    nowMs: () => t0 * 1000,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  await live.start();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  return { live, kv, http };
}

test('a block seen in any sync removes the thread, its draft and queued sends for good', async () => {
  const { live, kv } = await engine(() => undefined);
  await live.applySync(syncResponse({ messages: [envelope('m1')], serverTime: t0 }), false);
  live.setDraft('c1', 'Invented unsent draft');
  assert.ok(live.getState().messages.m1);

  // The block arrives with a new envelope in the same response from before the unblock: a tab
  // that missed both sees only the boundary, then the message after it.
  await live.applySync(
    syncResponse({
      contacts: [contact({ clearedAt: t0 + 5, updatedAt: 2 })],
      messages: [envelope('m3')],
      serverTime: t0 + 10,
    }),
    false,
  );
  const state = live.getState();
  assert.equal(state.messages.m1, undefined);
  assert.ok(state.messages.m3, 'the message after the unblock is kept');
  assert.equal(state.drafts.c1, undefined);
  assert.equal(kv.data.has('msg:m1'), false);
  assert.equal(kv.data.has('draft:c1'), false);
  // A marker without a pending read keeps the ID refused and reports nothing.
  assert.deepEqual(Object.keys(kv.data.get('marker:m1') as object), ['until']);
  await live.applySync(
    syncResponse({
      contacts: [contact({ clearedAt: t0 + 5, updatedAt: 2 })],
      messages: [envelope('m1')],
      serverTime: t0 + 10,
    }),
    false,
  );
  assert.equal(live.getState().messages.m1, undefined, 'a repeated envelope never comes back');
  assert.ok(live.getState().messages.m3);
  live.stop();
});

test('a contact who deleted their account disappears with every local copy', async () => {
  const { live, kv } = await engine(() => undefined);
  await live.applySync(syncResponse({ messages: [envelope('m1')], serverTime: t0 }), false);
  assert.ok(live.getState().messages.m1);
  await live.applySync(syncResponse({ contacts: [], serverTime: t0 + 1 }), false);
  assert.deepEqual(live.getState().messages, {});
  assert.equal(kv.data.has('msg:m1'), false);
  live.stop();
});
