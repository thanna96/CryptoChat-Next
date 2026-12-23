import { readdirSync } from 'node:fs';
import { expect, test as base, type Locator, type Page } from '@playwright/test';

// Short windows such as 200% zoom on a 1280 × 512 laptop window. Only synthetic demo content.
const exported = new URL('../apps/client/dist/web/', import.meta.url);
const files = new Set(readdirSync(exported, { recursive: true, encoding: 'utf8' }));
const test = base.extend<{ localOnly: void }>({
  localOnly: [
    async ({ context, baseURL }, use) => {
      const unexpected: string[] = [];
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname.slice(1) || 'index.html';
        if (
          url.origin === baseURL &&
          !url.search &&
          !url.username &&
          !url.password &&
          request.method() === 'GET' &&
          files.has(path) &&
          ['document', 'image', 'script', 'stylesheet', 'font'].includes(request.resourceType())
        ) {
          return route.continue();
        }
        // Do not put payloads or URLs in failure logs.
        unexpected.push(request.method() + ' ' + request.resourceType());
        await route.abort();
      });
      await context.routeWebSocket(/.*/, async (socket) => {
        unexpected.push('WebSocket');
        await socket.close();
      });
      await use();
      expect(unexpected, 'Only static export requests are permitted').toEqual([]);
    },
    { auto: true },
  ],
});

const button = (p: Page, name: string | RegExp) =>
  p.getByRole('button', { name, exact: typeof name === 'string' });
const composer = (p: Page) => p.getByRole('textbox', { name: 'Message', exact: true });
const messages = (p: Page) => p.getByRole('log', { name: 'Conversation messages' });
const status = (p: Page) => p.getByText('Simulating offline');
const mayaRow = (p: Page) =>
  p.locator('#chat-list-rows').getByRole('button', { name: /^Maya Chen/ });

/** Height of the element left after clipping by the window and every scrolling ancestor. */
function visibleHeight(element: Element) {
  const box = element.getBoundingClientRect();
  let top = Math.max(box.top, 0);
  let bottom = Math.min(box.bottom, window.innerHeight);
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflowY === 'visible') continue;
    const clip = parent.getBoundingClientRect();
    top = Math.max(top, clip.top);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { visible: Math.max(0, bottom - top), height: box.height };
}

async function expectFullyVisible(target: Locator, label: string) {
  await expect
    .poll(async () => {
      const { visible, height } = await target.evaluate(visibleHeight);
      return height > 8 && visible >= height - 1 ? 'visible' : `${visible} of ${height}px`;
    }, label + ' is fully visible')
    .toBe('visible');
}

/** Checks the focused control and reports whether it is an inbox row. */
async function expectFocusVisible(page: Page) {
  const focused = page.locator(':focus');
  await expect(focused).toHaveCount(1);
  const [name, row] = await focused.evaluate((element) => [
    element.getAttribute('aria-label') ?? element.textContent ?? element.tagName,
    !!element.closest('#chat-list-rows'),
  ]);
  await expectFullyVisible(focused, 'Focused ' + String(name));
  return row === true;
}

async function simulateOffline(page: Page) {
  await button(page, 'Open settings').first().click();
  await page.getByRole('switch', { name: 'Simulate offline' }).click();
  await button(page, 'Close dialog').click();
  await expect(page.getByText('Simulating offline')).toBeVisible();
}

/** Approximates 200% text by doubling the rendered size of everything currently on screen. */
async function doubleText(page: Page) {
  await page.evaluate(() => {
    const fresh = [...document.querySelectorAll<HTMLElement>('#root *')].filter(
      (element) => !element.dataset.doubled,
    );
    const sizes = fresh.map((element) => getComputedStyle(element));
    const values = sizes.map((style) => [style.fontSize, style.lineHeight] as const);
    fresh.forEach((element, i) => {
      const [fontSize, lineHeight] = values[i]!;
      element.dataset.doubled = 'true';
      element.style.fontSize = parseFloat(fontSize) * 2 + 'px';
      if (lineHeight !== 'normal') element.style.lineHeight = parseFloat(lineHeight) * 2 + 'px';
    });
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
});

for (const size of [
  { width: 640, height: 256 },
  { width: 320, height: 256 },
  { width: 1100, height: 300 },
]) {
  test(`${size.width} × ${size.height} keeps rows, matches and the composer reachable offline`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await simulateOffline(page);

    // Every inbox row is fully visible once the keyboard reaches it.
    await page.keyboard.press('Control+k');
    await expect(page.getByRole('textbox', { name: 'Search chats' })).toBeFocused();
    const rows = await page.locator('#chat-list-rows [role="button"]').count();
    let reached = 0;
    for (let i = 0; i < rows + 8 && reached < rows; i += 1) {
      await page.keyboard.press('Tab');
      if (await expectFocusVisible(page)) reached += 1;
      await expectFullyVisible(status(page), 'Offline status');
    }
    expect(reached, 'Keyboard reached every inbox row').toBe(rows);
    expect(rows).toBeGreaterThan(4);

    await mayaRow(page).focus();
    await page.keyboard.press('Enter');
    const toggle = button(page, 'Search this chat');
    await toggle.focus();
    await page.keyboard.press('Enter');
    const search = page.getByRole('textbox', { name: 'Search this conversation' });
    await expect(search).toBeFocused();
    await search.fill('coffee');
    const match = messages(page).getByText('Deal! Coffee before we head out?');
    await expect(match).toHaveCount(1);
    await expect(messages(page).getByText('On my way now!')).toHaveCount(0);
    await expectFullyVisible(messages(page), 'Conversation log');
    await expectFullyVisible(match, 'Matching message');
    await expectFullyVisible(search, 'Conversation search');
    await expectFullyVisible(status(page), 'Offline status');
    await expectFullyVisible(button(page, 'Reconnect demo'), 'Reconnect');

    // Tab onward to the composer; each stop stays in view.
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Tab');
      await expectFocusVisible(page);
      if (await composer(page).evaluate((element) => element === document.activeElement)) break;
    }
    await expect(composer(page)).toBeFocused();
    await page.keyboard.type('Short screen sample');
    await page.keyboard.press('Enter');
    const sent = messages(page).getByText('Short screen sample');
    await expect(sent).toHaveCount(1);
    await expectFullyVisible(sent, 'Sent message');
    await expectFullyVisible(composer(page), 'Composer');
    await expectFullyVisible(status(page), 'Offline status');
    // The page itself never scrolls; only the panels below the status do.
    expect(
      await page.evaluate(() => [
        document.documentElement.scrollWidth,
        document.documentElement.scrollHeight,
      ]),
    ).toEqual([size.width, size.height]);
  });
}

