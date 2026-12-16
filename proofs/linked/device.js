/* global TextDecoder, TextEncoder */
// One SDK worker and encrypted store per disposable browser profile.
import * as sdk from './wire/corecrypto.js';
import { openStoreKey, takeWriter } from './store.js';
import { selectHistory } from './history.mjs';

const encode = (value) => new TextEncoder().encode(value);
const equal = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
const suite = sdk.CipherSuite.Mls128Dhkemx25519Aes128gcmSha256Ed25519;
const room = (name) => sdk.ConversationId.create(encode(name));
const sample = (id) => 'Invented message ' + id + ' 🌙';
let cc, credential, bundle;
const copies = new Map();

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

async function client(label) {
  check(/^[ab]_(phone|web)$/.test(label), 'Unknown fixture');
  const [user, platform] = label.split('_');
  const account = user === 'a' ? 1 : 2;
  const device = platform === 'phone' ? 1n : 2n;
  return sdk.ClientId.create(
    await sdk.Uuid.create('00000000-0000-4000-8000-00000000000' + account),
    await sdk.DeviceId.create(device),
    'example.invalid',
  );
}

export async function start(label, location, create) {
  check(await takeWriter(), 'Busy profile');
  const raw = await openStoreKey(create);
  check(raw, 'Missing key');
  await sdk.initWasmModule({
    onFatal: async () => {
      throw Error('Worker stopped');
    },
  });
  check((await sdk.version()) === '12.0.0', 'Unexpected SDK version');
  const key = await sdk.DatabaseKey.create(raw);
  raw.fill(0);
  cc = await sdk.CoreCrypto.new(await sdk.Database.open(location, key));
  const self = await client(label);
  await cc.transaction(async (ctx) => {
    await ctx.mlsInit(self, {
      async sendCommitBundle(value) {
        // Capture only. Never offer membership before the transaction completes.
        bundle = value;
      },
      async prepareForTransport() {
        throw Error('No history secrets');
      },
    });
    if (create) await ctx.addCredential(await sdk.Credential.basic(suite, self));
  });
  const found = await cc.findCredentials({ clientId: self, cipherSuite: suite });
  check(found.length === 1, 'Expected one credential');
  credential = found[0];
  return Array.from(await credential.publicKeyHash());
}

export async function keyPackage() {
  const pkg = await cc.transaction((ctx) => ctx.generateKeyPackage(credential));
  check(await (await pkg.ref()).isValid(), 'Invalid generated key package');
  return Array.from(await pkg.serialize());
}

export async function createRoom(name) {
  const group = await room(name);
  await cc.transaction((ctx) => ctx.createConversation(group, credential));
}

export async function roster(name, expected) {
  const group = await room(name);
  if (!expected.length) {
    check(!(await cc.conversationExists(group)), 'Unexpected group');
    return;
  }
  check(await matches(group, expected), 'Unexpected membership');
  return Number(await cc.conversationEpoch(group));
}

async function matches(group, expected) {
  const members = await cc.getClientIds(group);
  if (members.length !== expected.length || new Set(expected).size !== expected.length)
    return false;
  for (const label of expected) {
    const id = await client(label);
    const matched = await Promise.all(members.map((member) => member.equals(id)));
    if (matched.filter(Boolean).length !== 1) return false;
  }
  return true;
}

export async function add(name, bytes, approved) {
  if (!approved || !equal(bytes, approved)) return null;
  const pkg = await sdk.KeyPackage.create(new Uint8Array(bytes));
  const group = await room(name);
  bundle = null;
  await cc.transaction((ctx) => ctx.addClientsToConversation(group, [pkg]));
  check(bundle?.welcome && bundle.commit.length, 'Missing addition');
  return {
    commit: Array.from(bundle.commit),
    welcome: Array.from(await bundle.welcome.serialize()),
  };
}

export async function remove(label) {
  const group = await room('chat');
  const id = await client(label);
  bundle = null;
  await cc.transaction((ctx) => ctx.removeClientsFromConversation(group, [id]));
  check(!bundle.welcome && bundle.commit.length, 'Unexpected removal');
  return Array.from(bundle.commit);
}

