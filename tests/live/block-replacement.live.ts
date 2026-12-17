import {
  closeDialog,
  connect,
  expect,
  openContacts,
  person,
  requestAndEnterCode,
  said,
  send,
  test,
} from './fixtures.ts';

// A block survives a replacement of either installation. Invented people and text against the
// real service and crypto adapter.

test('a block holds after the blocker and then the blocked person replace their browsers', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note before the block.');
  await expect(said(bob.page, 'Synthetic note before the block.')).toBeVisible();
  await bob.page.getByRole('button', { name: 'Chat options' }).click();
  await bob.page.getByRole('button', { name: `Block @${alice.name}` }).click();
  await expect(bob.page.getByText('Blocked. They are not told.')).toBeVisible();
  await closeDialog(bob.page);

  /** A fresh profile for the same person, replacing the current installation. */
  const replaceIn = async (who: typeof bob) => {
    const next = {
      ...(await person(browser, live, profiles, 'x')),
      name: who.name,
      email: who.email,
    };
    await requestAndEnterCode(next, live);
    await next.page.getByRole('button', { name: /^Replace the browser/ }).click();
    await expect(next.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
    return next;
  };

  const bob2 = await replaceIn(bob);
  await expect(bob.page.getByText('This browser was signed out', { exact: false })).toBeVisible();
  // Bob's new browser still shows the block and nothing from before it.
  await expect(bob2.page.getByText(`You blocked @${alice.name}`)).toBeVisible();
  await expect(bob2.page.getByLabel('Message', { exact: true })).toHaveCount(0);
  await expect(bob2.page.getByText('Synthetic note before the block.')).toHaveCount(0);

  const alice2 = await replaceIn(alice);
  await expect(alice.page.getByText('This browser was signed out', { exact: false })).toBeVisible();
  // Alice's new browser cannot write to Bob, and asking again reaches Bob as nothing.
  await expect(alice2.page.getByLabel('Message', { exact: true })).toHaveCount(0);
  await openContacts(alice2.page);
  await alice2.page.getByLabel('Username to add').fill(bob.name);
  await alice2.page.getByRole('button', { name: 'Send contact request' }).click();
  await closeDialog(alice2.page);
  await openContacts(bob2.page);
  await expect(bob2.page.getByRole('button', { name: `Accept @${alice.name}` })).toHaveCount(0);
  await expect(bob2.page.getByRole('button', { name: `Unblock @${alice.name}` })).toBeVisible();
  await closeDialog(bob2.page);
  // A reload of Bob's new browser keeps the block.
  await bob2.page.reload();
  await expect(bob2.page.getByText(`You blocked @${alice.name}`)).toBeVisible();
  await expect(bob2.page.getByText('Synthetic note before the block.')).toHaveCount(0);
});
