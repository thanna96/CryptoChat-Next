// A browser does not have to overwrite what a page deletes. Chromium keeps deleted and replaced
// records in its database files until it compacts them, and WebKit can keep some in its log. Both
// drop a database that is deleted as a whole. So the client moves each of its databases to a copy
// and back, which leaves only the records that still exist. `tests/live/leftovers.live.ts` reads the
// files of both browsers to check it.

import { copyOf } from './crypto/helpers';

type Table = {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[];
  keys: IDBValidKey[];
  values: unknown[];
};
type Contents = { version: number; tables: Table[] };

/** Two sets of empty databases. One of them is always there. */
const scratch = [
  ['cryptochat-scratch-1', 'cryptochat-scratch-2'],
  ['cryptochat-scratch-3', 'cryptochat-scratch-4'],
] as const;

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Local storage failed.'));
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(transaction.error ?? new Error('Local storage failed.'));
    transaction.oncomplete = () => resolve();
    transaction.onerror = failed;
    transaction.onabort = failed;
  });
}

/** Waits for connections that are closing, such as those of the page before this one. */
export const removeDatabase = (name: string) => done(indexedDB.deleteDatabase(name));

/** Removes a database and a copy that an interrupted move left. */
export async function removeDatabases(names: string[]) {
  for (const name of names) {
    await removeDatabase(copyOf(name));
    await removeDatabase(name);
  }
}

/** Everything in a database, or null when there is none of that name. */
async function contents(name: string): Promise<Contents | null> {
  const opening = indexedDB.open(name);
  let missing = false;
  opening.onupgradeneeded = () => {
    missing = true;
    opening.transaction?.abort();
  };
  let db: IDBDatabase;
  try {
    db = await done(opening);
  } catch (error) {
    if (missing) return null;
    throw error;
  }
  try {
    const names = Array.from(db.objectStoreNames);
    if (names.length === 0) return { version: db.version, tables: [] };
    const transaction = db.transaction(names, 'readonly');
    const tables = await Promise.all(
      names.map(async (table): Promise<Table> => {
        const store = transaction.objectStore(table);
        const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
        const indexes = Array.from(store.indexNames, (index) => {
          const { name, keyPath, unique, multiEntry } = store.index(index);
          return { name, keyPath, unique, multiEntry };
        });
        const { keyPath, autoIncrement } = store;
        return { name: table, keyPath, autoIncrement, indexes, keys, values };
      }),
    );
    return { version: db.version, tables };
  } finally {
    db.close();
  }
}

/** Puts a database in the place of whatever has that name, whole or not at all. */
async function replace(name: string, { version, tables }: Contents) {
  // Queued together, so nothing else can open the name in between.
  const deleting = done(indexedDB.deleteDatabase(name));
  const opening = indexedDB.open(name, version);
  opening.onupgradeneeded = () => {
    for (const { name: table, keyPath, autoIncrement, indexes, keys, values } of tables) {
      const store = opening.result.createObjectStore(table, { keyPath, autoIncrement });
      for (const { name: index, keyPath: path, ...options } of indexes)
        store.createIndex(index, path, options);
      values.forEach((value, i) =>
        keyPath === null ? store.put(value, keys[i]) : store.put(value),
      );
    }
  };
  const [db] = await Promise.all([done(opening), deleting]);
  try {
    const filled = tables.find((table) => table.values.length > 0);
    if (!filled) return;
    // The original goes next, so the browser has to have written this one to disk.
    const transaction = db.transaction(filled.name, 'readwrite', { durability: 'strict' });
    const store = transaction.objectStore(filled.name);
    if (filled.keyPath === null) store.put(filled.values[0], filled.keys[0]);
    else store.put(filled.values[0]);
    await committed(transaction);
  } finally {
    db.close();
  }
}

/**
 * Moves a database to a copy and back. A complete one exists at every moment, so a page that
 * closes half way loses nothing: the next move starts from whichever is there. Nothing may have
 * the database open. Fails only when the records are left in the copy alone. Then the database
 * must not be opened, because that would create an empty one.
 */
async function move(name: string) {
  const copy = copyOf(name);
  let kept = await contents(name);
  if (kept) {
    try {
      await replace(copy, kept);
    } catch {
      // No room for a copy. The database is untouched, and so are the old bytes.
      return;
    }
  } else {
    kept = await contents(copy);
    if (!kept) return;
  }
  const back = kept;
  await replace(name, back).catch(() => replace(name, back));
  await removeDatabase(copy).catch(() => undefined);
}

async function createEmpty(name: string) {
  await removeDatabase(name);
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore('scratch').put(1, 1);
  (await done(opening)).close();
}

/**
 * Runs work that deletes databases so that their bytes leave the files. When a page deletes a
 * database, Chromium compacts the part of its files that database was in, but before it has
 * written the deletion there. So two empty databases are deleted afterwards, which makes it go
 * over the same part again. They have to be older than what the work deletes, so each run leaves
 * two for the next one. Chromium compacts only while the page has a database open, so `work`
 * returns with one open.
 */
export async function scrubbed<T>(work: () => Promise<T>): Promise<T> {
  const [first, second] = scratch;
  const older = (await contents(second[0])) ? second : first;
  if (older === first && !(await contents(first[1])))
    for (const name of first) await createEmpty(name);
  for (const name of older === first ? second : first) await createEmpty(name);
  try {
    return await work();
  } finally {
    for (const name of older) await removeDatabase(name).catch(() => undefined);
  }
}

/** Leaves only the current records of these databases in the browser's files. */
export async function moveDatabases(names: string[]) {
  for (const name of names) await move(name);
}
