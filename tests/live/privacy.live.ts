import type { Page, Request } from '@playwright/test';
import {
  closeDialog,
  connect,
  expect,
  openContacts,
  person,
  requestAndEnterCode,
  said,
  send,
  test,
  type LiveService,
  type Person,
} from './fixtures.ts';
import { records as storedRecords } from './records.ts';

// Privacy controls in the real interface against the real service: what sign-out, account
// deletion, blocking and reporting leave in each browser profile, and what the other person sees.
// Every phrase is synthetic and unique to the run.

const phrase = (label: string) => `Synthetic ${label} ${Math.random().toString(36).slice(2, 10)}`;

type Inspection = {
  databases: string[];
  /** Every IndexedDB record of every database, as searchable text. */
  records: string;
  appRecords: number;
  local: Record<string, string | null>;
  session: Record<string, string | null>;
  caches: string[];
  title: string;
  url: string;
};

/** Reads everything this origin keeps in the browser profile. */
async function inspect(page: Page): Promise<Inspection & { opened: string }> {
  // `records` is what the profile holds as it is. `opened` is what the passphrase reveals.
  const opened = JSON.stringify([...(await storedRecords(page)).entries]);
  const found = await page.evaluate(async () => {
    const result = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const text = (value: unknown) =>
      JSON.stringify(value, (_, v) =>
        v instanceof ArrayBuffer || ArrayBuffer.isView(v)
          ? new TextDecoder().decode(v instanceof ArrayBuffer ? v : new Uint8Array(v.buffer))
          : v,
      );
    const databases = (await indexedDB.databases()).map((d) => d.name ?? '').sort();
    const records: string[] = [];
    let appRecords = 0;
    for (const name of databases) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      for (const store of Array.from(db.objectStoreNames)) {
        const all = await result(db.transaction(store).objectStore(store).getAll());
        const keys = await result(db.transaction(store).objectStore(store).getAllKeys());
        if (name === 'cryptochat-live') appRecords += all.length;
        records.push(name + '/' + store + ' ' + text(keys) + ' ' + text(all));
      }
      db.close();
    }
    const dump = (storage: Storage) =>
      Object.fromEntries(Object.keys(storage).map((key) => [key, storage.getItem(key)]));
    return {
      databases,
      records: records.join('\n'),
      appRecords,
      local: dump(localStorage),
      session: dump(sessionStorage),
      caches: 'caches' in self ? await caches.keys() : [],
      title: document.title,
      url: location.href,
    };
  });
  return { ...found, opened };
}

/** The crypto SDK's databases and the adapter's replay record for any store. */
const cryptoStores = (inspection: Inspection) =>
  inspection.databases.filter((name) => name.includes('::'));

function expectClean(inspection: Inspection, secrets: string[]) {
  expect(cryptoStores(inspection)).toEqual([]);
  expect(inspection.appRecords).toBe(0);
  expect(inspection.caches).toEqual([]);
  // No pending wipe or deletion is left behind once the wipe completed.
  expect(
    Object.keys(inspection.local).filter(
      (key) => key.includes('wipe') || key.includes('pending-deletes'),
    ),
  ).toEqual([]);
  const everything = JSON.stringify(inspection);
  for (const secret of secrets) expect(everything).not.toContain(secret);
}

