import {
  closeDialog,
  connect,
  expect,
  openChat,
  person,
  said,
  send,
  test,
  verifyEachOther,
} from './fixtures.ts';

// One person's browser no longer trusts the contact, while the other still does. That happens to
// contacts verified before the adapter recorded their key.

test('a message sent while one person must verify again is kept, and the other is asked', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(bob.page, 'Synthetic note before.');
  await expect(said(alice.page, 'Synthetic note before.')).toHaveCount(1);

  // Forget the verified key while the app is not loaded, as if an earlier build had never kept it.
  await alice.page.goto(live.url + '/dev/mail');
  const forgotten = await alice.page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    let count = 0;
    for (const { name } of await indexedDB.databases()) {
      if (!name?.endsWith('::cryptochat-guard')) continue;
      const db = await done(indexedDB.open(name));
      const tx = db.transaction('meta', 'readwrite');
      for (const key of await done(tx.objectStore('meta').getAllKeys())) {
        if (!String(key).startsWith('verified:')) continue;
        tx.objectStore('meta').delete(key);
        count += 1;
      }
      await new Promise((resolve) => (tx.oncomplete = resolve));
      db.close();
    }
    return count;
  });
  expect(forgotten).toBe(1);
  await alice.page.goto(live.url + '/');
  await openChat(alice.page, bob.name);
  await expect(alice.page.getByText(`@${bob.name} needs a fresh verification`)).toBeVisible();

  await send(bob.page, 'Synthetic note meanwhile.');
  await expect(said(bob.page, 'Synthetic note meanwhile.')).toHaveCount(1);
  await expect(bob.page.getByText('asks to verify each other again')).toHaveCount(0);

  await verifyEachOther(alice, bob);
  await expect(bob.page.getByText('asks to verify each other again')).toHaveCount(0);
  await expect(said(alice.page, 'Synthetic note meanwhile.')).toHaveCount(1);
  await expect(alice.page.getByText('could not be decrypted')).toHaveCount(0);
  await send(alice.page, 'Synthetic reply after.');
  await expect(said(bob.page, 'Synthetic reply after.')).toHaveCount(1);

  await alice.page.reload();
  await openChat(alice.page, bob.name);
  await expect(said(alice.page, 'Synthetic note meanwhile.')).toHaveCount(1);
});

test('two verified people can compare again, and a comparison can be given up half way', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const openCheck = async () => {
    await alice.page.getByRole('button', { name: 'Chat options' }).click();
    await alice.page.getByRole('button', { name: 'Verify again' }).click();
  };

  // Alice confirms and Bob never answers.
  await openCheck();
  await alice.page.getByRole('button', { name: `Start verification with @${bob.name}` }).click();
  const accept = bob.page.getByRole('button', { name: `Accept verification from @${alice.name}` });
  await accept.first().click();
  await expect(bob.page.getByLabel('Emoji to compare')).toBeVisible();
  await alice.page.getByRole('button', { name: 'They match' }).click();
  await alice.page.getByRole('button', { name: 'Cancel verification' }).click();
  for (const p of [alice, bob])
    await expect(p.page.getByText('Verification was cancelled.')).toBeVisible();
  await closeDialog(bob.page);

  // The earlier verification still holds, and a new comparison works.
  await verifyEachOther(alice, bob);
  await send(alice.page, 'Synthetic note after comparing again.');
  await expect(said(bob.page, 'Synthetic note after comparing again.')).toHaveCount(1);
});
