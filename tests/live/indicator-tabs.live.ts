import type { Page } from '@playwright/test';
import { connect, expect, person, said, send, test } from './fixtures.ts';

// Read indicators switched off in one tab, a read made offline in another tab of the same
// profile whose stored setting is stale, then a reconnect (#13). Invented people and text.
//
// One profile runs one active tab, so the second tab can act only after the first closes. The
// stale setting is made by writing the old value back into the profile's store before the
// second tab takes over, as a lost or late write would leave it.

type Stored = { text: string | null; readAt?: number; status?: string; deadline?: number };

async function store(page: Page, write?: { key: string; value: unknown }) {
  return page.evaluate(async (change) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('cryptochat-live');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    if (change)
      await done(
        db.transaction('records', 'readwrite').objectStore('records').put(change.value, change.key),
      );
    const keys = (await done(
      db.transaction('records').objectStore('records').getAllKeys(),
    )) as string[];
    const values = (await done(db.transaction('records').objectStore('records').getAll())) as {
      text?: string | null;
    }[];
    db.close();
    const messages: Record<string, unknown> = {};
    let prefs: unknown;
    keys.forEach((key, i) => {
      if (key === 'prefs') prefs = values[i];
      if (key.startsWith('msg:') && values[i]?.text) messages[values[i].text!] = values[i];
    });
    return { messages, prefs } as {
      messages: Record<string, Stored>;
      prefs: { readIndicators: boolean } | undefined;
    };
  }, write);
}

const WEEK = 7 * 24 * 3600;
const first = 'Synthetic note read in a stale tab.';
const later = 'Synthetic note read after indicators are back on.';

test('a stale tab reading offline reconciles expiry without disclosing the read', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const tabA = bob.page;
  const tabB = await bob.context.newPage();
  await tabB.goto(live.url + '/');
  await expect(tabB.getByText('CryptoChat is open in another tab')).toBeVisible();

  try {
    await test.step('tab A turns read indicators off and keeps its settings open', async () => {
      await tabA.getByRole('button', { name: 'Open settings' }).first().click();
      const toggle = tabA.getByLabel('Read indicators');
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      await expect.poll(async () => (await store(tabA)).prefs?.readIndicators).toBe(false);
    });

    await test.step('a message arrives in the background and is not read', async () => {
      await send(alice.page, first);
      await expect
        .poll(async () => (await store(tabB)).messages[first]?.text, { timeout: 30_000 })
        .toBe(first);
      expect((await store(tabB)).messages[first]?.readAt).toBeUndefined();
      await expect(alice.page.getByText('Delivered', { exact: true }).last()).toBeVisible();
    });

    const readAt =
      await test.step('tab B, with a stale setting, takes over offline and reads it', async () => {
        // Tab B's stored setting still says indicators are on.
        expect(
          (await store(tabB, { key: 'prefs', value: { readIndicators: true } })).prefs,
        ).toEqual({
          readIndicators: true,
        });
        await bob.context.setOffline(true);
        await tabA.close();
        await expect(tabB.getByRole('button', { name: 'New chat' }).first()).toBeVisible({
          timeout: 30_000,
        });
        await expect(said(tabB, first)).toBeInViewport();
        await expect
          .poll(async () => (await store(tabB)).messages[first]?.readAt, { timeout: 20_000 })
          .toBeGreaterThan(0);
        return (await store(tabB)).messages[first]!.readAt!;
      });

    await test.step('the reconnect reconciles the expiry and discloses no read', async () => {
      await bob.context.setOffline(false);
      // Alice's copy moves to the reader's deadline: the read was reported at its own time.
      await expect
        .poll(async () => (await store(alice.page)).messages[first]?.deadline, { timeout: 60_000 })
        .toBe(readAt + WEEK);
      expect((await store(alice.page)).messages[first]?.status).toBe('delivered');
      await expect(alice.page.getByText('Read', { exact: true })).toHaveCount(0);
    });

    await test.step('turning indicators back on does not backfill the hidden read', async () => {
      // A tab that started offline cannot open encrypted chat and does not try again by itself
      // (reported separately), so it is reloaded now that the service answers.
      await tabB.reload();
      await expect(tabB.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
      await expect(tabB.getByText('Encrypted chat is unavailable', { exact: false })).toHaveCount(
        0,
      );
      await tabB.getByRole('button', { name: 'Open settings' }).first().click();
      const toggle = tabB.getByLabel('Read indicators');
      // The stale tab may still show "on"; end with the service holding "on" either way.
      if (await toggle.isChecked()) {
        await toggle.click();
        await expect(toggle).not.toBeChecked();
      }
      await toggle.click();
      await expect(toggle).toBeChecked();
      await tabB.getByRole('button', { name: 'Close dialog' }).click();
      // Past the skew margin, a new read shows, and the old one still does not.
      await live.advance(400);
      await send(alice.page, later);
      await expect(said(tabB, later)).toBeVisible();
      await expect
        .poll(async () => (await store(alice.page)).messages[later]?.status, { timeout: 30_000 })
        .toBe('read');
      expect((await store(alice.page)).messages[first]?.status).toBe('delivered');
    });
  } finally {
    await live.setOffset(0);
  }
});
