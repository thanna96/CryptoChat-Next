import type { Kv, PendingWipe } from '../live/kv';

const databaseName = 'cryptochat-live';
const storeName = 'records';
const wipeKey = 'cryptochat-live-wipe';

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(new Error('Local storage failed.'));
  });
}

/** One IndexedDB object store holding the live client's records for this browser profile. */
export async function openKv(): Promise<Kv> {
  if (typeof indexedDB === 'undefined') throw new Error('Local storage is not available.');
  const opening = indexedDB.open(databaseName, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(storeName);
  const db = await request(opening);
  const store = (mode: IDBTransactionMode) =>
    db.transaction(storeName, mode, { durability: 'strict' }).objectStore(storeName);
  /**
   * A write counts only once its transaction has committed. A request can succeed in a
   * transaction that a reload or a closing tab then aborts, which would lose an outbox entry the
   * person already saw as queued.
   */
  const write = (operation: (target: IDBObjectStore) => IDBRequest) =>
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
  return {
    get: async <T>(key: string) => (await request(store('readonly').get(key))) as T | undefined,
    set: (key, value) => write((target) => target.put(value, key)),
    delete: (key) => write((target) => target.delete(key)),
    entries: async <T>(prefix: string) => {
      const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
      const source = store('readonly');
      const [keys, values] = await Promise.all([
        request(source.getAllKeys(range)),
        request(source.getAll(range)),
      ]);
      return keys.map((key, i): [string, T] => [String(key).slice(prefix.length), values[i] as T]);
    },
    clear: () => write((target) => target.clear()),
  };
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
