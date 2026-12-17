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
} from './fixtures.ts';

// Paths beyond the main journey, with invented people against the real service.
const WEEK = 7 * 24 * 3600;

test('a read message disappears for both once its deadline passes', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  try {
    await send(alice.page, 'Synthetic note that will expire.');
    await expect(said(bob.page, 'Synthetic note that will expire.')).toBeVisible();
    await expect(alice.page.getByText('Read', { exact: true })).toBeVisible();

    // Six days later it is still there for both.
    await live.advance(6 * 24 * 3600);
    for (const p of [alice, bob]) {
      await p.page.reload();
      await expect(p.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
    }
    for (const [p, other] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      await p.page
        .getByRole('button', { name: new RegExp('^' + other.name) })
        .first()
        .click();
      await expect(said(p.page, 'Synthetic note that will expire.')).toBeVisible();
    }

    // Past seven days after the read it is gone for both, without a reload.
    await live.advance(WEEK - 6 * 24 * 3600 + 120);
    for (const p of [alice, bob]) {
      await expect(said(p.page, 'Synthetic note that will expire.')).toHaveCount(0, {
        timeout: 60_000,
      });
    }
  } finally {
    await live.setOffset(0);
  }
});

test('a block stops messages both ways until unblocked', async ({ browser, live, profiles }) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note before the block.');
  await expect(said(bob.page, 'Synthetic note before the block.')).toBeVisible();

  await bob.page.getByRole('button', { name: 'Chat options' }).click();
  await bob.page.getByRole('button', { name: `Block @${alice.name}` }).click();
  await expect(bob.page.getByText('Blocked. They are not told.')).toBeVisible();
  await closeDialog(bob.page);
  await expect(bob.page.getByText(`You blocked @${alice.name}`)).toBeVisible();
  await expect(bob.page.getByLabel('Message', { exact: true })).toHaveCount(0);
  // Alice is not told who blocked whom, but she can no longer send.
  await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);

  await bob.page.getByRole('button', { name: 'Chat details' }).click();
  await bob.page.getByRole('button', { name: `Unblock @${alice.name}` }).click();
  await expect(bob.page.getByText('Unblocked.')).toBeVisible();
  await closeDialog(bob.page);
  await expect(bob.page.getByLabel('Message', { exact: true })).toBeVisible();
  await expect(alice.page.getByLabel('Message', { exact: true })).toBeVisible();
  await send(bob.page, 'Synthetic note after the unblock.');
  await expect(said(alice.page, 'Synthetic note after the unblock.')).toBeVisible();
});

test('signing out ends the installation and a new sign-in needs a fresh verification', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note before sign-out.');
  await expect(said(bob.page, 'Synthetic note before sign-out.')).toBeVisible();

  await bob.page.getByRole('button', { name: 'Open settings' }).first().click();
  await bob.page.getByRole('button', { name: 'Sign out' }).click();
  await expect(bob.page.getByText('You signed out.', { exact: false })).toBeVisible();
  await expect(bob.page.getByLabel('Email address')).toBeVisible();
  // Bob has no installation or identity now, so Alice's chat locks until a new verification.
  await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
  await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);

  // No active installation is left, so signing in again needs no replacement.
  await requestAndEnterCode(bob, live);
  await expect(bob.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
  await bob.page
    .getByRole('button', { name: new RegExp('^' + alice.name) })
    .first()
    .click();
  await expect(said(bob.page, 'Synthetic note before sign-out.')).toHaveCount(0);
  await verifyEachOther(alice, bob);
  await send(bob.page, 'Synthetic note after signing in again.');
  await expect(said(alice.page, 'Synthetic note after signing in again.')).toBeVisible();
});

test('a second tab in the same profile shows that chat is open elsewhere', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const second = await alice.context.newPage();
  await second.goto(live.url + '/');
  await expect(second.getByText('CryptoChat is open in another tab')).toBeVisible();
  await send(alice.page, 'Synthetic note from the first tab.');
  await expect(said(bob.page, 'Synthetic note from the first tab.')).toBeVisible();
  await alice.page.close();
  await expect(second.getByRole('button', { name: 'New chat' }).first()).toBeVisible({
    timeout: 30_000,
  });
});
