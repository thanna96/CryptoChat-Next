import type { Page } from '@playwright/test';
import {
  closeDialog,
  connect,
  expect,
  person,
  requestAndEnterCode,
  said,
  send,
  test,
  verifyEachOther,
  type LiveService,
  type Person,
} from './fixtures.ts';

// A message dropped because its recipient switched installations, as its sender sees it.
// Invented people and text against the real service and crypto adapter.
const WEEK = 7 * 24 * 3600;
const summary = '1 message you sent was not delivered: their installation was replaced';
const note = 'Their installation was replaced or signed out before this was delivered';

/** Bob signs in on a new profile and confirms the replacement of his current one. */
async function replaceInstallation(
  browser: Parameters<typeof person>[0],
  live: LiveService,
  profiles: Parameters<typeof person>[2],
  old: Person,
) {
  const next = {
    ...(await person(browser, live, profiles, 'bob')),
    name: old.name,
    email: old.email,
  };
  await requestAndEnterCode(next, live);
  await next.page.getByRole('button', { name: /^Replace the browser/ }).click();
  await expect(next.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
  return next;
}

async function openWith(page: Page, other: Person) {
  await page
    .getByRole('button', { name: new RegExp('^' + other.name) })
    .first()
    .click();
}

/** An element holding this message and its status, and no other message of the test. */
const withStatus = (page: Page, text: string, status: string, others: string[]) =>
  others.reduce(
    (found, other) => found.filter({ hasNotText: other }),
    page
      .getByRole('log', { name: 'Conversation messages' })
      .locator('div', { has: page.getByText(text, { exact: false }) })
      .filter({ hasText: status }),
  );

test('an undelivered message is reported dropped through going offline, two tabs, a reload and its deadline', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  try {
    await test.step('one message is read, one delivered but unread, one never delivered', async () => {
      await send(alice.page, 'Synthetic note read before the switch.');
      await expect(said(bob.page, 'Synthetic note read before the switch.')).toBeVisible();
      await expect(alice.page.getByText('Read', { exact: true })).toBeVisible();
      // With a dialog open Bob is not viewing the chat, so the next one is delivered, not read.
      await bob.page.getByRole('button', { name: 'Open settings' }).first().click();
      await send(alice.page, 'Synthetic note delivered but unread.');
      await expect(alice.page.getByText('Delivered', { exact: true })).toBeVisible();
      await bob.page.close();
      await send(alice.page, 'Synthetic note never delivered.');
      await expect(alice.page.getByText('Sent', { exact: true })).toBeVisible();
    });

    await test.step('Alice is offline while Bob replaces his installation', async () => {
      await alice.context.setOffline(true);
      // The long-poll in flight ends first, then the app reports being offline.
      await expect(alice.page.getByText('Offline ·', { exact: false })).toBeVisible({
        timeout: 40_000,
      });
      const bob2 = await replaceInstallation(browser, live, profiles, bob);
      await alice.context.setOffline(false);
      await expect(alice.page.getByText(`@${bob.name} needs a fresh verification`)).toBeVisible({
        timeout: 60_000,
      });
      await expect(alice.page.getByRole('status').getByText(summary)).toBeVisible();
      bob.page = bob2.page;
      bob.context = bob2.context;
    });

    const second = await alice.context.newPage();
    await test.step('a second tab takes over and shows the same', async () => {
      await second.goto(live.url + '/');
      await expect(second.getByText('CryptoChat is open in another tab')).toBeVisible();
      await alice.page.close();
      await expect(second.getByRole('button', { name: 'New chat' }).first()).toBeVisible({
        timeout: 30_000,
      });
      await openWith(second, bob);
      await expect(second.getByText(summary)).toBeVisible();
      await second.reload();
      await openWith(second, bob);
      await expect(second.getByText(summary)).toBeVisible();
      alice.page = second;
    });

    await test.step('after verifying again the transcript says what happened', async () => {
      await openWith(bob.page, alice);
      await verifyEachOther(alice, bob);
      for (const text of [
        'Synthetic note read before the switch.',
        'Synthetic note delivered but unread.',
        'Synthetic note never delivered.',
      ])
        await expect(said(alice.page, text)).toHaveCount(1);
      await expect(alice.page.getByText('Not delivered', { exact: true })).toHaveCount(1);
      await expect(alice.page.getByText(note, { exact: false })).toHaveCount(1);
      await expect(
        withStatus(alice.page, 'Synthetic note never delivered.', 'Not delivered', [
          'Synthetic note read before the switch.',
          'Synthetic note delivered but unread.',
        ]).first(),
      ).toBeVisible();
      // Nothing from before reaches the new installation, and nothing was sent again.
      await expect(said(bob.page, 'Synthetic note never delivered.')).toHaveCount(0);
      await expect(said(bob.page, 'Synthetic note delivered but unread.')).toHaveCount(0);
      await alice.page.reload();
      await openWith(alice.page, bob);
      await expect(alice.page.getByText(note, { exact: false })).toHaveCount(1);
    });

    await test.step('the notice goes with the copy at its deadline and stays gone', async () => {
      await live.advance(WEEK + 120);
      await expect(said(alice.page, 'Synthetic note never delivered.')).toHaveCount(0, {
        timeout: 60_000,
      });
      await expect(alice.page.getByText(note, { exact: false })).toHaveCount(0);
      await expect(said(alice.page, 'Synthetic note delivered but unread.')).toHaveCount(0);
      await alice.page.reload();
      await openWith(alice.page, bob);
      await expect(alice.page.getByLabel('Message', { exact: true })).toBeVisible();
      await expect(said(alice.page, 'Synthetic note never delivered.')).toHaveCount(0);
      await expect(alice.page.getByText(note, { exact: false })).toHaveCount(0);
    });
  } finally {
    await live.setOffset(0);
  }
});

