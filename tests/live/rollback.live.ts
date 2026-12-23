import type { Page } from '@playwright/test';
import { connect, expect, person, said, send, test, type Person } from './fixtures.ts';

// A restored older copy of a browser profile, through the real interface and service. The copy
// is every IndexedDB database of the origin, taken and put back from the development mail page
// on the same origin while the app is not loaded, as copying a closed profile would.

const slot = 'test-profile-copy';

async function copyStorage(page: Page) {
  return page.evaluate(async (snapshot) => {
    const request = <T>(r: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const copy: Record<
      string,
      { store: string; inline: boolean; keys: unknown[]; values: unknown[] }[]
    > = {};
    for (const { name } of await indexedDB.databases()) {
      // The app keeps empty scratch databases and replaces them on every load.
      if (!name || name === snapshot || name.startsWith('cryptochat-scratch-')) continue;
      const db = await request(indexedDB.open(name));
      copy[name] = [];
      for (const store of Array.from(db.objectStoreNames)) {
        const source = db.transaction(store).objectStore(store);
        copy[name].push({
          store,
          inline: source.keyPath !== null,
          keys: await request(source.getAllKeys()),
          values: await request(source.getAll()),
        });
      }
      db.close();
    }
    const opening = indexedDB.open(snapshot, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('copy');
    const db = await request(opening);
    const tx = db.transaction('copy', 'readwrite');
    tx.objectStore('copy').put(copy, 'all');
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
    return Object.keys(copy).sort();
  }, slot);
}

async function putStorageBack(page: Page) {
  return page.evaluate(async (snapshot) => {
    const request = <T>(r: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const db = await request(indexedDB.open(snapshot, 1));
    const copy = (await request(db.transaction('copy').objectStore('copy').get('all'))) as Record<
      string,
      { store: string; inline: boolean; keys: IDBValidKey[]; values: unknown[] }[]
    >;
    db.close();
    for (const [name, stores] of Object.entries(copy)) {
      const target = await request(indexedDB.open(name));
      for (const { store, inline, keys, values } of stores) {
        const tx = target.transaction(store, 'readwrite');
        const objects = tx.objectStore(store);
        objects.clear();
        values.forEach((value, i) => (inline ? objects.put(value) : objects.put(value, keys[i])));
        await new Promise((resolve) => (tx.oncomplete = resolve));
      }
      target.close();
    }
    return Object.keys(copy).sort();
  }, slot);
}

async function openWith(p: Person, other: Person) {
  await p.page
    .getByRole('button', { name: new RegExp('^' + other.name) })
    .first()
    .click();
}

test('a restored older copy of a browser profile is signed out before it decrypts anything', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note before the copy.');
  await expect(said(bob.page, 'Synthetic note before the copy.')).toHaveCount(1);

  // Copy Alice's storage while the app is closed, then carry on.
  await alice.page.goto(live.url + '/dev/mail');
  const copied = await copyStorage(alice.page);
  expect(copied.some((name) => name.endsWith('::matrix-sdk-crypto'))).toBe(true);
  expect(copied.some((name) => name.endsWith('::cryptochat-guard'))).toBe(true);
  expect(copied).toContain('cryptochat-live');
  await alice.page.goto(live.url + '/');
  await openWith(alice, bob);
  await send(bob.page, 'Synthetic reply after the copy.');
  await expect(said(alice.page, 'Synthetic reply after the copy.')).toHaveCount(1);
  await send(alice.page, 'Synthetic note after the copy.');
  await expect(said(bob.page, 'Synthetic note after the copy.')).toHaveCount(1);

  // Put the older copy back and open the app.
  await alice.page.goto(live.url + '/dev/mail');
  await putStorageBack(alice.page);
  let shownOld = false;
  await alice.page.exposeFunction('sawOld', () => {
    shownOld = true;
  });
  await alice.page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.body?.innerText.includes('Synthetic note before the copy.'))
        void (window as unknown as { sawOld(): void }).sawOld();
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const decrypts: string[] = [];
  alice.page.on('request', (r) => {
    if (r.url().includes('/api/') && !r.url().endsWith('/api/me')) decrypts.push(r.url());
  });
  await alice.page.goto(live.url + '/');
  await expect(alice.page.getByText('older than what CryptoChat last saw')).toBeVisible();
  await expect(alice.page.getByLabel('Email address')).toBeVisible();
  expect(shownOld).toBe(false);
  // The older copy made one call, the check, and nothing else before it was refused. The wipe
  // that follows only signs out.
  expect(decrypts.filter((url) => !url.endsWith('/api/logout'))).toEqual([]);

  // Bob can no longer message Alice until she enrolls again and both verify.
  await expect(bob.page.getByRole('button', { name: 'Send message' })).toHaveCount(0);
});