/** Records console output, page errors and Notification use in every page of a profile. */
async function watch(p: Person) {
  const lines: string[] = [];
  await p.context.addInitScript(() => {
    const record = globalThis as unknown as { __notifications: unknown[] };
    record.__notifications = [];
    if ('Notification' in globalThis) {
      const Original = globalThis.Notification;
      const Watched = function (this: unknown, ...args: unknown[]) {
        record.__notifications.push(args);
        return new (Original as unknown as new (...a: unknown[]) => unknown)(...args);
      } as unknown as typeof Notification;
      Object.defineProperty(Watched, 'permission', { get: () => Original.permission });
      Watched.requestPermission = (...args: Parameters<typeof Notification.requestPermission>) => {
        record.__notifications.push(['requestPermission']);
        return Original.requestPermission(...args);
      };
      globalThis.Notification = Watched;
    }
  });
  const attach = (page: Page) => {
    page.on('console', (message) => lines.push(message.text()));
    page.on('pageerror', (error) => lines.push(String(error)));
  };
  attach(p.page);
  p.context.on('page', attach);
  return {
    lines,
    notifications: (page: Page) =>
      page.evaluate(
        () => (globalThis as unknown as { __notifications: unknown[] }).__notifications.length,
      ),
  };
}

async function codesFor(live: LiveService) {
  const response = await fetch(live.url + '/dev/mail.json');
  return ((await response.json()) as { messages: { code: string }[] }).messages.map((m) => m.code);
}

function expectNoSecrets(text: string, secrets: string[], codes: string[]) {
  for (const secret of secrets) expect(text).not.toContain(secret);
  for (const code of codes) expect(text).not.toMatch(new RegExp(`\\b${code}\\b`));
}

async function openSettings(page: Page) {
  await page.getByRole('button', { name: 'Open settings' }).first().click();
}

test('account deletion clears the browser and the service and the address starts afresh', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  const watched = [await watch(alice), await watch(bob)];
  await connect(alice, bob, live);
  const words = phrase('deletion phrase');
  await send(alice.page, words);
  await expect(said(bob.page, words)).toBeVisible();
  const reply = phrase('deletion reply');
  await send(bob.page, reply);
  await expect(said(alice.page, reply)).toBeVisible();
  for (const p of [alice, bob]) expect(await p.page.title()).not.toContain(words);
  // Bob's profile holds the text, readable only with his passphrase.
  const held = await inspect(bob.page);
  expect(held.opened).toContain(words);
  for (const secret of [words, reply, bob.name, alice.name])
    expect(JSON.stringify([held.databases, held.records, held.local])).not.toContain(secret);

  // Cancelling changes nothing.
  await openSettings(bob.page);
  await bob.page.getByRole('button', { name: 'Delete account' }).click();
  await expect(
    bob.page.getByText('copies they saved outside CryptoChat stay', { exact: false }),
  ).toBeVisible();
  await expect(
    bob.page.getByText(`Nobody, you included, can register @${bob.name}`, { exact: false }),
  ).toBeVisible();
  await bob.page.getByRole('button', { name: 'Keep account' }).click();
  await closeDialog(bob.page);
  await expect(said(bob.page, words)).toBeVisible();

  await openSettings(bob.page);
  await bob.page.getByRole('button', { name: 'Delete account' }).click();
  await bob.page.getByRole('button', { name: 'Delete account permanently' }).click();
  await expect(bob.page.getByText('Your account was deleted.', { exact: false })).toBeVisible();
  await expect(bob.page.getByLabel('Email address')).toBeVisible();
  // The reload after the wipe removes the crypto store before anything opens it again.
  await expect.poll(async () => cryptoStores(await inspect(bob.page))).toEqual([]);
  expectClean(await inspect(bob.page), [words, bob.email, bob.name]);

  // Alice's app drops the conversation and both copies when it syncs. She cannot reach Bob.
  await expect(alice.page.getByText(words)).toHaveCount(0);
  await expect(alice.page.getByText(reply)).toHaveCount(0);
  await expect(alice.page.getByRole('button', { name: new RegExp('^' + bob.name) })).toHaveCount(0);
  await expect
    .poll(async () => {
      const { opened } = await inspect(alice.page);
      return opened.includes(words) || opened.includes(reply);
    })
    .toBe(false);
  await openContacts(alice.page);
  await expect(alice.page.getByText('No contacts yet.')).toBeVisible();
  const box = alice.page.getByLabel('Username to add');
  await box.fill(bob.name);
  await expect(box).toHaveValue(bob.name);
  await alice.page.getByRole('button', { name: 'Send contact request' }).click();
  await expect(alice.page.getByText('No one has that exact username.')).toBeVisible();
  await closeDialog(alice.page);

  // The same address signs in to a new, empty account. The old username is held and answers as
  // taken, so a different one is needed.
  await requestAndEnterCode(bob, live);
  await bob.page.getByLabel('Username').fill(bob.name);
  await bob.page.getByRole('button', { name: 'Create account' }).click();
  await expect(bob.page.getByText('That username is taken. Pick another.')).toBeVisible();
  await bob.page.getByLabel('Username').fill('new' + bob.name.slice(3));
  await bob.page.getByRole('button', { name: 'Create account' }).click();
  await expect(bob.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
  await expect(bob.page.getByText(words)).toHaveCount(0);
  await expect(bob.page.getByRole('button', { name: new RegExp('^' + alice.name) })).toHaveCount(0);

  const codes = await codesFor(live);
  for (const [i, p] of [alice, bob].entries()) {
    expectNoSecrets(watched[i]!.lines.join('\n'), [words, p.email], codes);
    expect(await watched[i]!.notifications(p.page)).toBe(0);
    expect(p.page.url()).not.toContain('example.invalid');
  }
});

