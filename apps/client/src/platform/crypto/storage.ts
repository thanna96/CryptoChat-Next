import { pendingList, storeDatabases, type SeenRecord } from './helpers';

// Browser storage owned by the adapter: the replay record and the list of stores waiting to be
// deleted. Neither holds readable text or key material.

const pendingKey = 'cryptochat.crypto.pending-deletes';

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export type ReplayRecord = {
  get(key: string): Promise<SeenRecord | undefined>;
  put(record: SeenRecord): Promise<void>;
  close(): void;
};

export async function openReplayRecord(storeName: string): Promise<ReplayRecord> {
  const name = storeDatabases(storeName)[2] as string;
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => open.result.createObjectStore('seen', { keyPath: 'key' });
  const db = await result(open);
  // Let another page delete the database instead of blocking on this connection.
  db.onversionchange = () => db.close();
  const store = (mode: IDBTransactionMode) => db.transaction('seen', mode).objectStore('seen');
  return {
    get: async (key) => (await result(store('readonly').get(key))) as SeenRecord | undefined,
    put: async (record) => {
      const tx = db.transaction('seen', 'readwrite');
      tx.objectStore('seen').put(record);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Replay record failed'));
      });
    },
    close: () => db.close(),
  };
}

function readPending(): string | null {
  try {
    return globalThis.localStorage?.getItem(pendingKey) ?? null;
  } catch {
    return null;
  }
}

function writePending(list: string[]) {
  try {
    if (list.length === 0) globalThis.localStorage?.removeItem(pendingKey);
    else globalThis.localStorage?.setItem(pendingKey, JSON.stringify(list));
  } catch {
    // Without storage the caller still gets the refusal and can retry after reloading.
  }
}

export const pendingDeletes = {
  list: () => pendingList(readPending()),
  add: (storeName: string) => writePending(pendingList(readPending(), storeName)),
  remove: (storeName: string) => writePending(pendingList(readPending(), undefined, storeName)),
};

/**
 * Deletes every database of one store. Resolves `false` when another connection blocks the
 * deletion: the request stays queued in the browser and finishes once that connection closes.
 */
export async function deleteStore(storeName: string): Promise<boolean> {
  for (const name of storeDatabases(storeName)) {
    const done = await new Promise<boolean>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve(true);
      request.onerror = () => reject(request.error ?? new Error('Store deletion failed'));
      request.onblocked = () => resolve(false);
    });
    if (!done) return false;
  }
  return true;
}