test('doubled text at 640 × 256 keeps a matching message and the composer reachable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 640, height: 256 });
  await simulateOffline(page);
  await mayaRow(page).focus();
  await page.keyboard.press('Enter');
  await button(page, 'Search this chat').focus();
  await page.keyboard.press('Enter');
  const search = page.getByRole('textbox', { name: 'Search this conversation' });
  await search.fill('coffee');
  await doubleText(page);
  await search.focus();
  const match = messages(page).getByText('Deal! Coffee before we head out?');
  await expect(match).toHaveCSS('font-size', '32px');
  await expectFullyVisible(match, 'Matching message');
  await expectFullyVisible(status(page), 'Offline status');
  for (let i = 0; i < 8; i += 1) {
    await page.keyboard.press('Tab');
    await expectFocusVisible(page);
    if (await composer(page).evaluate((element) => element === document.activeElement)) break;
  }
  await expect(composer(page)).toBeFocused();
});

for (const size of [
  { width: 1366, height: 880 },
  { width: 390, height: 844 },
]) {
  test(`${size.width} × ${size.height} keeps fixed panels and a tall conversation`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await simulateOffline(page);
    if (size.width < 820) {
      const list = page.locator('#chat-list');
      expect(await list.evaluate((e) => e.scrollHeight <= e.clientHeight)).toBe(true);
      await mayaRow(page).click();
    }
    await button(page, 'Search this chat').click();
    await page.getByRole('textbox', { name: 'Search this conversation' }).fill('coffee');
    const thread = page.locator('#chat-thread');
    expect(await thread.evaluate((e) => e.scrollHeight <= e.clientHeight)).toBe(true);
    expect((await messages(page).boundingBox())!.height).toBeGreaterThan(400);
    await expectFullyVisible(
      messages(page).getByText('Deal! Coffee before we head out?'),
      'Matching message',
    );
    await expectFullyVisible(composer(page), 'Composer');
  });
}

test('zooming keeps the focused inbox row and draft visible', async ({ page }) => {
  const full = { width: 1280, height: 512 };
  const zoomed = { width: 640, height: 256 };
  await page.setViewportSize(full);
  await simulateOffline(page);
  const nora = page.locator('#chat-list-rows').getByRole('button', { name: /^Nora Ellis/ });
  await nora.focus();
  await page.setViewportSize(zoomed);
  await expect(nora).toBeFocused();
  await expectFullyVisible(nora, 'Focused inbox row after zoom');

  await page.setViewportSize(full);
  await expect(page.locator('#chat-thread')).toBeVisible();
  await nora.press('Enter');
  const draft = composer(page);
  await draft.fill('Sample 42');
  await expectFullyVisible(draft, 'Draft before zoom');
  await page.setViewportSize(zoomed);
  await expect(button(page, 'Back to chats')).toBeVisible();
  await expect(draft).toBeFocused();
  await expectFullyVisible(draft, 'Draft after zoom');
  await expectFullyVisible(status(page), 'Offline status');
});

test('zooming during a search keeps the match and search field together', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 512 });
  await simulateOffline(page);
  await mayaRow(page).press('Enter');
  await button(page, 'Search this chat').press('Enter');
  const search = page.getByRole('textbox', { name: 'Search this conversation' });
  await search.fill('coffee');
  const match = messages(page).getByText('Deal! Coffee before we head out?');
  await expectFullyVisible(match, 'Search result before zoom');
  await page.setViewportSize({ width: 640, height: 256 });
  await expect(button(page, 'Back to chats')).toBeVisible();
  await expect(search).toBeFocused();
  await expectFullyVisible(search, 'Search field after zoom');
  await expectFullyVisible(match, 'Search result after zoom');
  await page.keyboard.press('Escape');
  await expect(composer(page)).toBeFocused();
  await expectFullyVisible(composer(page), 'Draft after closing search');
});
