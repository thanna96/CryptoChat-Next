import type { Page } from '@playwright/test';
import {
  codeFromMailPage,
  openSignIn,
  connect,
  expect,
  person,
  said,
  send,
  signUp,
  test,
  type Person,
} from './fixtures.ts';
import { passphrase } from './records.ts';

// The passphrase that protects a browser profile, through the real screens. Invented people.

const lockedHeading = (page: Page) => page.getByRole('heading', { name: 'CryptoChat is locked' });
const field = (page: Page) => page.getByLabel('Passphrase', { exact: true });

async function unlock(page: Page, text: string) {
  await field(page).fill(text);
  await page.getByRole('button', { name: 'Unlock' }).click();
}

/** Every byte this origin keeps in IndexedDB and web storage, as text. */
async function everything(page: Page) {
  return page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const bytes = (v: unknown) =>
      v instanceof ArrayBuffer
        ? new Uint8Array(v)
        : ArrayBuffer.isView(v)
          ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
          : null;
    const text = (value: unknown) =>
      JSON.stringify(value, (_, v) => {
        const raw = bytes(v);
        if (raw) return new TextDecoder().decode(raw);
        // The SDK keeps some values as lists of bytes.
        if (Array.isArray(v) && v.length > 8 && v.every((n) => Number.isInteger(n) && n < 256))
          return new TextDecoder().decode(Uint8Array.from(v as number[]));
        return v;
      });
    const out: Record<string, string> = { local: JSON.stringify({ ...localStorage }) };
    for (const { name } of await indexedDB.databases()) {
      const db = await done(indexedDB.open(name!));
      for (const store of Array.from(db.objectStoreNames)) {
        const source = db.transaction(store).objectStore(store);
        const [keys, values] = await Promise.all([
          done(source.getAllKeys()),
          done(source.getAll()),
        ]);
        out[name + '/' + store] = text([keys, values]);
      }
      db.close();
    }
    return out;
  });
}

/** Empty databases that `platform/databases.ts` keeps for its next run. */
const isScratch = (name: string) => name.startsWith('cryptochat-scratch-');

async function signUpByHand(p: Person, live: Parameters<typeof signUp>[1]) {
  const { page } = p;
  await page.goto(live.url + '/');
  await openSignIn(page, 'Sign up');
  await page.getByLabel('Email address').fill(p.email);
  await page.getByRole('button', { name: 'Send code' }).click();
  await page.getByLabel('Sign-up code').fill(await codeFromMailPage(p.context, live, p.email));
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Username').fill(p.name);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Protect this browser' })).toBeVisible();
}

