/* global crypto, document, fetch, indexedDB, navigator */
import * as sdk from './wire/corecrypto.js';
import { equal, id, reject, session, text } from './exchange.js';
import { openStoreKey, takeWriter } from './store.js';

export { takeWriter as anotherWriter };

let peer;

// Leave the SDK callback suspended until the driver kills this browser.
function pause(point) {
  document.title = 'paused-' + point;
  return new Promise(() => {});
}

async function post(file, bytes) {
  return fetch(file, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });
}

async function acceptCommit(bundle) {
  if (!bundle.welcome || !bundle.commit.length) throw Error('Missing Add artifacts');
  const response = await post('commit', bundle.commit);
  if (response.status !== 204) throw Error('Commit refused');
}

export async function open(client, create, expected, { interruptAdd, wait } = {}) {
  if (create) {
    const root = await navigator.storage.getDirectory();
    if (!(await root.keys().next()).done) throw Error('Expected an empty private OPFS');
  }
  const local = await session(create, {
    client,
    wait,
    commit: interruptAdd ? acceptCommit : undefined,
  });
  if (local.held) return local.held;
  const fingerprint = Array.from(await local.credential.publicKeyHash());
  if (fingerprint.length !== 32) throw Error('Wrong public key hash size');
  // Only the test driver retains the expected public hash outside this installation.
  if (!create && !equal(fingerprint, expected)) return 'substituted';
  peer = { ...local, interruptAdd };
  return fingerprint;
}

export async function keyPackage() {
  const packageRef = await peer.cc.transaction((ctx) => ctx.generateKeyPackage(peer.credential));
  return Array.from(await packageRef.serialize());
}

export async function createRoom() {
  await peer.cc.transaction((ctx) => ctx.createConversation(peer.group, peer.credential));
}

export async function invite(bytes) {
  const member = await sdk.KeyPackage.create(new Uint8Array(bytes));
  await peer.cc.transaction(async (ctx) => {
    await ctx.addClientsToConversation(peer.group, [member]);
    if (peer.interruptAdd) {
      // The transport has confirmed receipt. The SDK sees the new membership
      // inside the transaction, but no Welcome has left this process.
      if (
        (await ctx.conversationEpoch(peer.group)) !== 1n ||
        (await ctx.getClientIds(peer.group)).length !== 2
      )
        throw Error('Missing tentative Add');
      await pause('membership');
    }
  });
  return Array.from(await peer.welcome().serialize());
}

export async function joinRoom(bytes) {
  const welcome = await sdk.Welcome.create(new Uint8Array(bytes));
  const joined = await peer.cc.transaction((ctx) => ctx.processWelcomeMessage(welcome));
  if (!equal(await joined.copyBytes(), await peer.group.copyBytes())) throw Error('Wrong room');
}

const checkpoint = () => peer.cc.transaction((ctx) => ctx.getData());
const digest = async (bytes) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

export async function inspect() {
  const { cc, group, credential } = peer;
  const own = await cc.conversationCredential(group);
  if (!equal(await own.publicKeyHash(), await credential.publicKeyHash()))
    throw Error('Wrong credential');
  const members = await Promise.all(
    (await cc.getClientIds(group)).map((member) => member.copyBytes()),
  );
  for (let index = 1; index <= members.length; index++) {
    const expected = await (await id(index)).copyBytes();
    if (!members.some((bytes) => equal(bytes, expected))) throw Error('Wrong member');
  }
  const packet = await checkpoint();
  return {
    members: members.length,
    epoch: Number(await cc.conversationEpoch(group)),
    outbox: packet?.length ? await digest(packet) : null,
  };
}

// CoreCrypto's single transaction checkpoint is enough for one outstanding packet.
// Never submit the result of encryptMessage from inside its transaction.
export async function queue(from, index, interrupt) {
  return peer.cc.transaction(async (ctx) => {
    if ((await ctx.getData())?.length) return 'occupied';
    const bytes = await ctx.encryptMessage(peer.group, text(from, index));
    if (interrupt === 'encrypted') await pause('encrypted');
    await ctx.setData(bytes);
    if (interrupt === 'checkpointed') await pause('checkpointed');
    return digest(bytes);
  });
}

export async function submit(file, interrupt) {
  const bytes = await checkpoint();
  if (!bytes?.length) return 'empty';
  let response;
  try {
    response = await post(file, bytes);
  } catch (error) {
    if (!(error instanceof TypeError) || navigator.onLine) throw error;
    return 'offline';
  }
  if (response.status !== 204) throw Error('Handoff refused');
  if (interrupt) await pause('acknowledged');
  await peer.cc.transaction((ctx) => ctx.setData(new Uint8Array()));
  return 'cleared';
}

export async function receive(file, from, index, action) {
  const response = await fetch(file);
  if (!response.ok) throw Error('Missing packet');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const { cc, group } = peer;
  if (action === 'replay') return reject(cc, group, bytes, sdk.MlsError_Tags.DuplicateMessage);
  if (action === 'altered') {
    bytes[bytes.length - 1] ^= 1;
    return reject(cc, group, bytes, sdk.MlsError_Tags.Other);
  }
  const expected = await (await id(file === 'reply' ? 2 : 1)).copyBytes();
  await cc.transaction(async (ctx) => {
    const value = await ctx.decryptMessage(group, bytes);
    if (
      !sdk.DecryptedMessage.ApplicationMessage.instanceOf(value) ||
      !equal(await value.inner.senderClientId.copyBytes(), expected) ||
      !equal(value.inner.plaintext, text(from, index))
    )
      throw Error('Wrong application message');
    if (action === 'interrupt') await pause('decrypted');
  });
  return 'decrypted';
}

export async function corruptWrappingRecord() {
  await new Promise((resolve, reject) => {
    const request = indexedDB.open('temporary-keys', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('local', 'readwrite');
      const store = tx.objectStore('local');
      const read = store.get('database');
      read.onsuccess = () => {
        const record = read.result;
        new Uint8Array(record.wrapped)[0] ^= 1;
        store.put(record, 'database');
      };
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

export async function checkCorruption() {
  if (!(await takeWriter())) throw Error('Writer busy');
  try {
    const bytes = await openStoreKey(false);
    bytes?.fill(0);
  } catch (error) {
    if (error.name === 'OperationError') return 'unwrap refused';
    throw error;
  }
  throw Error('Damaged key accepted');
}
