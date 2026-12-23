import { readFileSync, readdirSync } from 'node:fs';
import { expect, test as base, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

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
const openContact = (p: Page, name: string) =>
  button(p, new RegExp('^' + name + ' (?!@)'))
    .first()
    .click();
const dialog = (p: Page) => p.getByRole('dialog');
const sample = 'Synthetic check 842 — café 🌿';
const settings = (p: Page) => button(p, 'Open settings').click();
const closeDialog = (p: Page) => button(p, 'Close dialog').click();

async function simulateOfflineByKeyboard(page: Page) {
  await button(page, 'Open settings').press('Enter');
  await page.getByRole('switch', { name: 'Simulate offline' }).press('Space');
  await page.keyboard.press('Escape');
}

// Load the reader only in the test browser, outside the client bundle.
const readerModule = new URL(import.meta.resolve('@guidepup/virtual-screen-reader/browser.js'));
const readerUrl = 'data:text/javascript;base64,' + readFileSync(readerModule).toString('base64');

async function spokenPhrases(page: Page) {
  return page.evaluate(async (url) => {
    const { virtual } = (await import(url)) as typeof import('@guidepup/virtual-screen-reader');
    await virtual.start({ container: document.body });
    try {
      for (let i = 0; i < 180; i += 1) {
        // A modal cycles back to its first element after the last one.
        if (/^end of (document|dialog,)/.test(await virtual.lastSpokenPhrase())) {
          return await virtual.spokenPhraseLog();
        }
        await virtual.next();
      }
      throw new Error('Screen reader did not reach the end of the demo');
    } finally {
      await virtual.stop();
    }
  }, readerUrl);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
});

