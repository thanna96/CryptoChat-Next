// Protects what the live client keeps in the browser with a passphrase that is never stored or
// sent. Standard WebCrypto only: PBKDF2 turns the passphrase into a key that wraps one random
// data key (AES-GCM), and HKDF derives a separate key for each use from that data key. The crypto
// SDK encrypts its own store with one of them. See docs/privacy.md, "Stored data".

export const passphraseMinimum = 12;
/** Above the OWASP guidance of 600,000 for PBKDF2 with SHA-256. Stored with each vault. */
export const passphraseRounds = 1_000_000;

/** Kept in clear next to the encrypted records. Useless without the passphrase. */
export type VaultHeader = {
  version: 1;
  rounds: number;
  salt: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  /** The data key, encrypted under the passphrase key. */
  wrapped: Uint8Array<ArrayBuffer>;
  /** The crypto SDK's store, so it can be deleted without the passphrase. Its name is random. */
  storeName: string;
};

export type SealedRecord = { iv: Uint8Array<ArrayBuffer>; data: Uint8Array<ArrayBuffer> };

export type VaultKeys = {
  /** 32 bytes for the crypto SDK's own store encryption. */
  readonly storeKey: Uint8Array<ArrayBuffer>;
  /** The database key of a record. It hides the record's name, such as a message ID. */
  place(name: string): Promise<string>;
  /** Encrypts a record together with its name, bound to its place. */
  seal(name: string, value: unknown): Promise<SealedRecord>;
  /** Throws if the record was changed or moved. */
  unseal(place: string, record: SealedRecord): Promise<{ name: string; value: unknown }>;
};

const encoder = new TextEncoder();
const label = 'cryptochat-vault-v1';
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

/** The same passphrase typed on another keyboard can use other code points for one letter. */
const normalized = (passphrase: string) => passphrase.normalize('NFKC');

/** Why a new passphrase cannot be used, or null. */
export function passphraseProblem(passphrase: string, username = ''): string | null {
  const text = normalized(passphrase).trim();
  if ([...text].length < passphraseMinimum)
    return `Use at least ${passphraseMinimum} characters. Several unrelated words work well.`;
  if (new Set(text).size < 5) return 'That passphrase repeats too few characters.';
  const plain = text.toLowerCase();
  if (username && plain.replaceAll(username.toLowerCase(), '').length < passphraseMinimum)
    return 'Do not build the passphrase around your username.';
  return null;
}

/** Binds the parameters, so a changed header does not open. */
const headerData = (header: Pick<VaultHeader, 'version' | 'rounds' | 'storeName'>) =>
  encoder.encode(JSON.stringify([label, header.version, header.rounds, header.storeName]));

async function passphraseKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, rounds: number) {
  const base = await crypto.subtle.importKey(
    'raw',
    encoder.encode(normalized(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function keysFrom(dataKey: Uint8Array<ArrayBuffer>): Promise<VaultKeys> {
  const base = await crypto.subtle.importKey('raw', dataKey, 'HKDF', false, [
    'deriveKey',
    'deriveBits',
  ]);
  const derivation = (purpose: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new Uint8Array(32),
    info: encoder.encode(label + ':' + purpose),
  });
  const [records, names, store] = await Promise.all([
    crypto.subtle.deriveKey(derivation('records'), base, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]),
    crypto.subtle.deriveKey(
      derivation('names'),
      base,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    ),
    crypto.subtle.deriveBits(derivation('sdk-store'), base, 256),
  ]);
  const place = async (name: string) => {
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', names, encoder.encode(name)));
    return 'r:' + Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  return {
    storeKey: new Uint8Array(store),
    place,
    async seal(name, value) {
      const iv = random(12);
      const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(await place(name)) },
        records,
        encoder.encode(JSON.stringify([name, value])),
      );
      return { iv, data: new Uint8Array(data) };
    },
    async unseal(at, record) {
      const clear = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: record.iv, additionalData: encoder.encode(at) },
        records,
        record.data,
      );
      const [name, value] = JSON.parse(new TextDecoder().decode(clear)) as [string, unknown];
      return { name, value };
    },
  };
}

/** A new vault with a fresh random data key. */
export async function createVault(
  passphrase: string,
  storeName: string,
  rounds = passphraseRounds,
): Promise<{ header: VaultHeader; keys: VaultKeys }> {
  const dataKey = random(32);
  const salt = random(16);
  const iv = random(12);
  const open = { version: 1 as const, rounds, storeName };
  const wrapped = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: headerData(open) },
    await passphraseKey(passphrase, salt, rounds),
    dataKey,
  );
  const keys = await keysFrom(dataKey);
  dataKey.fill(0);
  return { header: { ...open, salt, iv, wrapped: new Uint8Array(wrapped) }, keys };
}

/** The keys, or null when the passphrase is wrong or the header was changed. */
export async function openVault(
  header: VaultHeader,
  passphrase: string,
): Promise<VaultKeys | null> {
  const key = await passphraseKey(passphrase, header.salt, header.rounds);
  let dataKey: Uint8Array<ArrayBuffer>;
  try {
    dataKey = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: header.iv, additionalData: headerData(header) },
        key,
        header.wrapped,
      ),
    );
  } catch {
    return null;
  }
  const keys = await keysFrom(dataKey);
  dataKey.fill(0);
  return keys;
}
