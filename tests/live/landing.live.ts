import AxeBuilder from '@axe-core/playwright';
import { answerPassphrase, expect, person, signUp, test } from './fixtures.ts';
import { passphrase } from './records.ts';

// What a signed-out visitor sees, and that it never stands between a person and their browser.
const headline = 'Chats that don’t stick around.';

test('a visitor reads the page, picks a way in and can come back', async ({
  browser,
  live,
  profiles,
}) => {
  const visitor = await person(browser, live, profiles, 'visitor');
  const { page } = visitor;
  const elsewhere: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== live.url) elsewhere.push(request.url());
  });
  await page.goto(live.url + '/');
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  // No bar about the build. The limits stay in the page itself.
  await expect(page.getByText('Local development build', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Its security is unproven.', { exact: false })).toBeVisible();
  const levels = await page
    .getByRole('heading')
    .evaluateAll((all) =>
      all.map((h) => Number(h.getAttribute('aria-level') ?? h.tagName.slice(1))),
    );
  levels.forEach((level, i) => expect(level - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1));

  // Top bar and hero both lead into the flow, by keyboard as well.
  for (const [name, title] of [
    ['Sign in', 'Welcome back'],
    ['Sign up', 'Create your account'],
  ] as const) {
    const buttons = page.getByRole('button', { name, exact: true });
    expect(await buttons.count()).toBeGreaterThanOrEqual(2);
    for (const index of [0, 1]) {
      await buttons.nth(index).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
      await expect(page.getByLabel('Email address')).toBeVisible();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible();
    }
  }
  expect(elsewhere).toEqual([]);
});

test('sign up and sign in ask for their own mail and either code works', async ({
  browser,
  live,
  profiles,
}) => {
  const p = await person(browser, live, profiles, 'mail');
  await signUp(p, live);
  const newest = async () => {
    const { messages } = (await (await fetch(live.url + '/dev/mail.json')).json()) as {
      messages: { to: string; purpose: string }[];
    };
    return messages.find((m) => m.to === p.email)?.purpose;
  };
  expect(await newest()).toBe('sign-up');

  // The same address through the other door: the screen says nothing about the account.
  const other = await person(browser, live, profiles, 'other');
  await other.page.goto(live.url + '/');
  await other.page.getByRole('button', { name: 'Sign up', exact: true }).first().click();
  await other.page.getByRole('button', { name: 'I already have an account' }).click();
  await other.page.getByLabel('Email address').fill(p.email);
  await other.page.getByRole('button', { name: 'Send code' }).click();
  await expect(other.page.getByLabel('Sign-in code')).toBeVisible();
  await expect.poll(newest).toBe('sign-in');
});

test('a browser that is set up opens on the unlock screen, not the landing page', async ({
  browser,
  live,
  profiles,
}) => {
  const p = await person(browser, live, profiles, 'setup', { passphrase: 'by hand' });
  await answerPassphrase(p.page);
  await signUp(p, live);
  const again = await p.context.newPage();
  await p.page.close();
  await again.goto(live.url + '/');
  await expect(again.getByRole('heading', { name: 'CryptoChat is locked' })).toBeVisible();
  await expect(again.getByText(headline)).toHaveCount(0);
  await again.getByLabel('Passphrase', { exact: true }).fill(passphrase);
  await again.getByRole('button', { name: 'Unlock' }).click();
  await expect(again.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
  await expect(again.getByText(headline)).toHaveCount(0);
});

for (const [width, height] of [
  [320, 640],
  [390, 844],
  [640, 360],
  [1280, 860],
] as const) {
  test(`the page fits ${width} by ${height} and passes the accessibility check`, async ({
    browser,
    live,
    profiles,
  }, info) => {
    const { page } = await person(browser, live, profiles, 'layout');
    await page.setViewportSize({ width, height });
    await page.goto(live.url + '/');
    await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible();
    // Nothing is cut off or needs sideways scrolling, down to the last link.
    const wide = await page.evaluate(() =>
      [...document.querySelectorAll('#root *')]
        .filter((e) => {
          const box = e.getBoundingClientRect();
          return box.width > 0 && (box.right > innerWidth + 1 || box.left < -1);
        })
        .map((e) => e.textContent?.slice(0, 40)),
    );
    expect(wide).toEqual([]);
    await page.getByRole('link', { name: 'Privacy notes' }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('link', { name: 'Privacy notes' })).toBeInViewport();
    // Judge the picture once its messages have arrived, not halfway through the fade.
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Use dark mode' }).click();
      expect((await new AxeBuilder({ page }).analyze()).violations, theme).toEqual([]);
      await page.getByRole('heading', { level: 1 }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`landing-${width}-${theme}.png`) });
    }
    await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
    await expect(page.getByLabel('Email address')).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations, 'dark sign-in').toEqual([]);
    await page.screenshot({ path: info.outputPath(`sign-in-${width}-dark.png`) });
    await page.getByRole('button', { name: 'Use light mode' }).click();
    expect((await new AxeBuilder({ page }).analyze()).violations, 'light sign-in').toEqual([]);
    await page.screenshot({ path: info.outputPath(`sign-in-${width}-light.png`) });
  });
}