test('sign-out completes its wipe even when the tab closes mid-way', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  const watched = await watch(bob);
  await connect(alice, bob, live);
  const words = phrase('sign-out phrase');
  await send(alice.page, words);
  await expect(said(bob.page, words)).toBeVisible();
  const before = await inspect(bob.page);
  expect(cryptoStores(before).length).toBeGreaterThan(0);

  // Close the tab as soon as the service has retired the installation, before the reload.
  await openSettings(bob.page);
  const loggedOut = bob.page.waitForResponse((r) => r.url().endsWith('/api/logout'));
  await bob.page.getByRole('button', { name: 'Sign out' }).click();
  expect((await loggedOut).status()).toBe(204);
  await bob.page.close();

  // The next page load in the profile finishes the job: back at sign-in, nothing left.
  const next = await bob.context.newPage();
  await next.goto(live.url + '/');
  await expect(next.getByLabel('Email address')).toBeVisible();
  await expect.poll(async () => cryptoStores(await inspect(next))).toEqual([]);
  expectClean(await inspect(next), [words, bob.email]);

  // Alice keeps her own copy until its deadline. The chat is locked until Bob verifies a new
  // installation, so the thread shows the verification prompt instead of the history.
  await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
  expect((await inspect(alice.page)).opened).toContain(words);
  expectNoSecrets(watched.lines.join('\n'), [words, bob.email], await codesFor(live));
});

