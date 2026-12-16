/* global TextEncoder */
import * as sdk from './wire/corecrypto.js';
import { openStoreKey, takeWriter } from './store.js';

const encode = (string) => new TextEncoder().encode(string);
export const text = (from, index) =>
  encode(from + '/' + index + '\n' + '🌒 e\u{301} · 東京 · مرحبا · 👩🏽‍💻\n'.repeat(256));
export const equal = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

export async function id(index) {
  return sdk.ClientId.create(
    await sdk.Uuid.create('00000000-0000-4000-8000-00000000000' + index),
    await sdk.DeviceId.create(BigInt(index)),
    'example.invalid',
  );
}

function requireResult(ok, step) {
  if (!ok) throw Error(step);
}

export async function session(create, { location = 'probe', client = 1, commit, wait } = {}) {
  requireResult(await takeWriter({ wait }), 'Writer busy');
  const bytes = await openStoreKey(create);
  if (!bytes) return { held: 'key' };
  let key;
  try {
    await sdk.initWasmModule({
      onFatal: async () => {
        throw Error('Worker stopped');
      },
    });
    requireResult((await sdk.version()) === '12.0.0', 'Wrong release');
    key = await sdk.DatabaseKey.create(bytes);
  } finally {
    bytes.fill(0);
  }
  const db = await sdk.Database.open(location, key);
  const cc = await sdk.CoreCrypto.new(db);
  const self = await id(client);
  const group = await sdk.ConversationId.create(encode('synthetic-room'));
  const suite = sdk.CipherSuite.Mls128Dhkemx25519Aes128gcmSha256Ed25519;
  let welcome;
  const transport = {
    async sendCommitBundle(bundle) {
      if (commit) await commit(bundle);
      if (bundle.welcome) welcome = bundle.welcome;
    },
    async prepareForTransport() {
      throw Error('History disabled');
    },
  };
  await cc.transaction(async (ctx) => {
    await ctx.mlsInit(self, transport);
    if (create) await ctx.addCredential(await sdk.Credential.basic(suite, self));
  });
  const credentials = await cc.findCredentials({ clientId: self, cipherSuite: suite });
  if (credentials.length !== 1) return { held: 'credentials' };
  return { cc, group, credential: credentials[0], welcome: () => welcome };
}

export async function send(packageBytes) {
  const { cc, group, credential, welcome } = await session(true);
  const member = await sdk.KeyPackage.create(new Uint8Array(packageBytes));
  await cc.transaction(async (ctx) => ctx.createConversation(group, credential));
  await cc.transaction(async (ctx) => ctx.addClientsToConversation(group, [member]));
  requireResult(welcome(), 'Missing Welcome');
  const files = { welcome: await welcome().serialize() };
  // The interrupted result must stay inside its transaction. Never submit it.
  let encrypted = false;
  let rejected = false;
  try {
    await cc.transaction(async (ctx) => {
      await ctx.encryptMessage(group, text('interrupted', 0));
      encrypted = true;
      throw Error('Cancel before persistence');
    });
  } catch {
    rejected = true;
  }
  requireResult(encrypted && rejected, 'Cancellation did not interrupt the write');
  for (const index of [0, 1]) {
    const payload = await cc.transaction((ctx) => ctx.encryptMessage(group, text('web', index)));
    files['web-' + index] = payload;
  }
  return files;
}

export async function reject(cc, group, payload, tag) {
  try {
    await cc.transaction((ctx) => ctx.decryptMessage(group, payload));
  } catch (error) {
    if (sdk.CoreCryptoError.Mls.instanceOf(error) && error.inner.mlsError.tag === tag) return;
    throw error;
  }
  throw Error('Invalid ciphertext was accepted');
}

export async function receive(replies) {
  const { cc, group } = await session(false);
  requireResult(await cc.conversationExists(group), 'No restored conversation');
  const expected = await (await id(2)).copyBytes();
  const altered = new Uint8Array(replies[0]);
  altered[altered.length - 1] ^= 1;
  await reject(cc, group, altered, sdk.MlsError_Tags.Other);
  for (const index of [1, 0]) {
    const value = await cc.transaction((ctx) =>
      ctx.decryptMessage(group, new Uint8Array(replies[index])),
    );
    requireResult(sdk.DecryptedMessage.ApplicationMessage.instanceOf(value), 'Wrong event type');
    requireResult(equal(await value.inner.senderClientId.copyBytes(), expected), 'Wrong sender');
    requireResult(equal(value.inner.plaintext, text('ios', index)), 'Different message');
  }
  return 'received';
}

export async function replay(reply) {
  const { cc, group } = await session(false);
  await reject(cc, group, new Uint8Array(reply), sdk.MlsError_Tags.DuplicateMessage);
  return 'rejected';
}

export async function missingStore(missingKey) {
  // A new filename exercises an empty store with the original wrapping key.
  const result = await session(false, { location: missingKey ? 'probe' : 'empty' });
  requireResult(result.held === (missingKey ? 'key' : 'credentials'), 'Unexpected recovery');
}
