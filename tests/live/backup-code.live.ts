import { answerPassphrase, expect, openSignIn, person, signUp, test } from './fixtures.ts';

// A stranger who knows an address can burn its codes. Its owner still gets in, through the real
// interface and service.
test('someone whose codes were used up signs in with the backup code', async ({
  browser,
  live,
  profiles,
}) => {
  const owner = await person(browser, live, profiles, 'owner');
  await signUp(owner, live);
  const post = (path: string, body: object) =>
    fetch(live.url + '/api' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: owner.email, ...body }),
    });
  const newest = async () => {
    const { messages } = (await (await fetch(live.url + '/dev/mail.json')).json()) as {
      messages: { to: string; code: string; backup?: string }[];
    };
    return messages.find((message) => message.to === owner.email)!;
  };
  await post('/auth/code', {});
  const { code } = await newest();
  for (let guess = 0; guess < 5; guess += 1)
    await post('/auth/verify', { code: String((Number(code) + 1 + guess) % 1e6).padStart(6, '0') });
  await post('/auth/code', {});
  const { backup } = await newest();
  expect(backup).toMatch(/^\d{4}( \d{4}){4}$/);

  // The owner arrives in another browser once no more codes are sent. The test service has no such
  // limit, so its answer is given here.
  const again = await browser.newContext();
  profiles.push(again);
  const page = await again.newPage();
  await answerPassphrase(page);
  await page.route('**/api/auth/code', (route) =>
    route.fulfill({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'rate_limited', message: 'Too many codes.' } }),
    }),
  );
  await page.goto(live.url + '/');
  await openSignIn(page);
  await page.getByLabel('Email address').fill(owner.email);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('No new code was sent', { exact: false })).toBeVisible();
  await page.getByLabel('Sign-in code').fill(backup!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(
    page.getByRole('heading', { name: 'Replace your other installation?' }),
  ).toBeVisible();
});
