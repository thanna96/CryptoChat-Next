import type { Page, Request, Route } from '@playwright/test';
import { closeDialog, connect, expect, person, said, send, test, type Person } from './fixtures.ts';

// Failure handling in the integrated app: invented people, the real service and the SDK behind
// the crypto adapter. Faults are injected with Playwright routes, an offline context, a service
// restart, the service clock and a test-only wrapper around the browser's IndexedDB writes.

const DAY = 24 * 3600;
const messagePut = '**/api/conversations/*/messages/*';

/** Every message submission a page makes, in order, with the message ID from its path. */
function submissions(page: Page) {
  const ids: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() === 'PUT' && /\/api\/conversations\/[^/]+\/messages\//.test(request.url()))
      ids.push(request.url().split('/').at(-1)!);
  });
  return ids;
}

/** Exactly one copy of the text in the open conversation. */
async function once(page: Page, text: string) {
  await expect(said(page, text)).toHaveCount(1);
}

async function openWith(p: Person, other: Person) {
  await p.page
    .getByRole('button', { name: new RegExp('^' + other.name) })
    .first()
    .click();
}

const retryButton = (page: Page) => page.getByRole('button', { name: 'Failed · Retry message' });

/** Lets the test fail chosen writes of outgoing messages to the app's own IndexedDB store. */
async function injectStorageFaults(p: Person) {
  await p.context.addInitScript(() => {
    // Records are encrypted before they are stored. Remember what went into each ciphertext.
    const clear = new WeakMap<ArrayBuffer, BufferSource>();
    const encrypt = SubtleCrypto.prototype.encrypt;
    SubtleCrypto.prototype.encrypt = async function (algorithm, key, data) {
      const sealed = await encrypt.call(this, algorithm, key, data);
      clear.set(sealed, data);
      return sealed;
    };
    const opened = (value: unknown) => {
      const data = (value as { data?: Uint8Array<ArrayBuffer> } | null)?.data;
      const source = data && clear.get(data.buffer);
      return source
        ? (JSON.parse(new TextDecoder().decode(source)) as [
            string,
            { from?: string; ciphertext?: unknown },
          ])
        : null;
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      const mode = (globalThis as { __cryptochatFault?: string }).__cryptochatFault;
      const [name, record] = (mode && this.name === 'records' && opened(value)) || [];
      if (
        name?.startsWith('msg:') &&
        record?.from === 'me' &&
        (mode === 'all' || (mode === 'ciphertext' && record.ciphertext !== undefined))
      )
        throw new DOMException('Injected by a test', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
}

const storageFault = (page: Page, mode: 'all' | 'ciphertext' | null) =>
  page.evaluate((m) => {
    (globalThis as { __cryptochatFault?: string | null }).__cryptochatFault = m;
  }, mode);

/** A round trip that proves both clients synced and ticked since the last action. */
async function roundTrip(from: Person, to: Person, text: string) {
  await send(from.page, text);
  await once(to.page, text);
}

test('interrupted encryption, storage, submission and acknowledgement each leave one copy', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await injectStorageFaults(alice);
  await connect(alice, bob, live);
  const puts = submissions(alice.page);

  await test.step('encryption: the session setup fails once, then sends automatically', async () => {
    // The first message claims one of Bob's one-time keys to set up the Olm session.
    let dropped = 0;
    await alice.page.route('**/api/crypto/keys/claim', (route) =>
      dropped++ === 0 ? route.abort('internetdisconnected') : route.continue(),
    );
    await send(alice.page, 'Synthetic note one, session setup interrupted.');
    await once(bob.page, 'Synthetic note one, session setup interrupted.');
    await once(alice.page, 'Synthetic note one, session setup interrupted.');
    expect(dropped).toBeGreaterThan(1);
    await expect(alice.page.getByText('Read', { exact: true })).toBeVisible();
    await alice.page.unroute('**/api/crypto/keys/claim');
  });

  await test.step('storage: the outbox entry cannot be saved, nothing is sent', async () => {
    const before = puts.length;
    await storageFault(alice.page, 'all');
    await send(alice.page, 'Synthetic note two, not stored.');
    await expect(alice.page.getByRole('alert')).toContainText('could not save the message');
    await expect(alice.page.getByLabel('Message', { exact: true })).toHaveValue(
      'Synthetic note two, not stored.',
    );
    await expect(said(alice.page, 'Synthetic note two, not stored.')).toHaveCount(0);
    await storageFault(alice.page, null);
    await alice.page.getByRole('button', { name: 'Send message' }).click();
    await once(bob.page, 'Synthetic note two, not stored.');
    await once(alice.page, 'Synthetic note two, not stored.');
    await expect(alice.page.getByRole('alert')).toHaveCount(0);
    expect(puts.length).toBe(before + 1);
  });

  await test.step('storage: the ciphertext cannot be saved, nothing is submitted', async () => {
    const before = puts.length;
    await storageFault(alice.page, 'ciphertext');
    await send(alice.page, 'Synthetic note three, ciphertext not stored.');
    await expect(retryButton(alice.page)).toBeVisible();
    await expect(alice.page.getByText('This browser could not save it')).toBeVisible();
    // A later exchange proves both clients kept running; still nothing was submitted.
    await roundTrip(bob, alice, 'Synthetic reply while three waits.');
    expect(puts.length).toBe(before);
    await expect(said(bob.page, 'Synthetic note three')).toHaveCount(0);
    await storageFault(alice.page, null);
    await retryButton(alice.page).click();
    await once(bob.page, 'Synthetic note three, ciphertext not stored.');
    await once(alice.page, 'Synthetic note three, ciphertext not stored.');
    expect(puts.length).toBe(before + 1);
  });

  await test.step('submission: requests fail until the service is reachable again', async () => {
    const before = puts.length;
    await alice.page.route(messagePut, (route) => route.abort('internetdisconnected'));
    await send(alice.page, 'Synthetic note four, submission interrupted.');
    await expect(alice.page.getByText('· Queued')).toBeVisible();
    await expect(alice.page.getByText('It retries automatically.')).toBeVisible();
    await expect.poll(() => puts.length).toBeGreaterThan(before + 1);
    await alice.page.unroute(messagePut);
    await once(bob.page, 'Synthetic note four, submission interrupted.');
    await once(alice.page, 'Synthetic note four, submission interrupted.');
    expect(new Set(puts.slice(before)).size).toBe(1);
  });

  await test.step('acknowledgement: the service accepts, the reply is lost, one copy', async () => {
    const before = puts.length;
    let lost = 0;
    await alice.page.route(messagePut, async (route: Route) => {
      if (lost++ > 0) return route.continue();
      await route.fetch();
      await route.abort('connectionreset');
    });
    await send(alice.page, 'Synthetic note five, reply lost.');
    await once(bob.page, 'Synthetic note five, reply lost.');
    await once(alice.page, 'Synthetic note five, reply lost.');
    await expect(alice.page.getByText('Read', { exact: true }).last()).toBeVisible();
    // Reconciled by sync or by a repeat of the same ID and bytes, never a new ID.
    expect(new Set(puts.slice(before)).size).toBe(1);
    await alice.page.unroute(messagePut);
  });

  await test.step('a reload shows every message once on both sides', async () => {
    for (const p of [alice, bob]) await p.page.reload();
    await openWith(alice, bob);
    await openWith(bob, alice);
    for (const p of [alice, bob]) {
      for (const n of ['one', 'two', 'three', 'four', 'five'])
        await expect(said(p.page, `Synthetic note ${n},`)).toHaveCount(1);
    }
    await expect(retryButton(alice.page)).toHaveCount(0);
  });
});

test('reconnects: offline and back, a dropped long-poll, a reload with a queued message and a service restart', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const puts = submissions(alice.page);

  await test.step('offline and back: queued both ways, one copy each', async () => {
    await alice.context.setOffline(true);
    await send(alice.page, 'Synthetic note sent while offline.');
    await expect(alice.page.getByText('· Queued')).toBeVisible();
    await send(bob.page, 'Synthetic note for someone offline.');
    await expect(alice.page.getByText('Offline ·', { exact: false })).toBeVisible({
      timeout: 40_000,
    });
    await alice.context.setOffline(false);
    await once(bob.page, 'Synthetic note sent while offline.');
    await once(alice.page, 'Synthetic note for someone offline.');
    await once(alice.page, 'Synthetic note sent while offline.');
    await expect(alice.page.getByText('Offline ·', { exact: false })).toHaveCount(0);
  });

  await test.step('a dropped long-poll recovers without a duplicate', async () => {
    let dropped = 0;
    await bob.page.route('**/api/sync?*', (route) =>
      dropped++ < 2 ? route.abort('connectionreset') : route.fallback(),
    );
    // Wake the poll so the drop happens now.
    await roundTrip(alice, bob, 'Synthetic note across a dropped poll.');
    await once(alice.page, 'Synthetic note across a dropped poll.');
    // The route stays: removing it under a waiting poll would answer that poll twice.
    await roundTrip(bob, alice, 'Synthetic reply after the dropped poll.');
    await once(bob.page, 'Synthetic note across a dropped poll.');
  });

  await test.step('a reload keeps a queued message, which then sends once', async () => {
    const before = puts.length;
    await alice.page.route(messagePut, (route) => route.abort('internetdisconnected'));
    await send(alice.page, 'Synthetic note queued across a reload.');
    await expect(alice.page.getByText('· Queued')).toBeVisible();
    await alice.page.reload();
    await openWith(alice, bob);
    await once(alice.page, 'Synthetic note queued across a reload.');
    await expect(alice.page.getByText('· Queued')).toBeVisible();
    await expect(said(bob.page, 'Synthetic note queued across a reload.')).toHaveCount(0);
    await alice.page.unroute(messagePut);
    await once(bob.page, 'Synthetic note queued across a reload.');
    await once(alice.page, 'Synthetic note queued across a reload.');
    expect(new Set(puts.slice(before)).size).toBe(1);
  });

  await test.step('a service restart mid-conversation, with a reply lost across it', async () => {
    const before = puts.length;
    let lost = 0;
    let restarted = () => {};
    const gate = new Promise<void>((resolve) => (restarted = resolve));
    await alice.page.route(messagePut, async (route: Route) => {
      if (lost++ === 0) {
        // The service accepts; the reply is lost.
        await route.fetch();
        return route.abort('connectionreset');
      }
      // Any resubmission waits until the service has restarted.
      await gate;
      return route.continue();
    });
    await send(alice.page, 'Synthetic note across a restart.');
    await once(bob.page, 'Synthetic note across a restart.');
    await live.restart();
    restarted();
    await alice.page.unroute(messagePut);
    await roundTrip(bob, alice, 'Synthetic reply after the restart.');
    await once(alice.page, 'Synthetic note across a restart.');
    expect(new Set(puts.slice(before)).size).toBe(1);
    for (const p of [alice, bob]) {
      await p.page.reload();
      await openWith(p, p === alice ? bob : alice);
    }
    for (const p of [alice, bob]) {
      await once(p.page, 'Synthetic note sent while offline.');
      await once(p.page, 'Synthetic note across a restart.');
      await once(p.page, 'Synthetic reply after the restart.');
    }
  });

  await test.step('both transcripts list the same messages in the same order', async () => {
    const transcript = (page: Page) =>
      page
        .getByRole('log', { name: 'Conversation messages' })
        .getByText(/^Synthetic (note|reply)/)
        .allInnerTexts();
    expect(await transcript(alice.page)).toEqual(await transcript(bob.page));
  });
});

test('duplicate, reordered and replayed deliveries show each message once in order', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  let replay: string | null = null;
  let replayed = 0;
  await bob.page.route('**/api/sync?*', async (route) => {
    if (replay && replayed === 0) {
      replayed += 1;
      // An old response again, with an old cursor: every envelope repeats.
      return route.fulfill({ status: 200, contentType: 'application/json', body: replay });
    }
    // The page may close with a long-poll still out at the end of the test.
    const response = await route.fetch().catch(() => null);
    if (!response) return route.abort().catch(() => {});
    const body = (await response.json()) as { messages: unknown[] };
    if (body.messages.length) {
      body.messages = [...body.messages, ...body.messages].reverse();
      replay ??= JSON.stringify(body);
    }
    await route.fulfill({ response, json: body }).catch(() => {});
  });
  await alice.page.route(messagePut, (route) => route.abort('internetdisconnected'));
  for (const n of [1, 2, 3]) {
    await send(alice.page, `Synthetic ordered note ${n}.`);
    await once(alice.page, `Synthetic ordered note ${n}.`);
  }
  await alice.page.unroute(messagePut);
  for (const n of [1, 2, 3]) await once(bob.page, `Synthetic ordered note ${n}.`);
  await roundTrip(alice, bob, 'Synthetic ordered note 4.');
  expect(replayed).toBe(1);
  for (const p of [alice, bob]) {
    const texts = await p.page
      .getByRole('log', { name: 'Conversation messages' })
      .getByText(/^Synthetic ordered note/)
      .allInnerTexts();
    expect(texts).toEqual([1, 2, 3, 4].map((n) => `Synthetic ordered note ${n}.`));
  }
  // The route stays: removing it under a waiting poll would answer that poll twice.
});

test('after 24 hours a queued message waits for a person, and a confirmed retry sends it once', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const puts = submissions(alice.page);
  try {
    await alice.page.route(messagePut, (route) => route.abort('internetdisconnected'));
    await send(alice.page, 'Synthetic note A that waits a day.');
    await once(alice.page, 'Synthetic note A that waits a day.');
    await send(alice.page, 'Synthetic note B that waits a day.');
    await expect(alice.page.getByText('· Queued')).toHaveCount(2);

    // The service clock moves past the 24 hours. The client learns it from the next sync.
    await live.advance(DAY + 60);
    await expect(retryButton(alice.page)).toHaveCount(2, { timeout: 45_000 });
    await expect(alice.page.getByText('Not sent within 24 hours.', { exact: false })).toHaveCount(
      2,
    );
    const stopped = puts.length;
    const [idA, idB] = [...new Set(puts)];
    expect(idA && idB).toBeTruthy();
    await alice.page.unroute(messagePut);
    // Nothing is sent without a person, not even after a reload. Alice's next message proves
    // her client and the service are running. Only Alice sends after the clock moved: her
    // client keeps the highest service time it saw across the reload.
    await alice.page.reload();
    await openWith(alice, bob);
    await expect(retryButton(alice.page)).toHaveCount(2);
    await roundTrip(alice, bob, 'Synthetic note C the next day.');
    expect(puts.length).toBe(stopped + 1);
    await expect(said(bob.page, 'that waits a day')).toHaveCount(0);

    // Within 24 hours 5 minutes the same ID is accepted (option b).
    await retryButton(alice.page).first().click();
    await once(bob.page, 'Synthetic note A that waits a day.');
    expect(puts.slice(stopped + 1)).toEqual([idA]);

    // Past the acceptance window the confirmed retry is a new message with a new ID.
    await live.advance(10 * 60);
    await retryButton(alice.page).click();
    await once(bob.page, 'Synthetic note B that waits a day.');
    const after = puts.slice(stopped + 2);
    expect(after.length).toBe(1);
    expect(after[0]).not.toBe(idB);
    for (const p of [alice, bob]) {
      await once(p.page, 'Synthetic note A that waits a day.');
      await once(p.page, 'Synthetic note B that waits a day.');
    }
    await expect(retryButton(alice.page)).toHaveCount(0);
  } finally {
    await live.setOffset(0);
  }
});

