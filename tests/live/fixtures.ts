import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  test as base,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { passphrase } from './records.ts';

const root = join(import.meta.dirname, '..', '..');

export type LiveService = {
  url: string;
  /** Sets the service clock offset in seconds. 0 restores the system time. */
  setOffset(seconds: number): Promise<number>;
  /** Moves the service clock forward. Returns the new service time in seconds. */
  advance(seconds: number): Promise<number>;
  /** Stops the service and starts it again on the same port, database and clock. */
  restart(): Promise<void>;
};

/** One disposable cluster and service per worker, serving the live web export. */
export const test = base.extend<{ profiles: BrowserContext[] }, { live: LiveService }>({
  // eslint-disable-next-line no-empty-pattern
  profiles: async ({}, use) => {
    const contexts: BrowserContext[] = [];
    await use(contexts);
    for (const context of contexts) await context.close().catch(() => undefined);
  },
  live: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const child: ChildProcess = spawn(
        process.execPath,
        [join(root, 'tests/live/server.mjs'), join(root, 'apps/client/dist/live')],
        { cwd: root, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env } },
      );
      const lines = createInterface({ input: child.stdout! });
      const url = await new Promise<string>((resolve, reject) => {
        child.once('exit', (code) => reject(new Error('The live service exited with ' + code)));
        lines.once('line', (line) => resolve((JSON.parse(line) as { url: string }).url));
      });
      const advance = async (seconds: number) => {
        const response = await fetch(url + '/dev/clock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ advance: seconds }),
        });
        return ((await response.json()) as { now: number }).now;
      };
      const setOffset = async (offset: number) => {
        const response = await fetch(url + '/dev/clock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ offset }),
        });
        return ((await response.json()) as { now: number }).now;
      };
      const restart = async () => {
        const restarted = new Promise<void>((resolve) =>
          lines.once('line', (line) => {
            if ('restarted' in JSON.parse(line)) resolve();
          }),
        );
        child.stdin!.write('restart\n');
        await restarted;
      };
      await use({ url, advance, setOffset, restart });
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    },
    { scope: 'worker' },
  ],
});

export { expect };

export type Person = {
  name: string;
  email: string;
  context: BrowserContext;
  page: Page;
};

/**
 * Chooses or enters the passphrase whenever the app asks, so a journey about something else can
 * reload freely. `vault.live.ts` checks these screens themselves.
 */
export async function answerPassphrase(page: Page) {
  await page.addLocatorHandler(
    page.getByRole('heading', { name: 'Protect this browser' }),
    async () => {
      await page.getByLabel('New passphrase').fill(passphrase);
      await page.getByLabel('Repeat the passphrase').fill(passphrase);
      await page.getByRole('button', { name: 'Continue' }).click();
    },
  );
  await page.addLocatorHandler(
    page.getByRole('heading', { name: 'CryptoChat is locked' }),
    async () => {
      await page.getByLabel('Passphrase', { exact: true }).fill(passphrase);
      await page.getByRole('button', { name: 'Unlock' }).click();
    },
  );
}

const suffix = () => Math.random().toString(36).slice(2, 7);

/** A synthetic person in an isolated browser profile. */
export async function person(
  browser: Browser,
  live: LiveService,
  profiles: BrowserContext[],
  label: string,
  options: { passphrase?: 'by hand'; directory?: string } = {},
) {
  const name = `${label}_${suffix()}`;
  // A directory keeps the profile's files where the test can read them.
  const context = options.directory
    ? await browser.browserType().launchPersistentContext(options.directory)
    : await browser.newContext();
  profiles.push(context);
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === live.url ? route.continue() : route.abort(),
  );
  if (options.passphrase !== 'by hand')
    context.on('page', (opened) => void answerPassphrase(opened));
  const page = await context.newPage();
  return { name, email: `${name}@example.invalid`, context, page } satisfies Person;
}

/** Reads the newest code for an address from the development mail page. */
export async function codeFromMailPage(context: BrowserContext, live: LiveService, email: string) {
  const mail = await context.newPage();
  await mail.goto(live.url + '/dev/mail');
  const code = (await mail
    .locator('tr', { has: mail.locator('td', { hasText: email }) })
    .first()
    .locator('.code')
    .textContent())!.trim();
  await mail.close();
  return code;
}