test('a sign-out reports an undelivered message the same way', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  // Bob stops syncing, so Alice's message waits on the service.
  await bob.page.route('**/api/sync**', (route) => route.abort('internetdisconnected'));
  await send(alice.page, 'Synthetic note waiting for a sign-out.');
  await expect(alice.page.getByText('Sent', { exact: true })).toBeVisible();
  await bob.page.getByRole('button', { name: 'Open settings' }).first().click();
  await bob.page.getByRole('button', { name: 'Sign out' }).click();
  await expect(bob.page.getByText('You signed out.', { exact: false })).toBeVisible();
  await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
  await expect(alice.page.getByRole('status').getByText(summary)).toBeVisible();
});

test('a block looks like silence to the blocked sender, and deletion removes the chat as before', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);

  await test.step('a block stops a waiting message without a word', async () => {
    await bob.page.route('**/api/sync**', (route) => route.abort('internetdisconnected'));
    await send(alice.page, 'Synthetic note stopped by a block.');
    await expect(alice.page.getByText('Sent', { exact: true })).toBeVisible();
    await bob.page.getByRole('button', { name: 'Chat options' }).click();
    await bob.page.getByRole('button', { name: `Block @${alice.name}` }).click();
    await expect(bob.page.getByText('Blocked. They are not told.')).toBeVisible();
    await closeDialog(bob.page);
    await bob.page.unroute('**/api/sync**');
    // Alice sees a locked chat, as for any contact who is not verified, and no notice.
    await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);
    await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
    await alice.page.reload();
    await openWith(alice.page, bob);
    await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
    await expect(alice.page.getByText('not delivered', { exact: false })).toHaveCount(0);
    // Once unblocked her message still shows Sent, exactly like one the contact never fetched.
    await bob.page.getByRole('button', { name: 'Chat details' }).click();
    await bob.page.getByRole('button', { name: `Unblock @${alice.name}` }).click();
    await expect(bob.page.getByText('Unblocked.')).toBeVisible();
    await closeDialog(bob.page);
    await expect(alice.page.getByLabel('Message', { exact: true })).toBeVisible();
    await expect(said(alice.page, 'Synthetic note stopped by a block.')).toHaveCount(1);
    await expect(alice.page.getByText('Sent', { exact: true })).toBeVisible();
    await expect(alice.page.getByText('Not delivered', { exact: true })).toHaveCount(0);
    await expect(said(bob.page, 'Synthetic note stopped by a block.')).toHaveCount(0);
  });

  await test.step('deleting the account removes the conversation, with no notice', async () => {
    await bob.page.route('**/api/sync**', (route) => route.abort('internetdisconnected'));
    await send(alice.page, 'Synthetic note before a deletion.');
    await expect(said(alice.page, 'Synthetic note before a deletion.')).toHaveCount(1);
    await bob.page.getByRole('button', { name: 'Open settings' }).first().click();
    await bob.page.getByRole('button', { name: 'Delete account' }).click();
    await bob.page.getByRole('button', { name: 'Delete account permanently' }).click();
    await expect(bob.page.getByText('Your account was deleted.', { exact: false })).toBeVisible();
    // Soon, although her crypto client asks for the keys of an account that is gone.
    await expect(alice.page.getByRole('button', { name: new RegExp('^' + bob.name) })).toHaveCount(
      0,
      { timeout: 5_000 },
    );
    await expect(alice.page.getByText('Synthetic note before a deletion.')).toHaveCount(0);
    await expect(alice.page.getByText('not delivered', { exact: false })).toHaveCount(0);
  });
});
