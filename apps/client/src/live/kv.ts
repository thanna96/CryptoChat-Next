/** Local persistence for one browser profile. The web build backs it with IndexedDB. */
export type Kv = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every entry whose key starts with `prefix`, with the prefix removed. */
  entries<T>(prefix: string): Promise<[string, T][]>;
  /** Removes every record and the key that encrypts them, from the browser's files as well. */
  clear(): Promise<void>;
  /** Leaves no bytes of deleted or replaced records in the browser's files. */
  scrub(): Promise<void>;
};

/**
 * - `empty`: nothing is stored.
 * - `locked`: encrypted records wait for the passphrase.
 * - `open`: this page holds the keys.
 * - `unprotected`: an earlier build left readable records.
 */
export type VaultState = 'empty' | 'locked' | 'open' | 'unprotected';

/** The passphrase protection of a `Kv`. Its records are readable only while it is `open`. */
export type Vault = {
  state(): VaultState;
  /** Starts an empty store under a new passphrase. */
  create(passphrase: string, storeName: string): Promise<void>;
  /** False when the passphrase is wrong. */
  unlock(passphrase: string): Promise<boolean>;
  /** The crypto store this profile uses, known even while locked. */
  storeName(): string | null;
  /** What an `unprotected` profile needs to be retired: its session and crypto store. */
  unprotected(): { session: string; storeName: string } | null;
  /** The key for the crypto SDK's store. Throws unless `open`. */
  storeKey(): Uint8Array;
};

/** Survives a reload so the crypto store can be removed before the SDK opens it. */
export type PendingWipe = { storeName: string | null; notice: string };
