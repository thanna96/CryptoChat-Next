import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { connect, expect, openChat, person, said, send, test } from './fixtures.ts';

// Deleted and replaced records must leave the browser's own files, not only its databases. This
// notes a few bytes of every stored value while the app runs and looks for them in the files of
// the profile afterwards. Everything stored is encrypted, so the bytes are random and any match is
// the value itself.

const DAY = 24 * 3600;

/** Pieces of every value the app and the SDK keep, by database. */
async function stored(page: Page): Promise<Map<string, string[]>> {
  const found = await page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const hex = (bytes: ArrayLike<number>) =>
      Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const values: string[][] = [];
    const pieces = (bytes: Uint8Array) =>
      [0.3, 0.6].map((part) => {
        const at = Math.floor((bytes.length - 20) * part);
        return hex(bytes.subarray(at, at + 20));
      });
    const visit = (value: unknown) => {
      if (value instanceof Uint8Array && value.length >= 24) values.push(pieces(value));
      else if (typeof value === 'string' && /^[A-Za-z0-9+/=]{26,}$/.test(value))
        values.push(pieces(new TextEncoder().encode(value)));
      else if (Array.isArray(value) && value.length > 100 && value.every(Number.isInteger)) {
        // The SDK's wrapped store key is a list of numbers. Chromium and WebKit write one apart.
        const part = value.slice(100, 112) as number[];
        const small = (n: number) => (n < 64 ? [n * 2] : [((n * 2) & 127) | 128, (n * 2) >> 7]);
        const wide = (n: number) => [n & 255, (n >> 8) & 255, 0, 0];
        values.push([
          hex(part.flatMap((n) => [0x49, ...small(n)])),
          hex(part.flatMap((n, i) => [...wide(100 + i), 5, ...wide(n)])),
        ]);
      } else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    for (const { name } of await indexedDB.databases()) {
      const db = await done(indexedDB.open(name!));
      for (const table of Array.from(db.objectStoreNames))
        (await done(db.transaction(table).objectStore(table).getAll())).forEach(visit);
      db.close();
    }
    return values;
  });
  return new Map(found.map((value) => [value.join(), value]));
}

function files(directory: string): Buffer[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return files(path);
    if (!entry.isFile()) return [];
    try {
      return [readFileSync(path)];
    } catch {
      // The browser removed it meanwhile.
      return [];
    }
  });
}

/** How many of these values are in the profile's files. */
function present(directory: string, values: Iterable<string[]>) {
  const contents = files(directory);
  const has = (piece: string) => contents.some((file) => file.includes(Buffer.from(piece, 'hex')));
  return [...values].filter((value) => value.some(has)).length;
}

test('deleted and replaced records leave the files of the browser profile', async ({
  browser,
  live,
  profiles,
}) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptochat-leftovers-'));
  try {
    const alice = await person(browser, live, profiles, 'alice', { directory });
    const bob = await person(browser, live, profiles, 'bob');
    const seen = new Map<string, string[]>();
    const note = async () => {
      const now = await stored(alice.page);
      for (const [key, value] of now) seen.set(key, value);
      return now;
    };
    const replaced = (now: Map<string, string[]>) =>
      [...seen].filter(([key]) => !now.has(key)).map(([, value]) => value);

    await connect(alice, bob, live);
    await note();
    for (let i = 0; i < 4; i += 1) {
      await send(alice.page, `Synthetic note ${i}.`);
      await expect(said(bob.page, `Synthetic note ${i}.`)).toHaveCount(1);
      await note();
      await send(bob.page, `Synthetic reply ${i}.`);
      await expect(said(alice.page, `Synthetic reply ${i}.`)).toHaveCount(1);
      await note();
    }

    // The current records have to be found, or the search itself would prove nothing.
    const early = replaced(await note());
    expect(early.length).toBeGreaterThan(20);
    await alice.page.reload();
    await openChat(alice.page, bob.name);
    await expect(said(alice.page, 'Synthetic reply 3.')).toHaveCount(1);
    await expect.poll(() => present(directory, early), { timeout: 15_000 }).toBe(0);
    let current = await note();
    await expect
      .poll(() => present(directory, current.values()) / current.size)
      .toBeGreaterThan(0.9);

    // Expired messages go while the app stays open.
    const messages = new Map(current);
    await live.advance(8 * DAY);
    // The client learns the time when its waiting call ends.
    await expect(said(alice.page, 'Synthetic')).toHaveCount(0, { timeout: 40_000 });
    await expect
      .poll(async () => {
        current = await note();
        return [...messages.keys()].filter((key) => !current.has(key)).length;
      })
      .toBeGreaterThanOrEqual(8);
    const expired = [...messages].filter(([key]) => !current.has(key)).map(([, value]) => value);
    await expect.poll(() => present(directory, expired), { timeout: 15_000 }).toBe(0);

    // The next start removes everything that was old when it began, the SDK's earlier state too.
    const old = replaced(await note());
    await alice.page.reload();
    await openChat(alice.page, bob.name);
    await expect.poll(() => present(directory, old), { timeout: 15_000 }).toBe(0);

    // Signing out leaves nothing, the wrapped keys included.
    await note();
    await alice.page.getByRole('button', { name: 'Open settings' }).first().click();
    await alice.page.getByRole('button', { name: 'Sign out' }).click();
    await expect(alice.page.getByLabel('Email address')).toBeVisible();
    await expect.poll(() => present(directory, seen.values()), { timeout: 15_000 }).toBe(0);
  } finally {
    await live.setOffset(0);
    for (const context of profiles) await context.close().catch(() => undefined);
    rmSync(directory, { recursive: true, force: true });
  }
});