export async function join(name, bytes) {
  const welcome = await sdk.Welcome.create(new Uint8Array(bytes));
  const group = await room(name);
  return cc.transaction(async (ctx) => {
    const joined = await ctx.processWelcomeMessage(welcome);
    check(await group.equals(joined), 'Wrong group');
  });
}

export async function apply(commit) {
  const group = await room('chat');
  const event = await cc.transaction((ctx) => ctx.decryptMessage(group, new Uint8Array(commit)));
  check(sdk.DecryptedMessage.Commit.instanceOf(event), 'Expected a commit');
  check(!event.inner.bufferedMessages?.length, 'Unexpected buffered plaintext');
  return event.inner.isActive;
}

async function encrypt(name, value) {
  const group = await room(name);
  const bytes = encode(JSON.stringify(value));
  return Array.from(await cc.transaction((ctx) => ctx.encryptMessage(group, bytes)));
}

async function decrypt(ctx, group, bytes, expected) {
  const message = await ctx.decryptMessage(group, new Uint8Array(bytes));
  check(sdk.DecryptedMessage.ApplicationMessage.instanceOf(message), 'Expected application data');
  check(await message.inner.senderClientId.equals(expected), 'Wrong sender');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(message.inner.plaintext));
}

function validate(copy) {
  check(!copies.has(copy.id) && copy.text === sample(copy.id), 'Duplicate or changed message');
}

export async function send(meta, authorized) {
  if (!authorized.length || !(await matches(await room('chat'), authorized))) return null;
  const copy = { ...meta, text: sample(meta.id) };
  validate(copy);
  const bytes = await encrypt('chat', copy);
  copies.set(copy.id, copy);
  return bytes;
}

export async function receive(bytes, from, id) {
  const group = await room('chat');
  const sender = await client(from);
  const copy = await cc.transaction(async (ctx) => {
    const value = await decrypt(ctx, group, bytes, sender);
    check(value.id === id, 'Wrong message');
    validate(value);
    return value;
  });
  copies.set(id, copy);
}

// The ordinary two-member MLS conversation uses fresh key packages. It conveys
// approved application data without exporting old group keys or ratchet state.
export async function pack(name, grants, now) {
  const selected = selectHistory([...copies.values()], grants, now);
  const packets = [];
  for (const copy of selected) {
    packets.push({ ...metadata(copy), bytes: await encrypt(name, copy) });
  }
  return packets;
}

export async function unpack(name, packets, from, grants, now) {
  // Check each envelope before decryption, then compare its protected contents
  // against the same fresh grant. Never import bodies based on routing labels.
  const selected = selectHistory(packets, grants, now);
  const group = await room(name);
  const sender = await client(from);
  // Keep SDK replay state and validation in the same transaction. A rejected
  // batch must not consume a valid packet that a later retry will need.
  const pending = await cc.transaction(async (ctx) => {
    const batch = [];
    for (const packet of selected) {
      const copy = await decrypt(ctx, group, packet.bytes, sender);
      check(
        copy.id === packet.id && selectHistory([copy], grants, now).length === 1,
        'Changed envelope',
      );
      validate(copy);
      batch.push(copy);
    }
    return batch;
  });
  for (const copy of pending) copies.set(copy.id, copy);
  return pending.length;
}

export async function wipe(name) {
  const group = await room(name);
  await cc.transaction((ctx) => ctx.wipeConversation(group));
}

function metadata({ id, accepted, read }) {
  return { id, accepted, read };
}

export function inventory() {
  return Array.from(copies.values(), metadata);
}

// Negative controls must fail inside the SDK. Assertions and unrelated failures propagate.
export async function rejected(action, ...args) {
  try {
    await { join, unpack, receive }[action](...args);
  } catch (error) {
    if (sdk.CoreCryptoError.Mls.instanceOf(error)) return error.inner.mlsError.tag;
    throw error;
  }
  throw Error('Unexpected SDK success');
}