test('a keyboard journey opens a chat, searches and restores focus', async ({ page }) => {
  await page.keyboard.press('Control+k');
  const filter = page.getByRole('textbox', { name: 'Search chats' });
  await expect(filter).toBeFocused();
  await filter.fill('nora');
  await expect(button(page, /^Marcus Reed/)).toHaveCount(0);
  const nora = button(page, /^Nora Ellis .*On my way/);
  await nora.focus();
  await page.keyboard.press('Enter');
  await expect(composer(page)).toBeFocused();
  await expect(messages(page).getByText('On my way now!')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(filter).toHaveValue('');
  await expect(composer(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(nora).toBeFocused();
  await button(page, 'Search this chat').click();
  const search = page.getByRole('textbox', { name: 'Search this conversation' });
  await expect(search).toBeFocused();
  await search.fill('booth');
  await expect(messages(page).getByText('On my way now!')).toHaveCount(0);
  await button(page, 'Close search').click();
  await expect(messages(page).getByText('On my way now!')).toBeVisible();
});

test('a pending search focus cannot interrupt the next keyboard action', async ({ page }) => {
  const trigger = button(page, 'Search this chat');
  const close = button(page, 'Close search');
  await trigger.focus();
  // Keep the opening animation frame pending while the user moves on to Close.
  await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
  await trigger.press('Enter');
  await close.focus();
  await page.clock.runFor(32);
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(trigger).toBeFocused();
});

const compactViewport = { width: 390, height: 800 };

test('shrinking the default split view follows a draft only after interaction', async ({
  page,
}) => {
  await page.setViewportSize(compactViewport);
  await expect(page.getByRole('textbox', { name: 'Search chats' })).toBeVisible();
  await expect(composer(page)).toHaveCount(0);

  await page.setViewportSize({ width: 1366, height: 880 });
  const draft = composer(page);
  await draft.fill('Sample 41');
  await draft.press('ArrowLeft');
  await page.setViewportSize(compactViewport);
  await expect(button(page, 'Back to chats')).toBeVisible();
  await expect(draft).toBeFocused();
  await page.keyboard.type('2');
  await expect(draft).toHaveValue('Sample 421');
});

test('the default conversation keeps its search across compact resize', async ({ page }) => {
  await button(page, 'Search this chat').press('Enter');
  const search = page.getByRole('textbox', { name: 'Search this conversation' });
  await expect(search).toBeFocused();
  await search.fill('coffee');
  await page.setViewportSize(compactViewport);
  await expect(button(page, 'Back to chats')).toBeVisible();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('coffee');
  await page.keyboard.press('Escape');
  await expect(composer(page)).toBeFocused();
});

test('closing settings after the rail disappears returns to the current row', async ({ page }) => {
  await button(page, 'Open settings').press('Enter');
  await expect(dialog(page)).toBeVisible();
  await page.setViewportSize(compactViewport);
  await expect(page.locator('[aria-label="Your demo profile"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  const maya = button(page, /^Maya Chen/);
  await expect(maya).toBeFocused();
  await expect(maya).toBeInViewport();
});

test('resizing keeps the draft cursor and replaces focus when Back disappears', async ({
  page,
}) => {
  await button(page, /^Nora Ellis/).press('Enter');
  const draft = composer(page);
  await expect(draft).toBeFocused();
  await draft.fill('Sample 41');
  await draft.press('ArrowLeft');
  await page.setViewportSize(compactViewport);
  await expect(button(page, 'Back to chats')).toBeVisible();
  await expect(draft).toBeFocused();
  await page.keyboard.type('2');
  await expect(draft).toHaveValue('Sample 421');
  await button(page, 'Back to chats').focus();
  await page.setViewportSize({ width: 1366, height: 880 });
  await expect(button(page, 'Back to chats')).toHaveCount(0);
  await expect(draft).toBeFocused();
});

test.describe('compact inbox', () => {
  test.use({ viewport: compactViewport });

  test('keyboard entry names the chat without focusing an input', async ({ page }) => {
    const maya = button(page, /^Maya Chen/);
    await maya.press('Enter');
    await expect(button(page, 'Maya Chen @mayachen')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(button(page, 'Back to chats')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(maya).toBeFocused();

    await button(page, /^Unread/).press('Enter');
    await button(page, /^Marcus Reed/).press('Enter');
    await expect(button(page, 'Marcus Reed @marcusreed')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('textbox', { name: 'Search chats' })).toBeFocused();

    await button(page, 'New chat').press('Enter');
    await button(page, /^Nora Ellis/).press('Enter');
    await expect(button(page, 'Nora Ellis @noraellis')).toBeFocused();
  });

  test('reconnecting returns to search', async ({ page }) => {
    await simulateOfflineByKeyboard(page);
    await button(page, 'Reconnect demo').press('Enter');
    await expect(page.getByRole('textbox', { name: 'Search chats' })).toBeFocused();
  });
});

for (const layout of ['compact', 'wide']) {
  test.describe(layout, () => {
    if (layout === 'compact') test.use({ viewport: compactViewport });

    test('search controls return focus to their field or trigger', async ({ page }) => {
      const inbox = page.getByRole('textbox', { name: 'Search chats' });
      for (const key of ['Enter', 'Escape']) {
        await inbox.fill('maya');
        await button(page, 'Clear search').press(key);
        await expect(inbox).toHaveValue('');
        await expect(inbox).toBeFocused();
      }
      await button(page, 'New chat').press('Enter');
      const contacts = page.getByRole('textbox', { name: 'Find a sample contact' });
      await contacts.fill('nora');
      await button(page, 'Clear search').press('Enter');
      await expect(contacts).toHaveValue('');
      await expect(contacts).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(button(page, 'New chat')).toBeFocused();
      await button(page, /^Nora Ellis/).press('Enter');
      const trigger = button(page, 'Search this chat');
      await trigger.press('Enter');
      await button(page, 'Close search').press('Enter');
      await expect(trigger).toBeFocused();
    });

    test('keyboard verification keeps focus through cancellation and a match', async ({ page }) => {
      const pending = button(page, 'Kai Park Verify before messaging');
      await button(page, /^Kai Park/).press('Enter');
      await expect(pending).toBeFocused();
      await page.keyboard.press('Escape');
      await button(page, 'New chat').press('Enter');
      await dialog(page)
        .getByRole('button', { name: /Kai Park/ })
        .press('Enter');
      await expect(pending).toBeFocused();
      const verify = button(page, 'Verify contact');
      await verify.press('Enter');
      await button(page, 'Cancel').press('Enter');
      await expect(verify).toBeFocused();
      await expect(composer(page)).toHaveCount(0);
      await verify.press('Enter');
      await button(page, 'Simulate a match').press('Enter');
      await expect(composer(page)).toBeEditable();
      const target = layout === 'compact' ? button(page, 'Kai Park @kaipark') : composer(page);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
    });

    test('retry and reconnect leave focus in the conversation', async ({ page }) => {
      await simulateOfflineByKeyboard(page);
      await button(page, /^Theo Walker/).press('Enter');
      await button(page, /Failed.*Retry/).press('Enter');
      await expect(messages(page).getByText(/Queued/)).toHaveCount(1);
      await expect(messages(page)).toBeFocused();
      await expect(messages(page)).toBeInViewport();
      await button(page, 'Reconnect demo').press('Enter');
      await expect(messages(page).getByText('Delivered')).toHaveCount(1);
      await expect(button(page, 'Theo Walker @theow')).toBeFocused();
    });
  });
}

test('composing is local only, keeps drafts separate and clears them on reload', async ({
  page,
}) => {
  await expect(composer(page)).toBeVisible();
  await composer(page).fill(sample);
  await openContact(page, 'Nora Ellis');
  await expect(composer(page)).toHaveValue('');
  await openContact(page, 'Maya Chen');
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue(sample);
  await composer(page).press('Shift+Enter');
  await expect(composer(page)).toHaveValue(sample + '\n');
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
  await expect(messages(page).getByText(sample, { exact: true })).toHaveCount(1);
  await expect(button(page, 'Send message')).toBeDisabled();
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    sample,
  );
  await page.reload();
  await expect(composer(page)).toBeVisible();
  await expect(page.getByText(sample)).toHaveCount(0);
});

test('failed and offline sends retry in place, and resetting restores the original demo', async ({
  page,
}) => {
  await openContact(page, 'Theo Walker');
  await settings(page);
  await page.getByRole('switch', { name: 'Simulate offline' }).click();
  await closeDialog(page);
  await button(page, /Failed.*Retry/).click();
  await composer(page).fill('Another sample');
  await button(page, 'Send message').click();
  await expect(messages(page).getByText(/Queued/)).toHaveCount(2);
  await button(page, 'Reconnect demo').click();
  await expect(messages(page).getByText('Delivered')).toHaveCount(2);
  await expect(messages(page).getByText('Another sample')).toHaveCount(1);
  await settings(page);
  await button(page, 'Reset demo').click();
  await expect(page.getByText('Another sample')).toHaveCount(0);
  await openContact(page, 'Theo Walker');
  await expect(button(page, /Failed.*Retry/)).toBeVisible();
});

test('a pending contact requires an explicit sample check and supports cancellation', async ({
  page,
}) => {
  await button(page, 'New chat').click();
  await page.getByRole('textbox', { name: 'Find a sample contact' }).fill('kai');
  await dialog(page)
    .getByRole('button', { name: /Kai Park/ })
    .click();
  await expect(composer(page)).toHaveCount(0);
  await button(page, 'Verify contact').click();
  await expect(dialog(page).getByText('Example code')).toBeVisible();
  await button(page, 'Cancel').click();
  await expect(composer(page)).toHaveCount(0);
  await button(page, 'Verify contact').click();
  await button(page, 'Simulate a match').click();
  await expect(composer(page)).toBeEditable();
  await expect(composer(page)).toBeFocused();
  await button(page, 'Add emoji').click();
  await button(page, 'Insert 😊').click();
  await expect(composer(page)).toHaveValue('😊');
});

test('filters, favorites, read labels and expiry details respond to changes', async ({ page }) => {
  await button(page, /^Unread/).click();
  await openContact(page, 'Marcus Reed');
  await expect(button(page, 'Unread 1')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('textbox', { name: 'Search chats' })).toBeFocused();
  await button(page, 'All').click();
  await openContact(page, 'Maya Chen');
  await button(page, 'Chat options').click();
  await button(page, 'Remove from favorites').click();
  await button(page, 'Favorites').click();
  await expect(button(page, /^Maya Chen .*Coffee/)).toHaveCount(0);
  await expect(messages(page).getByText('Read', { exact: true }).first()).toBeVisible();
  await settings(page);
  await page.getByRole('switch', { name: 'Read indicators' }).click();
  await closeDialog(page);
  await expect(messages(page).getByText('Read', { exact: true })).toHaveCount(0);
  await button(page, /7d after read/).click();
  await expect(dialog(page).getByText(/seven days/)).toBeVisible();
  await expect(dialog(page).getByText(/6d 23h remaining/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
});

test('reset on the default thread clears drafts, search text and emoji controls', async ({
  page,
}) => {
  await composer(page).fill(sample);
  await button(page, 'Search this chat').click();
  const search = page.getByRole('textbox', { name: 'Search this conversation' });
  await search.fill('An unmatched sample');
  await expect(messages(page).getByText('No matching messages.')).toBeVisible();
  await settings(page);
  await button(page, 'Reset demo').click();
  await expect(search).toHaveCount(0);
  await expect(messages(page).getByText(/Coffee before/)).toBeVisible();
  await expect(composer(page)).toHaveValue('');
  await button(page, 'Add emoji').click();
  await expect(button(page, 'Insert 😊')).toBeVisible();
  await settings(page);
  await button(page, 'Reset demo').click();
  await expect(button(page, 'Insert 😊')).toHaveCount(0);
});

test('selecting a chat transfers focus and accepting an input candidate never sends it', async ({
  page,
}) => {
  await button(page, 'New chat').click();
  await dialog(page)
    .getByRole('button', { name: /Nora Ellis/ })
    .click();
  const draft = composer(page);
  await expect(draft).toBeFocused();
  await draft.fill('明日');
  for (const state of [
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ]) {
    await draft.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', ...state });
    await expect(draft).toHaveValue('明日');
    await expect(messages(page).getByText('明日')).toHaveCount(0);
  }
  await draft.press('Enter');
  await expect(messages(page).getByText('明日')).toHaveCount(1);
});

test('Escape closes the active control before leaving a small-screen conversation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openContact(page, 'Maya Chen');
  await button(page, 'Search this chat').click();
  const search = page.getByRole('textbox', { name: 'Search this conversation' });
  await search.fill('walk');
  await search.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 });
  await expect(search).toHaveValue('walk');
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await button(page, 'Add emoji').click();
  await page.keyboard.press('Escape');
  await expect(button(page, 'Insert 😊')).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(button(page, /^Maya Chen/)).toBeFocused();
});

test('narrow chat restores keyboard focus and keeps the latest message visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 650 });
  const maya = button(page, /^Maya Chen/);
  await expect(composer(page)).toHaveCount(0);
  await maya.focus();
  await page.keyboard.press('Enter');
  await expect(composer(page)).toBeVisible();
  await expect(messages(page).getByText(/Coffee before/)).toBeInViewport();
  await composer(page).fill('A'.repeat(500));
  await button(page, 'Send message').click();
  await expect(messages(page).getByText('A'.repeat(500))).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await button(page, 'Back to chats').click();
  await expect(maya).toBeFocused();
});

test('only the visible inbox row for the open conversation is current', async ({ page }) => {
  const current = page.locator('[role="button"][aria-current="true"]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAccessibleName(/^Maya Chen /);
  await openContact(page, 'Nora Ellis');
  await expect(current).toHaveAccessibleName(/^Nora Ellis /);
  const search = page.getByRole('textbox', { name: 'Search chats' });
  await search.fill('marcus');
  await expect(current).toHaveCount(0);
  await search.clear();
  await expect(current).toHaveAccessibleName(/^Nora Ellis /);
  await page.setViewportSize({ width: 390, height: 800 });
  await button(page, 'Back to chats').click();
  await expect(button(page, /^Nora Ellis /)).toBeVisible();
  await expect(current).toHaveCount(0);
});

test('a virtual screen reader hears senders once and stays inside settings', async ({ page }) => {
  const trigger = button(page, 'Open settings');
  const phrases = await spokenPhrases(page);
  expect(phrases.join('|')).toContain('Maya Chen|Hey! Still up for a photo walk tomorrow?');
  expect(phrases.join('|')).toContain('You|Absolutely! Want to start at the ferry building?');
  expect(phrases.filter((line) => line.includes('photo walk tomorrow'))).toHaveLength(1);
  expect(phrases).toContain('button, Send message, disabled');
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(button(page, 'Close dialog')).toBeFocused();
  const modal = await spokenPhrases(page);
  expect(modal).toContain('switch, Read indicators, checked');
  expect(modal.join(' ')).not.toMatch(/Maya Chen|Conversation messages/);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('a large unread count fits its badge and a larger search field stays usable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const row = button(page, /^Marcus Reed/);
  const badge = row.getByText('2', { exact: true });
  const search = page.getByRole('textbox', { name: 'Search chats' });
  await badge.evaluate((element) => {
    element.style.fontSize = '24px';
  });
  await search.evaluate((element) => {
    element.style.fontSize = '30px';
  });
  expect(
    await badge.evaluate((element) => element.clientHeight <= element.parentElement!.clientHeight),
  ).toBe(true);
  await search.fill('marcus');
  await expect(row).toBeInViewport();
  await row.click();
  await expect(messages(page).getByText(/colors turned out/)).toBeInViewport();
});

test('compact landscape keeps verification and the cancel action reachable', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 320 });
  await openContact(page, 'Kai Park');
  await button(page, 'Verify contact').click();
  await button(page, 'Cancel').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(composer(page)).toHaveCount(0);
});

test('automated accessibility checks cover split view, settings and small-screen chat', async ({
  page,
}) => {
  async function scan() {
    const result = await new AxeBuilder({ page }).analyze();
    expect(
      result.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })),
    ).toEqual([]);
  }
  await expect(messages(page)).toBeVisible();
  await scan();
  await settings(page);
  await expect(dialog(page)).toBeVisible();
  await scan();
  await closeDialog(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await openContact(page, 'Maya Chen');
  await expect(composer(page)).toBeVisible();
  await scan();
});
