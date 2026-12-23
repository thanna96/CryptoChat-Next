import { copyOf, pendingList, storeDatabases, type OlmPosition, type SentRecord } from './helpers';

// Browser storage owned by the adapter: the guard database and the list of stores waiting to be
// deleted. Neither holds readable text or key material.

const pendingKey = 'cryptochat.crypto.pending-deletes';

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export type Guard = {
  /** The last committed value of the crypto state counter. Starts at 0. */
  readonly generation: number;
  /** The last chain index produced under this ratchet key, and the bytes sent at this index. */
  sent(position: OlmPosition): Promise<SentRecord>;
  /** The message ID under which this installation decrypted an Olm message, if it did. */
  received(key: string): Promise<string | undefined>;
  /** The digest of the identity key this installation verified for a contact, if it did. */
  verified(contact: string): Promise<string | undefined>;
  /**
   * Records Olm positions or a verified key and advances the counter in one transaction that
   * resolves only once it has committed, with strict durability where the browser supports it.
   */
  advance(change: {
    sent?: { position: OlmPosition; digest: string }[];
    received?: { key: string; messageId: string };
    /** `digest: null` forgets the key. */
    verified?: { contact: string; digest: string | null };
  }): Promise<number>;
  close(): void;
};

/**
 * The adapter's own database next to the SDK's: the crypto state counter that the service
 * compares on every call, the last chain index sent under each ratchet key, the Olm messages
 * received and a digest of each contact's verified identity key. It holds no text and no key
 * material.
 */
export async function openGuard(storeName: string): Promise<Guard> {
  const name = storeDatabases(storeName)[2] as string;
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    for (const store of ['meta', 'sent', 'received']) open.result.createObjectStore(store);
  };
  const db = await result(open);
  // Let another page delete the database instead of blocking on this connection.
  db.onversionchange = () => db.close();
  const read = <T>(store: string, key: string) =>
    result(db.transaction(store, 'readonly').objectStore(store).get(key)) as Promise<T | undefined>;
  let generation = (await read<number>('meta', 'generation')) ?? 0;
  return {
    get generation() {
      return generation;
    },
    sent: async ({ ratchetKey, index }) => ({
      last: await read<number>('sent', ratchetKey),
      digest: await read<string>('sent', ratchetKey + '|' + index),
    }),
    received: (key) => read<string>('received', key),
    verified: (contact) => read<string>('meta', 'verified:' + contact),
    advance: async (change) => {
      const next = generation + 1;
      const tx = db.transaction(['meta', 'sent', 'received'], 'readwrite', {
        durability: 'strict',
      });
      for (const { position, digest } of change.sent ?? []) {
        const sent = tx.objectStore('sent');
        sent.put(digest, position.ratchetKey + '|' + position.index);
        const last = sent.get(position.ratchetKey);
        last.onsuccess = () => {
          if (typeof last.result !== 'number' || last.result < position.index) {
            sent.put(position.index, position.ratchetKey);
          }
        };
      }
      if (change.received) {
        tx.objectStore('received').put(change.received.messageId, change.received.key);
      }
      if (change.verified) {
        const { contact, digest } = change.verified;
        if (digest === null) tx.objectStore('meta').delete('verified:' + contact);
        else tx.objectStore('meta').put(digest, 'verified:' + contact);
      }
      tx.objectStore('meta').put(next, 'generation');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Guard record failed'));
      });
      generation = next;
      return next;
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
  for (const name of storeDatabases(storeName).flatMap((name) => [copyOf(name), name])) {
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
