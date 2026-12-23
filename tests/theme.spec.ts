import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// Dark mode in the demo build. Only synthetic demo content.
const background = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const light = 'rgb(243, 246, 249)';
const dark = 'rgb(11, 21, 34)';
const scan = async (page: Page) =>
  expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);

test('everyone starts light, and dark mode is a choice that lasts', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  expect(await background(page)).toBe(light);

  await page.getByRole('button', { name: 'Use dark mode' }).click();
  expect(await background(page)).toBe(dark);
  expect(await page.evaluate(() => ({ ...localStorage }))).toEqual({ 'cryptochat.theme': 'dark' });

  // The theme is set before the app's own script runs, so no light frame comes first.
  await page.route('**/entry-*.js', (route) => route.abort());
  await page.reload();
  expect(await background(page)).toBe(dark);
  await page.unroute('**/entry-*.js');
  await page.reload();

  await page.getByRole('button', { name: 'Use light mode' }).click();
  expect(await background(page)).toBe(light);
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
});

test('settings hold the same switch on a small screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open settings' }).click();
  const choice = page.getByRole('switch', { name: 'Dark mode' });
  await expect(choice).not.toBeChecked();
  await choice.click();
  await expect(choice).toBeChecked();
  expect(await background(page)).toBe(dark);
  await scan(page);
});

test('dark chats, a failed message and every dialog pass the accessibility check', async ({
  page,
}, info) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Use dark mode' }).click();
  await expect(page.getByRole('log')).toBeVisible();
  await scan(page);
  await page.screenshot({ path: info.outputPath('chat-dark.png') });
  await page.getByRole('button', { name: /Failed to send/ }).click();
  await expect(page.getByRole('button', { name: 'Failed · Retry message' })).toBeVisible();
  await scan(page);
  await page.screenshot({ path: info.outputPath('failed-dark.png') });
  for (const name of ['Contacts', 'Open settings', 'Chat options']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await scan(page);
    await page.screenshot({ path: info.outputPath(`${name.replace(' ', '-')}-dark.png`) });
    await page.getByRole('button', { name: 'Close dialog' }).click();
  }
  await page.getByRole('button', { name: 'Use light mode' }).click();
  await page.screenshot({ path: info.outputPath('chat-light.png') });
});

test('no demo notice is left, and the profile still says it is a demo', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/nothing is sent|local demo/i)).toHaveCount(0);
  await page.getByRole('button', { name: 'Open settings' }).click();
  await expect(page.getByText(/nothing is sent|local demo/i)).toHaveCount(0);
  await expect(page.getByText('@alex · Demo profile')).toBeVisible();
});
