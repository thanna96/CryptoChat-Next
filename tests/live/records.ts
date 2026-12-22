import type { Page } from '@playwright/test';
import { openVault, type VaultHeader, type VaultKeys } from '../../apps/client/src/live/vault.ts';

// Reads the live client's encrypted records from outside the app, as someone with both the
// browser profile and the passphrase could. Tests only, with invented people and text.

export const passphrase = 'synthetic copper lantern river';

type Row = { key: string; iv: number[]; data: number[] };
type RawHeader = Omit<VaultHeader, 'salt' | 'iv' | 'wrapped'> & {
  salt: number[];
  iv: number[];
  wrapped: number[];
};

const opened = new Map<string, Promise<VaultKeys | null>>();

async function raw(page: Page) {
  return page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const names = (await indexedDB.databases()).map((d) => d.name);
    if (!names.includes('cryptochat-live')) return { header: null, rows: [], count: 0 };
    const db = await done(indexedDB.open('cryptochat-live'));
    const store = db.transaction('records').objectStore('records');
    const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
    db.close();
    const plain = (value: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, v instanceof Uint8Array ? Array.from(v) : v]),
      );
    const at = keys.indexOf('vault');
    return {
      header: at < 0 ? null : (plain(values[at]) as unknown),
      rows: keys
        .map((key, i) => ({ key: String(key), ...plain(values[i]) }))
        .filter((row) => row.key !== 'vault') as unknown[],
      count: keys.length,
    };
  });
}

const vaultKeys = (header: RawHeader) => {
  const id = JSON.stringify(header);
  let keys = opened.get(id);
  if (!keys) {
    const bytes = {
      salt: Uint8Array.from(header.salt),
      iv: Uint8Array.from(header.iv),
      wrapped: Uint8Array.from(header.wrapped),
    };
    keys = openVault({ ...header, ...bytes }, passphrase);
    opened.set(id, keys);
  }
  return keys;
};

/** Every record by name, decrypted, and how many entries the database holds. */
export async function records(page: Page) {
  const { header, rows, count } = await raw(page);
  const entries = new Map<string, unknown>();
  if (header) {
    const keys = await vaultKeys(header as RawHeader);
    if (!keys) throw new Error('The test passphrase does not open this profile.');
    for (const row of rows as Row[]) {
      const record = { iv: Uint8Array.from(row.iv), data: Uint8Array.from(row.data) };
      const { name, value } = await keys.unseal(row.key, record);
      entries.set(name, value);
    }
  }
  return { entries, count };
}

/** Puts one record in the profile, as another tab with the same keys would. */
export async function putRecord(page: Page, name: string, value: unknown) {
  const keys = await vaultKeys((await raw(page)).header as RawHeader);
  const record = await keys!.seal(name, value);
  await page.evaluate(
    async ({ key, iv, data }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('cryptochat-live');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction('records', 'readwrite');
      tx.objectStore('records').put({ iv: Uint8Array.from(iv), data: Uint8Array.from(data) }, key);
      await new Promise((resolve) => (tx.oncomplete = resolve));
      db.close();
    },
    { key: await keys!.place(name), iv: [...record.iv], data: [...record.data] },
  );
}

/** Message records by their text. */
export async function messagesByText<T>(page: Page): Promise<Record<string, T>> {
  const out: Record<string, T> = {};
  for (const [name, value] of (await records(page)).entries) {
    const text = (value as { text?: string | null } | null)?.text;
    if (name.startsWith('msg:') && text) out[text] = value as T;
  }
  return out;
}
