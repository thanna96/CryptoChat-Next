// A dishonest service relabels contacts. The client pins each conversation's identifiers and
// holds a conversation whose identifiers change or are shared, instead of following the service.
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, type Contact, type Envelope } from '../packages/contracts/src/live.ts';
import { createApi } from '../apps/client/src/live/api.ts';
import { LiveEngine, type Account } from '../apps/client/src/live/engine.ts';
import { pinContacts, pinVerified } from '../apps/client/src/live/pins.ts';
import {
  contact,
  fakeCrypto,
  fakeFetch,
  memoryKv,
  memoryVault,
  memoryWipe,
  syncResponse,
  verifiedPins,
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

const robin = contact();
const sasha = contact({
  conversationId: 'c2',
  roomId: '!c2:local',
  username: 'test_sasha',
  cryptoUserId: '@sasha:local',
});

function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    messageId: 'm1',
    conversationId: 'c2',
    ciphertext: { body: 'olleh' },
    acceptedAt: t0,
    deadline: t0 + limits.unreadSeconds,
    ...overrides,
  };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** The engine against a service that answers what the test scripts. */
async function engine(first: Contact[]) {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('pins', verifiedPins(...first));
  const port = fakeCrypto();
  const encryptedFor: string[] = [];
  const decryptedAs: string[] = [];
  const open = port.open.bind(port);
  port.open = async (options) => {
    const session = await open(options);
    const encrypt = session.encrypt;
    const decrypt = session.decrypt;
    session.encrypt = (room, peer, text) => {
      encryptedFor.push(`${peer} ${room}`);
      return encrypt(room, peer, text);
    };
    session.decrypt = (input) => {
      decryptedAs.push(`${input.senderUserId} ${input.roomId}`);
      return decrypt(input);
    };
    return session;
  };
  const http = fakeFetch(({ method, path }) => {
    if (path === '/sync') return { status: 200, body: syncResponse({ contacts: first }) };
    if (method === 'PUT' && path.startsWith('/conversations/')) {
      return {
        status: 200,
        body: { messageId: path.split('/').at(-1), acceptedAt: t0, deadline: t0 + 1000 },
      };
    }
    if (path.endsWith('/delivered')) return { status: 204 };
    return undefined;
  });
  const live = new LiveEngine({
    api: (session) => createApi({ base: '/api', session, fetch: http.fetch }),
    kv,
    vault: memoryVault(),
    port,
    wipe: memoryWipe(),
    reload: () => {},
    nowMs: () => t0 * 1000,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  await live.start();
  await settle();
  return { live, kv, encryptedFor, decryptedAs };
}

test('a service that relabels a verified contact cannot redirect sends or messages', async () => {
  const { live, encryptedFor, decryptedAs } = await engine([robin, sasha]);
  assert.equal(live.canSend('c2'), true);

  // The service now says the conversation with Sasha is with Robin.
  const swapped = { ...sasha, cryptoUserId: robin.cryptoUserId, roomId: robin.roomId };
  await live.applySync(
    syncResponse({ contacts: [robin, swapped], messages: [envelope()], serverTime: t0 }),
    false,
  );
  await settle();
  const state = live.getState();
  assert.equal(live.canSend('c2'), false);
  assert.equal(live.canSend('c1'), false, 'Robin is now named twice, so both are held');
  assert.equal(state.pinConflicts.c2, true);
  assert.equal(state.pinConflicts.c1, true);
  assert.equal(state.contacts.find((c) => c.conversationId === 'c2')?.cryptoUserId, '@sasha:local');
  // Nothing was encrypted for anyone, and the envelope was not shown as from either person.
  live.setDraft('c2', 'Invented note');
  assert.equal(await live.send('c2'), null);
  assert.deepEqual(encryptedFor, []);
  assert.deepEqual(decryptedAs, []);
  assert.equal(state.messages.m1?.text, null);

  // Going back to the earlier values does not lift the hold.
  await live.applySync(syncResponse({ contacts: [robin, sasha], serverTime: t0 }), false);
  await settle();
  assert.equal(live.canSend('c2'), false);
  assert.equal(live.getState().pinConflicts.c2, true);
  live.stop();
});

test('a username change for a pinned conversation holds it', async () => {
  const { live } = await engine([robin]);
  await live.applySync(
    syncResponse({ contacts: [{ ...robin, username: 'test_other' }], serverTime: t0 }),
    false,
  );
  await settle();
  assert.equal(live.canSend('c1'), false);
  assert.equal(live.getState().contacts[0]?.username, 'test_robin');
  live.stop();
});

test('a known person in a new conversation waits for a verification in this browser', async () => {
  const { live, encryptedFor, decryptedAs } = await engine([robin]);
  // The service drops the conversation and presents the same person, verified, under a new one.
  const again = contact({ conversationId: 'c9', roomId: '!c9:local' });
  await live.applySync(
    syncResponse({
      contacts: [again],
      messages: [envelope({ conversationId: 'c9' })],
      serverTime: t0,
    }),
    false,
  );
  await settle();
  assert.equal(live.getState().pinConflicts.c9, undefined);
  assert.equal(live.canSend('c9'), false);
  live.setDraft('c9', 'Invented note');
  assert.equal(await live.send('c9'), null);
  assert.deepEqual(encryptedFor, []);
  assert.deepEqual(decryptedAs, []);
  live.stop();
});

test('pins: a first list, honest changes, conflicts and removal', () => {
  // No pins yet: the list is pinned, and nobody counts as verified on the word of the service.
  const pending = contact({
    conversationId: 'c3',
    roomId: '!c3:local',
    cryptoUserId: '@kai:local',
    username: 'test_kai',
    iVerified: false,
    canMessage: false,
  });
  const listed = pinContacts(undefined, [robin, pending]);
  assert.equal(listed.pins.c1?.verified, false);
  assert.equal(listed.contacts[0]?.iVerified, false);
  assert.equal(listed.contacts[0]?.canMessage, false);
  const first = { ...listed, pins: pinVerified(listed.pins, 'c1', '@robin:local') };
  assert.equal(first.pins.c1?.verified, true);
  assert.equal(first.pins.c3?.verified, false);
  assert.equal(first.conflicts.size, 0);

  // A replaced installation, a block and new verification flags change none of the pinned values.
  const replaced = { ...robin, peerGeneration: 2, iVerified: false, canMessage: false };
  const blocked = { ...pending, state: 'blocked' as const };
  const honest = pinContacts(first.pins, [replaced, blocked]);
  assert.equal(honest.conflicts.size, 0);
  assert.equal(honest.changed, false);

  // A new conversation is pinned unverified, and stays unusable even if the service says verified.
  const fresh = pinContacts(first.pins, [robin, sasha]);
  assert.equal(fresh.pins.c2?.verified, false);
  assert.equal(fresh.contacts.find((c) => c.conversationId === 'c2')?.canMessage, false);
  assert.equal(fresh.pins.c3, undefined, 'an unlisted conversation drops its pin');
  const verified = pinVerified(fresh.pins, 'c2', '@sasha:local');
  assert.equal(pinVerified(fresh.pins, 'c2', '@robin:local').c2?.verified, false);
  assert.equal(pinContacts(verified, [robin, sasha]).contacts[1]?.canMessage, true);

  // One room in two conversations holds both, and a held pin cannot be verified.
  const sharedRoom = pinContacts(verified, [robin, { ...sasha, roomId: robin.roomId }]);
  assert.deepEqual([...sharedRoom.conflicts].sort(), ['c1', 'c2']);
  assert.equal(pinVerified(sharedRoom.pins, 'c2', '@sasha:local'), sharedRoom.pins);
  assert.ok(sharedRoom.contacts.every((c) => !c.canMessage));
  // Removing the conversation is the only thing that ends its hold.
  assert.equal(pinContacts(sharedRoom.pins, [robin]).pins.c2, undefined);
});