/** From the landing page, or from the sign-in card a signed-out browser may already show. */
export async function openSignIn(page: Page, start: 'Sign in' | 'Sign up' = 'Sign in') {
  const email = page.getByLabel('Email address');
  const button = page.getByRole('button', { name: start, exact: true }).first();
  await expect(email.or(button).first()).toBeVisible();
  if (!(await email.isVisible())) await button.click();
  await expect(email).toBeVisible();
}

/** Signs in with an emailed code and stops at the next sign-in step. */
export async function requestAndEnterCode(p: Person, live: LiveService, page = p.page) {
  await page.goto(live.url + '/');
  await openSignIn(page);
  await page.getByLabel('Email address').fill(p.email);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByLabel('Sign-in code')).toBeVisible();
  await page.getByLabel('Sign-in code').fill(await codeFromMailPage(page.context(), live, p.email));
  await page.getByRole('button', { name: 'Sign in' }).click();
}

export async function signUp(p: Person, live: LiveService) {
  const { page } = p;
  await page.goto(live.url + '/');
  await openSignIn(page, 'Sign up');
  await page.getByLabel('Email address').fill(p.email);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByLabel('Sign-up code')).toBeVisible();
  await page.getByLabel('Sign-up code').fill(await codeFromMailPage(page.context(), live, p.email));
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Username').fill(p.name);
  await p.page.getByRole('button', { name: 'Create account' }).click();
  await expect(p.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
}

export async function openContacts(page: Page) {
  await page.getByRole('button', { name: 'New chat' }).first().click();
  await expect(page.getByLabel('Username to add')).toBeVisible();
}

export async function closeDialog(page: Page) {
  await page.getByRole('button', { name: 'Close dialog' }).click();
}

export async function openChat(page: Page, username: string) {
  await openContacts(page);
  await page.getByRole('button', { name: `Open chat with @${username}` }).click();
}

/** Both people compare the same emoji and confirm. `left` starts, `right` accepts. */
export async function verifyEachOther(left: Person, right: Person) {
  await left.page.getByRole('button', { name: `Start verification with @${right.name}` }).click();
  await right.page
    .getByRole('button', { name: `Accept verification from @${left.name}` })
    .first()
    .click();
  const leftEmoji = left.page.getByLabel('Emoji to compare');
  const rightEmoji = right.page.getByLabel('Emoji to compare');
  await expect(leftEmoji).toBeVisible();
  await expect(rightEmoji).toBeVisible();
  const shown = (await leftEmoji.innerText()).trim();
  expect(shown.length).toBeGreaterThan(0);
  expect((await rightEmoji.innerText()).trim()).toBe(shown);
  await left.page.getByRole('button', { name: 'They match' }).click();
  await right.page.getByRole('button', { name: 'They match' }).click();
  for (const p of [left, right]) {
    await expect(p.page.getByText('You have verified each other.')).toBeVisible();
    await closeDialog(p.page);
  }
}

/** A message in the open conversation, not the chat list preview. */
export function said(page: Page, text: string) {
  return page.getByRole('log', { name: 'Conversation messages' }).getByText(text, { exact: false });
}

export async function send(page: Page, text: string) {
  const box = page.getByLabel('Message', { exact: true });
  await box.fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}

/** Both sign up, one adds the other, the other accepts, both verify and open the chat. */
export async function connect(left: Person, right: Person, live: LiveService) {
  await signUp(left, live);
  await signUp(right, live);
  await openContacts(left.page);
  await left.page.getByLabel('Username to add').fill(right.name);
  await left.page.getByRole('button', { name: 'Send contact request' }).click();
  await expect(left.page.getByText(`Request sent to @${right.name}.`)).toBeVisible();
  await closeDialog(left.page);
  await openContacts(right.page);
  await right.page.getByRole('button', { name: `Accept @${left.name}` }).click();
  await right.page.getByRole('button', { name: `Open chat with @${left.name}` }).click();
  await openChat(left.page, right.name);
  await verifyEachOther(left, right);
}
