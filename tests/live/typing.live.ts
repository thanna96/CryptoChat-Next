import type { Page } from '@playwright/test';
import { connect, expect, openContacts, person, said, signUp, test } from './fixtures.ts';

// A store update can make React render between the browser changing a field and React hearing
// about the change. That render used to write the field's old value back, and the typed text was
// lost. WebKit does this by itself now and then. Here every real input makes the app render at
// that moment, by changing another field, named by its label, before React sees the first one.
async function renderDuringEveryInput(page: Page, otherField: string) {
  await page.evaluate((label) => {
    let turn = 0;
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
          turn++ % 2 ? 'y' : 'x',
        );
        other.dispatchEvent(new Event('input', { bubbles: true }));
      },
      true,
    );
  }, otherField);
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
  await alice.page.getByRole('button', { name: 'Send message' }).click();
  await expect(said(bob.page, 'Synthetic note typed during a render. More.')).toBeVisible();
  await expect(draft).toHaveValue('');

  await renderDuringEveryInput(bob.page, 'Message');
  const search = bob.page.getByLabel('Search chats');
  await search.fill(alice.name.slice(0, 4));
  await expect(search).toHaveValue(alice.name.slice(0, 4));
  await search.pressSequentially(alice.name.slice(4, 6));
  await expect(search).toHaveValue(alice.name.slice(0, 6));
});
