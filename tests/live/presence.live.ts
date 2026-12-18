import type { Page } from '@playwright/test';
import { closeDialog, connect, expect, person, said, send, test } from './fixtures.ts';

// A message counts as read only once it is on screen in the open thread. Invented people and
// text against the real service and crypto adapter.

type Stored = {
  text: string | null;
  from: string;
  readAt?: number;
  status?: string;
  deadline?: number;
};

/** The live client's own message records in this profile, keyed by text. */
async function records(page: Page): Promise<Record<string, Stored>> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('cryptochat-live');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const store = db.transaction('records').objectStore('records');
    const keys = (await read(store.getAllKeys())) as string[];
    const values = (await read(db.transaction('records').objectStore('records').getAll())) as {
      text: string | null;
    }[];
    db.close();
    const out: Record<string, unknown> = {};
    keys.forEach((key, i) => {
      if (key.startsWith('msg:') && values[i]?.text) out[values[i].text!] = values[i];
    });
    return out as Record<string, Stored>;
  });
}

const note = (n: number) => `Synthetic thread note ${String(n).padStart(2, '0')}.`;
const WEEK = 7 * 24 * 3600;

test('a long thread opened at the bottom reads only what is on screen, offline reads included', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const total = 30;

  await test.step('Alice writes a long thread while a dialog covers Bob’s chat', async () => {
    await bob.page.getByRole('button', { name: 'Open settings' }).first().click();
    for (let n = 1; n <= total; n++) await send(alice.page, note(n));
    // Bob's browser receives and decrypts all of them in the background.
    await expect
      .poll(async () => Object.keys(await records(bob.page)).length, { timeout: 30_000 })
      .toBe(total);
    await expect(alice.page.getByText('Delivered', { exact: true }).last()).toBeVisible();
    const before = await records(bob.page);
    expect(Object.values(before).filter((m) => m.readAt !== undefined)).toEqual([]);
  });

  const opened =
    await test.step('closing the dialog shows the bottom of the thread only', async () => {
      const at = Math.floor(Date.now() / 1000);
      await closeDialog(bob.page);
      await expect(said(bob.page, note(total))).toBeInViewport();
      await expect
        .poll(async () => (await records(bob.page))[note(total)]?.readAt, { timeout: 20_000 })
        .toBeGreaterThanOrEqual(at);
      const seen = await records(bob.page);
      expect(seen[note(1)]?.readAt).toBeUndefined();
      expect(seen[note(2)]?.readAt).toBeUndefined();
      const counted = Object.values(seen).filter((m) => m.readAt !== undefined).length;
      expect(counted).toBeGreaterThan(0);
      expect(counted).toBeLessThan(total / 2);
      // Alice learns of the reads on screen only.
      await expect
        .poll(async () => (await records(alice.page))[note(total)]?.status, { timeout: 20_000 })
        .toBe('read');
      expect((await records(alice.page))[note(1)]?.status).toBe('delivered');
      return seen[note(total)]!.readAt!;
    });

  await test.step('scrolling to the top offline reads it then, and the read reaches Alice later', async () => {
    // Let time pass so the top read cannot share the opening second.
    await bob.page.waitForTimeout(2_100);
    await bob.context.setOffline(true);
    const log = bob.page.getByRole('log', { name: 'Conversation messages' });
    await log.evaluate((element) => (element.scrollTop = 0));
    await expect(said(bob.page, note(1))).toBeInViewport();
    await expect
      .poll(async () => (await records(bob.page))[note(1)]?.readAt, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(opened + 2);
    const offline = await records(bob.page);
    const topRead = offline[note(1)]!.readAt!;
    expect(offline[note(1)]!.deadline).toBe(topRead + WEEK);
    // A jump straight to the top skipped the middle, which was never on screen.
    expect(offline[note(15)]?.readAt).toBeUndefined();
    expect((await records(alice.page))[note(1)]?.status).toBe('delivered');

    await bob.context.setOffline(false);
    await expect
      .poll(async () => (await records(alice.page))[note(1)]?.status, { timeout: 60_000 })
      .toBe('read');
    // The shared deadline starts at the presentation, not at the reconnect.
    expect((await records(alice.page))[note(1)]?.deadline).toBe(topRead + WEEK);
    expect((await records(alice.page))[note(15)]?.status).toBe('delivered');
  });
});