test('blocked work is not retried silently and a hidden read stays hidden through failures', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  const puts = submissions(alice.page);

  await test.step('a block while a message is queued', async () => {
    await alice.page.route(messagePut, (route) => route.abort('internetdisconnected'));
    await send(alice.page, 'Synthetic note queued before a block.');
    await expect(alice.page.getByText('· Queued')).toBeVisible();
    await bob.page.getByRole('button', { name: 'Chat options' }).click();
    await bob.page.getByRole('button', { name: `Block @${alice.name}` }).click();
    await expect(bob.page.getByText('Blocked. They are not told.')).toBeVisible();
    await closeDialog(bob.page);
    await expect(alice.page.getByLabel('Message', { exact: true })).toHaveCount(0);
    await alice.page.unroute(messagePut);
    const stopped = puts.length;

    await bob.page.getByRole('button', { name: 'Chat details' }).click();
    await bob.page.getByRole('button', { name: `Unblock @${alice.name}` }).click();
    await expect(bob.page.getByText('Unblocked.')).toBeVisible();
    await closeDialog(bob.page);
    await expect(alice.page.getByLabel('Message', { exact: true })).toBeVisible();
    // Unblocking does not send the held message by itself.
    await expect(retryButton(alice.page)).toBeVisible();
    await roundTrip(bob, alice, 'Synthetic note after the unblock.');
    expect(puts.length).toBe(stopped);
    await expect(said(bob.page, 'Synthetic note queued before a block.')).toHaveCount(0);
    await retryButton(alice.page).click();
    await once(bob.page, 'Synthetic note queued before a block.');
    await once(alice.page, 'Synthetic note queued before a block.');
  });

  await test.step('read indicators off: delivered, never read, across a lost reply and a restart', async () => {
    await bob.page.getByRole('button', { name: 'Open settings' }).first().click();
    const toggle = bob.page.getByLabel('Read indicators');
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await closeDialog(bob.page);
    let lost = 0;
    await alice.page.route(messagePut, async (route: Route) => {
      if (lost++ > 0) return route.continue();
      await route.fetch();
      await route.abort('connectionreset');
    });
    await send(alice.page, 'Synthetic note read with indicators off.');
    await once(bob.page, 'Synthetic note read with indicators off.');
    await alice.page.unroute(messagePut);
    await expect(alice.page.getByText('Delivered', { exact: true })).toBeVisible();
    await live.restart();
    await roundTrip(bob, alice, 'Synthetic reply with indicators off.');
    await alice.page.reload();
    await openWith(alice, bob);
    await once(alice.page, 'Synthetic note read with indicators off.');
    await roundTrip(bob, alice, 'Synthetic second reply with indicators off.');
    await expect(alice.page.getByText('Read', { exact: true })).toHaveCount(0);
  });
});

test('a second tab takes over a queued message when the first tab closes', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  await connect(alice, bob, live);
  await alice.page.route(messagePut, (route) => route.abort('internetdisconnected'));
  await send(alice.page, 'Synthetic note handed to the second tab.');
  await expect(alice.page.getByText('· Queued')).toBeVisible();
  const second = await alice.context.newPage();
  const secondPuts = submissions(second);
  await second.goto(live.url + '/');
  await expect(second.getByText('CryptoChat is open in another tab')).toBeVisible();
  await alice.page.close();
  await expect(second.getByRole('button', { name: 'New chat' }).first()).toBeVisible({
    timeout: 30_000,
  });
  await once(bob.page, 'Synthetic note handed to the second tab.');
  await openWith({ ...alice, page: second }, bob);
  await once(second, 'Synthetic note handed to the second tab.');
  await expect(second.getByText('Read', { exact: true })).toBeVisible();
  expect(new Set(secondPuts).size).toBe(1);
});
