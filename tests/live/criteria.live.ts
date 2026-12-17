import { chromium, webkit, type Browser, type Page } from '@playwright/test';
import {
  connect,
  expect,
  openChat,
  person,
  requestAndEnterCode,
  said,
  send,
  signUp,
  test,
  verifyEachOther,
} from './fixtures.ts';

// Cases named by the M2 and M3 criteria that the other browser tests did not cover. Invented
// people and text against the real service and crypto adapter.

/** The order of the given markers in the open conversation. */
async function transcript(page: Page, pattern: RegExp) {
  const text = await page.getByRole('log', { name: 'Conversation messages' }).innerText();
  return [...text.matchAll(pattern)].map((match) => match[0]);
}

test('concurrent sends between a Chromium and a WebKit profile give one matching transcript', async ({
  browser,
  browserName,
  live,
  profiles,
}) => {
  // The other engine for the second person. The Chromium project starts in Chromium and the
  // WebKit project in WebKit, so the roles are reversed between the two runs.
  const other: Browser = await (browserName === 'chromium' ? webkit : chromium).launch();
  try {
    const left = await person(browser, live, profiles, 'left');
    const right = await person(other, live, profiles, 'right');
    await connect(left, right, live);
    const rounds = 4;
    for (let i = 1; i <= rounds; i++) {
      await Promise.all([
        send(left.page, `Concurrent L${i} synthetic.`),
        send(right.page, `Concurrent R${i} synthetic.`),
      ]);
    }
    for (const p of [left, right]) {
      for (let i = 1; i <= rounds; i++) {
        await expect(said(p.page, `Concurrent L${i} synthetic.`)).toHaveCount(1);
        await expect(said(p.page, `Concurrent R${i} synthetic.`)).toHaveCount(1);
      }
    }
    const pattern = /Concurrent [LR]\d/g;
    const seenLeft = await transcript(left.page, pattern);
    const seenRight = await transcript(right.page, pattern);
    expect(seenLeft).toHaveLength(rounds * 2);
    expect(seenRight).toEqual(seenLeft);
    // Each person's own messages keep their sending order.
    for (const side of ['L', 'R']) {
      const own = seenLeft.filter((m) => m.includes(side));
      expect(own).toEqual(Array.from({ length: rounds }, (_, i) => `Concurrent ${side}${i + 1}`));
    }
    // The same after a reload of both.
    for (const [p, peer] of [
      [left, right],
      [right, left],
    ] as const) {
      await p.page.reload();
      await openChat(p.page, peer.name);
      await expect(said(p.page, `Concurrent R${rounds} synthetic.`)).toBeVisible();
      expect(await transcript(p.page, pattern)).toEqual(seenLeft);
    }
  } finally {
    await Promise.all(profiles.map((context) => context.close().catch(() => undefined)));
    await other.close();
  }
});

test('recovery after losing the only browser profile starts fresh and needs verification', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note before the loss.');
  await expect(said(bob.page, 'Synthetic note before the loss.')).toBeVisible();

  // Bob's only profile is lost for good: no sign-out, no goodbye.
  await bob.context.close();
  await send(alice.page, 'Synthetic note while Bob is lost.');
  await expect(alice.page.getByText('Sent', { exact: true }).last()).toBeVisible();

  const recovered = {
    ...(await person(browser, live, profiles, 'bob')),
    name: bob.name,
    email: bob.email,
  };
  await requestAndEnterCode(recovered, live);
  await expect(recovered.page.getByText('Replace your other installation?')).toBeVisible();
  await expect(recovered.page.getByText('Every contact has to verify you again.')).toBeVisible();
  await recovered.page.getByRole('button', { name: /^Replace the browser/ }).click();
  await expect(recovered.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();

  // Alice is warned and cannot write until both verify again.
  await expect(alice.page.getByText(`@${bob.name} needs a fresh verification`)).toBeVisible();
  await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);

  // The recovered profile has no history: neither the read message nor the one sent meanwhile.
  await openChat(recovered.page, alice.name);
  await expect(said(recovered.page, 'Synthetic note before the loss.')).toHaveCount(0);
  await expect(said(recovered.page, 'Synthetic note while Bob is lost.')).toHaveCount(0);

  await verifyEachOther(alice, recovered);
  await send(alice.page, 'Synthetic note after recovery.');
  await expect(said(recovered.page, 'Synthetic note after recovery.')).toBeVisible();
  await send(recovered.page, 'Synthetic reply after recovery.');
  await expect(said(alice.page, 'Synthetic reply after recovery.')).toBeVisible();
  // The message sent while Bob was lost never arrives later either.
  await recovered.page.reload();
  await openChat(recovered.page, alice.name);
  await expect(said(recovered.page, 'Synthetic note after recovery.')).toBeVisible();
  await expect(said(recovered.page, 'Synthetic note while Bob is lost.')).toHaveCount(0);
  await expect(said(recovered.page, 'Synthetic note before the loss.')).toHaveCount(0);
});

test('the lifetime explanation says expiry can still reveal roughly when a message was read', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  await signUp(alice, live);
  await alice.page.getByRole('button', { name: 'Open settings' }).first().click();
  await alice.page.getByRole('button', { name: 'How expiry works' }).click();
  await expect(
    alice.page.getByText('Turning off read indicators hides the read label.', { exact: false }),
  ).toBeVisible();
  await expect(
    alice.page.getByText('can still work out roughly when it was first read', { exact: false }),
  ).toBeVisible();
  await alice.page.getByRole('button', { name: 'Got it' }).click();
});

/** IndexedDB databases of this origin and the record count of the app's own database. */
async function stored(page: Page) {
  return page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((d) => d.name ?? '');
    let appRecords = 0;
    let text = '';
    if (names.includes('cryptochat-live')) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('cryptochat-live');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      for (const store of Array.from(db.objectStoreNames)) {
        const all = await new Promise<unknown[]>((resolve, reject) => {
          const request = db.transaction(store).objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        appRecords += all.length;
        text += JSON.stringify(all);
      }
      db.close();
    }
    return { cryptoStores: names.filter((name) => name.includes('::')), appRecords, text };
  });
}

test('a retired profile that stayed closed wipes itself on return without showing old messages', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note on the old profile.');
  await expect(said(bob.page, 'Synthetic note on the old profile.')).toBeVisible();
  expect((await stored(bob.page)).text).toContain('Synthetic note on the old profile.');

  // The old profile is closed but kept, as a laptop left shut. Meanwhile Bob replaces it.
  await bob.page.close();
  const replacement = {
    ...(await person(browser, live, profiles, 'bob')),
    name: bob.name,
    email: bob.email,
  };
  await requestAndEnterCode(replacement, live);
  await replacement.page.getByRole('button', { name: /^Replace the browser/ }).click();
  await expect(replacement.page.getByRole('button', { name: 'New chat' }).first()).toBeVisible();
  // Later the old profile comes back. Nothing from before may render, not even for a moment
  // while it waits for the service to say it was retired.
  const page = await bob.context.newPage();
  await page.addInitScript(() => {
    const flag = window as unknown as { shownOld: boolean };
    flag.shownOld = false;
    new MutationObserver(() => {
      if (document.body?.innerText.includes('Synthetic note on the old profile.'))
        flag.shownOld = true;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.goto(live.url + '/');
  await expect(page.getByText('This browser was signed out', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Email address')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { shownOld: boolean }).shownOld)).toBe(
    false,
  );
  const after = await stored(page);
  expect(after.cryptoStores).toEqual([]);
  expect(after.appRecords).toBe(0);
  expect(after.text).not.toContain('Synthetic note on the old profile.');
});