test('a browser is set up only with a passphrase, opens only with it and can start over', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice', { passphrase: 'by hand' });
  const { page } = alice;
  const sent: string[] = [];
  page.on('request', (r) => sent.push(r.url() + ' ' + (r.postData() ?? '')));
  await signUpByHand(alice, live);

  const first = page.getByLabel('New passphrase');
  const second = page.getByLabel('Repeat the passphrase');
  const go = page.getByRole('button', { name: 'Continue' });
  await expect(first).toHaveAttribute('type', 'password');
  await first.fill('too short');
  await second.fill('too short');
  await go.click();
  await expect(page.getByRole('alert')).toContainText('at least 12 characters');
  await first.fill(passphrase);
  await second.fill(passphrase + 'x');
  await go.click();
  await expect(page.getByRole('alert')).toHaveText('The two passphrases are different.');
  // Nothing was enrolled yet.
  expect(sent.some((line) => line.includes('/api/installations'))).toBe(false);
  await second.fill(passphrase);
  await go.click();
  await expect(page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();

  // A reload locks. Nothing is asked of the service until it opens.
  // The old page may still poll until the new one takes over, so count from there.
  let reloaded = -1;
  page.once('framenavigated', () => (reloaded = sent.length));
  await page.reload();
  expect(reloaded).toBeGreaterThan(0);
  await expect(lockedHeading(page)).toBeVisible();
  await expect(page.getByText(alice.name)).toHaveCount(0);
  await unlock(page, 'synthetic wrong guess');
  await expect(page.getByRole('alert')).toHaveText('That passphrase is not right.');
  expect(sent.slice(reloaded).filter((line) => line.includes('/api/'))).toEqual([]);
  await unlock(page, passphrase);
  await expect(page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();

  await page.getByRole('button', { name: 'Open settings' }).first().click();
  await page.getByRole('button', { name: 'Lock now' }).click();
  await expect(lockedHeading(page)).toBeVisible();
  expect(sent.join('\n')).not.toContain(passphrase);
  expect(Object.values(await everything(page)).join('\n')).not.toContain(passphrase);

  // Forgetting it removes everything and leads back to sign-in. Keeping changes nothing.
  await page.getByRole('button', { name: 'Forgot the passphrase?' }).click();
  await page.getByRole('button', { name: 'Keep them' }).click();
  await page.getByRole('button', { name: 'Forgot the passphrase?' }).click();
  // The page reloads itself, because only a fresh one can delete the SDK's store.
  const fresh = page.waitForEvent('load');
  await page.getByRole('button', { name: 'Remove them and start over' }).click();
  await fresh;
  await expect(page.getByText('were removed. Sign in again', { exact: false })).toBeVisible();
  await expect
    .poll(async () => Object.keys(await everything(page)).filter((name) => !isScratch(name)))
    .toEqual(['local', 'cryptochat-live/records']);
  expect((await everything(page))['cryptochat-live/records']).toBe('[[],[]]');
});

test('a copied profile shows no text, names or identities without the passphrase', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const words = 'Synthetic violet harbour note.';
  await send(alice.page, words);
  await expect(said(bob.page, words)).toBeVisible();
  await alice.page.getByLabel('Message', { exact: true }).fill('Synthetic unsent draft.');
  await alice.page.waitForTimeout(500);

  for (const p of [alice, bob]) {
    const kept = await everything(p.page);
    // The SDK's databases are there and in use.
    expect(Object.keys(kept).some((name) => name.includes('::matrix-sdk-crypto/'))).toBe(true);
    for (const [name, text] of Object.entries(kept)) {
      for (const secret of [words, 'unsent draft', alice.name, bob.name, p.email])
        expect(text, name).not.toContain(secret);
      // Every value the SDK stores is sealed. Its fixed row names, such as `account`, are not.
      if (name.includes('::matrix-sdk-crypto/'))
        for (const marker of ['pickle', 'master_key', 'user_signing', 'ed25519:', 'curve25519:'])
          expect(text, name).not.toContain(marker);
    }
  }

  // Unlocked again, both the messages and the crypto sessions still work.
  for (const p of [alice, bob]) await p.page.reload();
  for (const [p, other] of [
    [alice, bob],
    [bob, alice],
  ] as const)
    await p.page
      .getByRole('button', { name: new RegExp('^' + other.name) })
      .first()
      .click();
  await expect(said(bob.page, words)).toBeVisible();
  await expect(alice.page.getByLabel('Message', { exact: true })).toHaveValue(
    'Synthetic unsent draft.',
  );
  await send(bob.page, 'Synthetic reply after unlocking.');
  await expect(said(alice.page, 'Synthetic reply after unlocking.')).toBeVisible();
});

test('fifteen idle minutes lock the app, and use keeps it open', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice', { passphrase: 'by hand' });
  const { page } = alice;
  await signUpByHand(alice, live);
  await page.getByLabel('New passphrase').fill(passphrase);
  await page.getByLabel('Repeat the passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Continue' }).click();
  const ready = page.getByRole('button', { name: 'New chat' }).first();
  await expect(ready).toBeVisible();
  await page.clock.install();
  await page.reload();
  await unlock(page, passphrase);
  await expect(ready).toBeVisible();
  await page.clock.fastForward('14:00');
  await page.keyboard.press('Shift');
  await page.clock.fastForward('14:00');
  await expect(ready).toBeVisible();
  await page.clock.fastForward('01:30');
  await expect(lockedHeading(page)).toBeVisible();
});

test('records an earlier build left readable are removed at the next start', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const { page } = alice;
  await page.goto(live.url + '/dev/mail');
  await page.evaluate(async () => {
    const open = indexedDB.open('cryptochat-live', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('records');
    await new Promise((resolve) => (open.onsuccess = resolve));
    const tx = open.result.transaction('records', 'readwrite');
    const records = tx.objectStore('records');
    records.put({ session: 'synthetic-old-session', storeName: 'cryptochat-old' }, 'account');
    records.put({ id: 'm1', text: 'Synthetic readable note.' }, 'msg:m1');
    await new Promise((resolve) => (tx.oncomplete = resolve));
    open.result.close();
  });
  await page.goto(live.url + '/');
  await expect(page.getByText('without encryption', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Email address')).toBeVisible();
  expect((await everything(page))['cryptochat-live/records']).toBe('[[],[]]');
});