test('a block clears the blocker’s history for good and sends no report', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const reports: Request[] = [];
  bob.page.on('request', (r) => {
    if (r.url().includes('/report')) reports.push(r);
  });
  const before = phrase('before the block');
  await send(alice.page, before);
  await expect(said(bob.page, before)).toBeVisible();

  await bob.page.getByRole('button', { name: 'Chat options' }).click();
  await expect(
    bob.page.getByText('Copies they already have expire on their own schedule.', { exact: false }),
  ).toBeVisible();
  await bob.page.getByRole('button', { name: `Block @${alice.name}` }).click();
  await expect(bob.page.getByText('Blocked. They are not told.')).toBeVisible();
  await closeDialog(bob.page);
  await expect(bob.page.getByText(`You blocked @${alice.name}`)).toBeVisible();
  // Bob's thread and store hold nothing from before. Alice's copy follows its own deadline.
  await expect(bob.page.getByText(before)).toHaveCount(0);
  expect((await inspect(bob.page)).opened).not.toContain(before);
  // Alice keeps her copy until its deadline. Her locked chat looks like an unverified one.
  await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
  expect((await inspect(alice.page)).opened).toContain(before);

  // Alice cannot send, and asking again does not reach Bob as a new request.
  await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);
  await openContacts(alice.page);
  await alice.page.getByLabel('Username to add').fill(bob.name);
  await alice.page.getByRole('button', { name: 'Send contact request' }).click();
  await closeDialog(alice.page);
  await openContacts(bob.page);
  await expect(bob.page.getByRole('button', { name: `Accept @${alice.name}` })).toHaveCount(0);
  await expect(bob.page.getByRole('button', { name: `Unblock @${alice.name}` })).toBeVisible();

  // A reload keeps the history gone.
  await bob.page.reload();
  await expect(bob.page.getByText(`You blocked @${alice.name}`)).toBeVisible();
  await expect(bob.page.getByText(before)).toHaveCount(0);

  // Unblocking restores the verified contact without a request and without the old message.
  await bob.page.getByRole('button', { name: 'Chat details' }).click();
  await bob.page.getByRole('button', { name: `Unblock @${alice.name}` }).click();
  await expect(bob.page.getByText('Unblocked.')).toBeVisible();
  await closeDialog(bob.page);
  await expect(bob.page.getByLabel('Message', { exact: true })).toBeVisible();
  await expect(bob.page.getByText(before)).toHaveCount(0);
  const after = phrase('after the unblock');
  await send(alice.page, after);
  await expect(said(bob.page, after)).toBeVisible();
  await expect(bob.page.getByText(before)).toHaveCount(0);
  expect(reports).toEqual([]);
});

test('a report shows its whole content first and sends only the account and a reason', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const words = phrase('report phrase');
  await send(alice.page, words);
  await expect(said(bob.page, words)).toBeVisible();
  const sent: { url: string; body: string | null }[] = [];
  bob.page.on('request', (r) => {
    if (r.method() !== 'GET') sent.push({ url: r.url(), body: r.postData() });
  });

  // Cancelling at the reason or at the preview sends nothing.
  await bob.page.getByRole('button', { name: 'Chat options' }).click();
  await bob.page.getByRole('button', { name: `Report @${alice.name}` }).click();
  await bob.page.getByRole('button', { name: 'Cancel report' }).click();
  await bob.page.getByRole('button', { name: `Report @${alice.name}` }).click();
  await bob.page.getByRole('button', { name: 'Report for spam' }).click();
  const preview = bob.page.getByLabel('Report preview');
  await expect(preview).toContainText(`Account: @${alice.name}`);
  await expect(preview).toContainText('Reason: Spam');
  await expect(preview).not.toContainText(words);
  await expect(
    bob.page.getByText('Only this account and reason are sent.', { exact: false }),
  ).toBeVisible();
  await bob.page.getByRole('button', { name: 'Cancel report' }).click();
  expect(sent.filter((r) => r.url.includes('/report'))).toEqual([]);

  // Confirming sends exactly the reason, to the conversation's report path.
  await bob.page.getByRole('button', { name: `Report @${alice.name}` }).click();
  await bob.page.getByRole('button', { name: 'Report for harassment' }).click();
  const reported = bob.page.waitForResponse((r) => r.url().endsWith('/report'));
  await bob.page.getByRole('button', { name: 'Send report' }).click();
  expect((await reported).status()).toBe(204);
  await expect(bob.page.getByText('Report sent.')).toBeVisible();
  const report = sent.filter((r) => r.url.includes('/report'));
  expect(report).toHaveLength(1);
  expect(JSON.parse(report[0]!.body!)).toEqual({ reason: 'harassment' });
  expect(report[0]!.url).toMatch(/\/api\/contacts\/[0-9a-f-]{36}\/report$/);
  // Nothing else Bob sent in the meantime carries the phrase.
  for (const request of sent) expect(request.body ?? '').not.toContain(words);
  // Reporting is separate from blocking: the chat stays open.
  await closeDialog(bob.page);
  await expect(bob.page.getByLabel('Message', { exact: true })).toBeVisible();
});
