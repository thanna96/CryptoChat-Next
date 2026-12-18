import type { Page } from '@playwright/test';
import { connect, expect, openContacts, person, said, signUp, test } from './fixtures.ts';

// A store update can make React render between the browser changing a field and React hearing
// about the change. That render used to write the field's old value back, and the typed text was
// lost. WebKit does this by itself now and then. Here every real input makes the app render at
// that moment, by changing another field, named by its label, before React sees the first one.
async function renderDuringEveryInput(page: Page, otherField: string) {
  await page.evaluate((label) => {
    const counter = window as unknown as { forcedRenders: number };
    counter.forcedRenders = 0;
    window.addEventListener(
      'input',
      (event) => {
        if (!event.isTrusted) return;
        const other = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
          `[aria-label="${label}"]`,
        );
        if (!other || other === event.target) return;
        const proto = other instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
        Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(
          other,
          counter.forcedRenders % 2 ? 'y' : 'x',
        );
        other.dispatchEvent(new Event('input', { bubbles: true }));
        counter.forcedRenders += 1;
      },
      true,
    );
  }, otherField);
}

/** How many inputs made the app render first. A test that forced none proves nothing. */
const forcedRenders = (page: Page) =>
  page.evaluate(() => (window as unknown as { forcedRenders: number }).forcedRenders);

/** Puts text into a field the way an extension or autofill can: no event at all. */
async function setWithoutEvent(page: Page, label: string, text: string) {
  await page.evaluate(
    ([name, value]) => {
      const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[aria-label="${name}"]`,
      )!;
      const proto = field instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(field, value);
    },
    [label, text] as const,
  );
}

test('a render during typing keeps the username typed in the contacts dialog', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await signUp(alice, live);
  await signUp(bob, live);
  await renderDuringEveryInput(alice.page, 'Search chats');
  await openContacts(alice.page);
  const box = alice.page.getByLabel('Username to add');
  await box.fill(bob.name);
  await expect(box).toHaveValue(bob.name);
  expect(await forcedRenders(alice.page)).toBeGreaterThan(0);
  await alice.page.getByRole('button', { name: 'Send contact request' }).click();
  await expect(alice.page.getByText(`Request sent to @${bob.name}.`)).toBeVisible();
  await expect(box).toHaveValue('');
});

test('a render during typing keeps a message draft and a search', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await renderDuringEveryInput(alice.page, 'Search chats');
  const draft = alice.page.getByLabel('Message', { exact: true });
  await draft.fill('Synthetic note typed during a render.');
  await expect(draft).toHaveValue('Synthetic note typed during a render.');
  await draft.pressSequentially(' More.');
  await expect(draft).toHaveValue('Synthetic note typed during a render. More.');
  expect(await forcedRenders(alice.page)).toBeGreaterThan(6);
  await alice.page.getByRole('button', { name: 'Send message' }).click();
  await expect(said(bob.page, 'Synthetic note typed during a render. More.')).toBeVisible();
  await expect(draft).toHaveValue('');

  // The search must reach the app, not only stay in the field: the list answers to it.
  await renderDuringEveryInput(bob.page, 'Message');
  const search = bob.page.getByLabel('Search chats');
  await search.fill('zz');
  await search.pressSequentially('zz');
  await expect(search).toHaveValue('zzzz');
  expect(await forcedRenders(bob.page)).toBeGreaterThan(2);
  await expect(bob.page.getByText('No chats found. Try another name or message.')).toBeVisible();
});

test('a field follows the app when it keeps other text, and takes up text set without an event', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const draft = alice.page.getByLabel('Message', { exact: true });
  const sendButton = alice.page.getByRole('button', { name: 'Send message' });

  // The app drops half a character pair cut off at the end. The field shows what the app kept.
  await draft.fill('Synthetic');
  await alice.page.evaluate(() => {
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field,
      'Synthetic\uD83D',
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(draft).toHaveValue('Synthetic');
  await draft.fill('');
  await expect(sendButton).toBeDisabled();

  // Text put into the field with no event. The app has not heard of it, so nothing can be sent.
  await setWithoutEvent(alice.page, 'Message', 'Synthetic text set without an event.');
  await expect(sendButton).toBeDisabled();
  // The next render of the field notices and takes the text up.
  await alice.page.getByLabel('Search chats').fill('a');
  await expect(sendButton).toBeEnabled();
  // A later real edit is still heard: clearing the field clears the app's draft too.
  await draft.press('ControlOrMeta+a');
  await draft.press('Backspace');
  await expect(draft).toHaveValue('');
  await expect(sendButton).toBeDisabled();
  await alice.page.getByLabel('Search chats').fill('');
  await draft.fill('Synthetic note after the field was cleared.');
  await sendButton.click();
  await expect(said(bob.page, 'Synthetic note after the field was cleared.')).toBeVisible();
  await expect(said(bob.page, 'set without an event')).toHaveCount(0);
});
