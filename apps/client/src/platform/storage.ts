import type { Kv, PendingWipe, Vault } from '../live/kv';
import {
  createVault,
  openVault,
  type SealedRecord,
  type VaultHeader,
  type VaultKeys,
} from '../live/vault';
import { storeDatabases } from './crypto/helpers';
import { moveDatabases, removeDatabases, scrubbed } from './databases';

const databaseName = 'cryptochat-live';
const storeName = 'records';
const headerKey = 'vault';
/** Written in clear by builds before the vault. */
const legacyKey = 'account';
type Unprotected = { session: string; storeName: string };
const wipeKey = 'cryptochat-live-wipe';

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(new Error('Local storage failed.'));
  });
}

/**
 * One IndexedDB object store holding the live client's records for this browser profile, each
 * encrypted under the vault. Only the vault header is in clear.
 */
export async function openKv(): Promise<{ kv: Kv; vault: Vault }> {
  if (typeof indexedDB === 'undefined') throw new Error('Local storage is not available.');
  if (!globalThis.crypto?.subtle) throw new Error('This page cannot encrypt local storage.');
  const open = () => {
    const opening = indexedDB.open(databaseName, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(storeName);
    return request(opening);
  };
  // Nothing else has opened a database yet, so this is the moment to move all of them: the SDK
  // keeps its own open until the page closes.
  let db = await scrubbed(async () => {
    await moveDatabases([databaseName]);
    const opened = await open();
    const header = (await request(
      opened.transaction(storeName, 'readonly').objectStore(storeName).get(headerKey),
    )) as VaultHeader | undefined;
    if (header && !pendingWipe.get()) await moveDatabases(storeDatabases(header.storeName));
    return opened;
  });
  const store = () => db.transaction(storeName, 'readonly').objectStore(storeName);
  /**
   * A write counts only once its transaction has committed. A request can succeed in a
   * transaction that a reload or a closing tab then aborts, which would lose an outbox entry the
   * person already saw as queued.
   */
  const write = (operation: (target: IDBObjectStore) => void) =>
    new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite', { durability: 'strict' });
      const failed = () => reject(new Error('Local storage failed.'));
      transaction.oncomplete = () => resolve();
      transaction.onerror = failed;
      transaction.onabort = failed;
      try {
        operation(transaction.objectStore(storeName));
      } catch (error) {
        transaction.abort();
        reject(error instanceof Error ? error : new Error('Local storage failed.'));
      }
    });

  let header = (await request(store().get(headerKey))) as VaultHeader | undefined;
  let unprotected = header
    ? null
    : (((await request(store().get(legacyKey))) as Unprotected | undefined) ?? null);
  let keys: VaultKeys | null = null;
  const opened = () => {
    if (!keys) throw new Error('Local storage is locked.');
    return keys;
  };
  // Encrypting takes a moment, and IndexedDB closes a transaction that waits. So each call
  // encrypts first and commits after, one call at a time: the last write of a record still wins
  // and a read sees every write made before it.
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };

  /** Runs work on the closed database, then opens it again. */
  const reopened = (work: () => Promise<void>) =>
    scrubbed(async () => {
      db.close();
      await work();
      db = await open();
    });

  const kv: Kv = {
    get: <T>(key: string) =>
      inOrder(async () => {
        const at = await opened().place(key);
        const record = (await request(store().get(at))) as SealedRecord | undefined;
        return record && ((await opened().unseal(at, record)).value as T);
      }),
    set: (key, value) =>
      inOrder(async () => {
        const at = await opened().place(key);
        const record = await opened().seal(key, value);
        await write((target) => target.put(record, at));
      }),
    delete: (key) =>
      inOrder(async () => {
        const at = await opened().place(key);
        await write((target) => target.delete(at));
      }),
    entries: <T>(prefix: string) =>
      inOrder(async () => {
        const source = store();
        const [places, records] = await Promise.all([
          request(source.getAllKeys()),
          request(source.getAll()),
        ]);
        const all = await Promise.all(
          places.map(async (at, i) =>
            at === headerKey ? null : opened().unseal(String(at), records[i] as SealedRecord),
          ),
        );
        return all
          .filter((entry) => entry !== null && entry.name.startsWith(prefix))
          .map((entry): [string, T] => [entry!.name.slice(prefix.length), entry!.value as T]);
      }),
    // The header goes with the records. Clearing comes first and counts even if the rest fails.
    clear: () =>
      inOrder(async () => {
        await write((target) => target.clear());
        header = undefined;
        keys = null;
        unprotected = null;
        await reopened(() => removeDatabases([databaseName]));
      }),
    scrub: () => inOrder(() => reopened(() => moveDatabases([databaseName]))),
  };
  const vault: Vault = {
    state: () => (keys ? 'open' : header ? 'locked' : unprotected ? 'unprotected' : 'empty'),
    create: (passphrase, name) =>
      inOrder(async () => {
        const made = await createVault(passphrase, name);
        await write((target) => {
          target.clear();
          target.put(made.header, headerKey);
        });
        ({ header, keys } = made);
        unprotected = null;
      }),
    unlock: async (passphrase) => {
      if (!header) return false;
      keys = await openVault(header, passphrase);
      return keys !== null;
    },
    storeName: () => header?.storeName ?? unprotected?.storeName ?? null,
    unprotected: () => unprotected,
    storeKey: () => opened().storeKey,
  };
  return { kv, vault };
}

/** The pending wipe marker holds only a store name and a fixed notice, never message text. */
export const pendingWipe = {
  get(): PendingWipe | null {
    try {
      const value = localStorage.getItem(wipeKey);
      return value ? (JSON.parse(value) as PendingWipe) : null;
    } catch {
      return null;
    }
  },
  set(value: PendingWipe) {
    try {
      localStorage.setItem(wipeKey, JSON.stringify(value));
    } catch {
      // Without web storage the wipe still happened for local records.
    }
  },
  clear() {
    try {
      localStorage.removeItem(wipeKey);
    } catch {
      // Nothing to clear.
    }
  },
};
