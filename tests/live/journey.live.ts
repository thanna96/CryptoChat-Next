import {
  closeDialog,
  expect,
  openChat,
  openContacts,
  person,
  said,
  requestAndEnterCode,
  send,
  signUp,
  test,
  verifyEachOther,
} from './fixtures.ts';

// Two invented people in two browser profiles against the real service and crypto adapter.
const note = (who: string, n: number) =>
  `Synthetic note ${n} from ${who}.\nZoë · 東京 · مرحبا · 👩🏽‍💻\nSecond line ${n}.`;

test('two people sign in, connect, verify, chat, reload and survive a replacement', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');

  await test.step('both sign in with codes from the mail page and pick usernames', async () => {
    await signUp(alice, live);
    await signUp(bob, live);
    await expect(alice.page.getByRole('region', { name: 'About this build' })).toHaveCount(0);
  });

  await test.step('Alice adds Bob by exact username and Bob accepts', async () => {
    await openContacts(alice.page);
    await alice.page.getByLabel('Username to add').fill(bob.name);
    await alice.page.getByRole('button', { name: 'Send contact request' }).click();
    await expect(alice.page.getByText(`Request sent to @${bob.name}.`)).toBeVisible();
    await closeDialog(alice.page);

    await openContacts(bob.page);
    await bob.page.getByRole('button', { name: `Accept @${alice.name}` }).click();
    await bob.page.getByRole('button', { name: `Open chat with @${alice.name}` }).click();
    await openChat(alice.page, bob.name);
    await expect(alice.page.getByText(`Verify @${bob.name} first`)).toBeVisible();
    await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);
  });

  await test.step('both verify with matching emoji', async () => {
    await verifyEachOther(alice, bob);
  });

  const first = note('Alice', 1);
  const reply = note('Bob', 2);
  await test.step('they exchange messages both ways and statuses reach read', async () => {
    await send(alice.page, first);
    await expect(said(bob.page, 'Synthetic note 1 from Alice.')).toBeVisible();
    await expect(alice.page.getByText('Read', { exact: true })).toBeVisible();
    await send(bob.page, reply);
    await expect(said(alice.page, 'Synthetic note 2 from Bob.')).toBeVisible();
    await expect(bob.page.getByText('Read', { exact: true }).last()).toBeVisible();
  });

  await test.step('a reload keeps the conversation', async () => {
    for (const p of [alice, bob]) {
      await p.page.reload();
      await expect(p.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
    }
    await openChat(alice.page, bob.name);
    await openChat(bob.page, alice.name);
    for (const p of [alice, bob]) {
      await expect(said(p.page, 'Synthetic note 1 from Alice.')).toBeVisible();
      await expect(said(p.page, 'Synthetic note 2 from Bob.')).toBeVisible();
    }
    await send(alice.page, note('Alice', 3));
    await expect(said(bob.page, 'Synthetic note 3 from Alice.')).toBeVisible();
  });

  await test.step('a third account cannot find or message them without a request', async () => {
    const carol = await person(browser, live, profiles, 'carol');
    await signUp(carol, live);
    await openContacts(carol.page);
    await carol.page.getByLabel('Username to add').fill(alice.name.slice(0, -1));
    await carol.page.getByRole('button', { name: 'Send contact request' }).click();
    await expect(carol.page.getByText('No one has that exact username.')).toBeVisible();
    await expect(carol.page.getByLabel('Username to add')).toHaveValue(alice.name.slice(0, -1));
    await carol.page.getByLabel('Username to add').fill(alice.name);
    await carol.page.getByRole('button', { name: 'Send contact request' }).click();
    await expect(carol.page.getByText(`Request sent to @${alice.name}.`)).toBeVisible();
    await expect(
      carol.page.getByRole('button', { name: `Cancel request to @${alice.name}` }),
    ).toBeVisible();
    await expect(
      carol.page.getByRole('button', { name: `Open chat with @${alice.name}` }),
    ).toHaveCount(0);
    await closeDialog(carol.page);
    await expect(carol.page.getByLabel('Message', { exact: true })).toHaveCount(0);
    await carol.context.close();
  });

  await test.step('a replacement warns, retires the old profile and needs a fresh verification', async () => {
    const bob2 = {
      ...(await person(browser, live, profiles, 'bob')),
      name: bob.name,
      email: bob.email,
    };
    await requestAndEnterCode(bob2, live);
    await expect(bob2.page.getByText('Replace your other installation?')).toBeVisible();
    await expect(bob2.page.getByText('Every contact has to verify you again.')).toBeVisible();
    await bob2.page.getByRole('button', { name: 'Cancel' }).click();
    await expect(bob2.page.getByText('Nothing changed.', { exact: false })).toBeVisible();
    await expect(bob.page.getByLabel('Message', { exact: true })).toBeVisible();

    await requestAndEnterCode(bob2, live);
    await bob2.page.getByRole('button', { name: /^Replace the browser/ }).click();
    await expect(bob2.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();

    await expect(bob.page.getByText('This browser was signed out', { exact: false })).toBeVisible();
    await expect(bob.page.getByLabel('Email address')).toBeVisible();

    await expect(alice.page.getByText(`@${bob.name} needs a fresh verification`)).toBeVisible();
    await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);

    await openChat(bob2.page, alice.name);
    await expect(said(bob2.page, 'Synthetic note 1 from Alice.')).toHaveCount(0);
    await verifyEachOther(alice, bob2);
    await send(alice.page, note('Alice', 4));
    await expect(said(bob2.page, 'Synthetic note 4 from Alice.')).toBeVisible();
    await send(bob2.page, note('Bob', 5));
    await expect(said(alice.page, 'Synthetic note 5 from Bob.')).toBeVisible();
    await bob2.context.close();
  });

  await alice.context.close();
  await bob.context.close();
});
