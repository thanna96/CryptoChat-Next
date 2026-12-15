import { chromium, webkit } from '@playwright/test';

const origin = 'http://127.0.0.1:4174/';

for (const [engine, persistent] of [
  [chromium, false],
  [webkit, true],
  [webkit, false],
]) {
  // Playwright creates and discards the temporary persistent profile.
  const browser = persistent ? null : await engine.launch();
  const context = browser ? await browser.newContext() : await engine.launchPersistentContext('');
  try {
    await context.route('**/*', (route) =>
      route.request().url().startsWith(origin) ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('[data-finished]').waitFor({ timeout: 20000 });
    const results = await page.locator('#matrix, #wire').allTextContents();
    console.log(
      engine.name(),
      context.browser().version(),
      persistent ? 'persistent' : 'ephemeral',
      results,
    );
    if (results.length !== 2 || results.some((label) => !label.startsWith('Opened '))) {
      process.exitCode = 1;
    }
  } finally {
    await context.close();
    await browser?.close();
  }
}
