#!/usr/bin/env node
/* global document, window */
// Checks the web crypto adapter through the real local service. A disposable PostgreSQL cluster
// and the service start on an ephemeral port with the adjustable clock. Synthetic accounts are
// created through the HTTP API. Two isolated persistent browser profiles load the adapter with
// `send` wired to the real `/api/crypto/*` endpoints and sync driven by `GET /api/sync`.
// Invented people, `example.invalid` addresses and loopback only.
//
//   node scripts/live-check.mjs chromium|webkit [--export] [--details]
//
// Without --export the adapter's TypeScript is served with its types stripped. With --export the
// live build is exported with a temporary probe route, which is removed again, and the service
// serves that export, including its vendor copy of the SDK.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { systemClock } from '../apps/service/src/clock.ts';
import { startCluster } from '../apps/service/src/cluster.ts';
import { relaxedRateLimits } from '../apps/service/src/context.ts';
import { startService } from '../apps/service/src/service.ts';
import { vendorCrypto, vendorDir } from '../apps/client/scripts/vendor-crypto.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const client = join(root, 'apps', 'client');
const engines = { chromium, webkit };
const engineName = process.argv[2];
const exportMode = process.argv.includes('--export');
const details = process.argv.includes('--details');
if (!engines[engineName]) {
  console.error('Usage: node scripts/live-check.mjs chromium|webkit [--export] [--details]');
  process.exit(2);
}

const DAY = 24 * 3600;
const WEEK = 7 * DAY;
const MARKER = 'synthetic-marker-' + randomUUID().slice(0, 8);
const lines = [
  'Synthetic note for the live check.',
  'Zoë · 東京 · مرحبا · שלום · नमस्ते · 안녕하세요 · สวัสดี · Ελληνικά',
  'Combining: e\u0301 a\u0308 · emoji 👩🏽‍💻 🏳️‍🌈 · tab\tand trailing space ',
];
const longText = (who, label) =>
  [MARKER + ' from ' + who + ' · ' + label, ...lines.flatMap((l, i) => [l + ' ' + i, l])]
    .concat(Array.from({ length: 10 }, (_, i) => lines[i % 3] + ' ' + i))
    .join('\n')
    .slice(0, 2000);

const json = (value) => JSON.stringify(value);
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok) });
  console.log((ok ? 'pass ' : 'FAIL ') + name + (detail && (details || !ok) ? ' · ' + detail : ''));
}

// -- Source and export -------------------------------------------------------------------------

async function sourceFile(path) {
  const base = join(client, 'src', normalize(path));
  if (!base.startsWith(join(client, 'src') + sep)) return undefined;
  for (const candidate of [base, base + '.ts', base + '.tsx', join(base, 'index.ts')]) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

const probeRoute = join(client, 'src', 'app', 'live-check-probe.tsx');
const probeSource = `// Temporary route written by scripts/live-check.mjs --export. Never commit it.
import { useEffect } from 'react';
import { Text } from 'react-native';
import { createCryptoPort } from '../platform/crypto';

export default function LiveCheckProbe() {
  useEffect(() => {
    (globalThis as { __cryptochatCreateCryptoPort?: unknown }).__cryptochatCreateCryptoPort =
      createCryptoPort;
    document.body.dataset.probe = 'ready';
  }, []);
  return <Text>Crypto adapter probe</Text>;
}
`;

async function exportLive(outputDir) {
  await writeFile(probeRoute, probeSource, { flag: 'wx' });
  try {
    const child = spawn(
      'npx',
      ['expo', 'export', '--platform', 'web', '--output-dir', outputDir, '--clear'],
      {
        cwd: client,
        env: { ...process.env, EXPO_PUBLIC_CRYPTOCHAT_MODE: 'live', CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('expo export failed\n' + log.slice(-2000));
  } finally {
    await rm(probeRoute, { force: true });
  }
}

/** Builds the web root the real service serves: the harness, plus the SDK or the export. */
async function prepareWebRoot(work) {
  await vendorCrypto({ quiet: true });
  const web = join(work, 'web');
  if (exportMode) {
    console.log('Exporting the live web build with a temporary probe route…');
    await exportLive(web);
  } else {
    await mkdir(web, { recursive: true });
    await cp(join(here, 'live-check', 'index.html'), join(web, 'index.html'));
    await cp(vendorDir, join(web, 'vendor', 'dist', 'matrix-sdk-crypto-wasm'), {
      recursive: true,
    });
  }
  await mkdir(join(web, '__live-check'), { recursive: true });
  await cp(join(here, 'live-check', 'client.mjs'), join(web, '__live-check', 'client.mjs'));
  return web;
}

// -- Service helpers ---------------------------------------------------------------------------

function uuid7(seconds) {
  const ms = BigInt(seconds) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const hex = ms.toString(16).padStart(12, '0');
  const random = randomUUID().replaceAll('-', '');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-7' +
    random.slice(13, 16) +
    '-' +
    ((parseInt(random[16], 16) & 0x3) | 0x8).toString(16) +
    random.slice(17, 20) +
    '-' +
    random.slice(20, 32)
  );
}

function serviceClient(base) {
  async function call(method, path, { body, session } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (session) headers.authorization = 'Bearer ' + session;
    const response = await fetch(base + '/api' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  async function expect(status, method, path, options) {
    const result = await call(method, path, options);
    if (result.status !== status) {
      throw new Error(`${method} ${path} answered ${result.status} ${json(result.body)}`);
    }
    return result.body;
  }
  async function code(email) {
    const { messages } = await (await fetch(base + '/dev/mail.json')).json();
    const message = messages.find((m) => m.to === email);
    if (!message) throw new Error('No code in the mail sink for ' + email);
    return message.code;
  }
  async function grant(email) {
    await expect(202, 'POST', '/auth/code', { body: { email } });
    return expect(200, 'POST', '/auth/verify', { body: { email, code: await code(email) } });
  }
  async function now() {
    return (await (await fetch(base + '/dev/clock')).json()).now;
  }
  async function advance(seconds) {
    const response = await fetch(base + '/dev/clock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: json({ advance: seconds }),
    });
    return (await response.json()).now;
  }
  return { call, expect, grant, now, advance };
}

// -- Main --------------------------------------------------------------------------------------

async function main() {
  // Short path: the cluster's socket directory lives under /tmp separately.
  const work = await mkdtemp(join(tmpdir(), 'cryptochat-live-check-'));
  const contexts = [];
  let cluster;
  let service;
  try {
    const web = await prepareWebRoot(work);
    if (exportMode) {
      const wasm = await stat(
        join(web, 'vendor/dist/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm'),
      );
      check('the export contains the vendor copy of the SDK', wasm.size > 1_000_000);
    }
    cluster = startCluster(join(work, 'postgres'), { log: join(work, 'postgres.log') });
    service = await startService({
      databaseHost: cluster.socket,
      database: cluster.database,
      databaseUser: cluster.user,
      port: 0,
      mailSink: true,
      adjustableClock: true,
      clock: systemClock(),
      sweepMs: 0,
      webRoot: web,
      rateLimits: relaxedRateLimits,
    });
    const origin = service.url;
    const db = service.context.db;
    const api = serviceClient(origin);
    console.log(`Service on ${origin} with a disposable cluster`);

    const wasmResponse = await fetch(
      origin + '/vendor/dist/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm',
    );
    check(
      'the service serves the SDK’s .wasm as application/wasm',
      wasmResponse.ok && wasmResponse.headers.get('content-type') === 'application/wasm',
      json([wasmResponse.status, wasmResponse.headers.get('content-type')]),
    );
    await wasmResponse.arrayBuffer();

    // 1. Accounts, installations and the contact request, purely through the HTTP API.
    async function account(name) {
      const email = name + '@example.invalid';
      const signedIn = await api.grant(email);
      await api.expect(201, 'POST', '/account', {
        body: { grant: signedIn.grant, username: name },
      });
      const enrolled = await api.expect(201, 'POST', '/installations', {
        body: { grant: signedIn.grant, requestId: randomUUID(), kind: 'browser' },
      });
      return { name, email, ...fromEnrollment(enrolled) };
    }
    const fromEnrollment = (enrolled) => ({
      session: enrolled.session,
      accountId: enrolled.accountId,
      installationId: enrolled.installation.installationId,
      generation: enrolled.installation.generation,
      userId: enrolled.cryptoUserId,
      deviceId: enrolled.cryptoDeviceId,
      storeName: 'store-' + enrolled.installation.installationId,
    });
    const a = await account('alice_' + randomUUID().slice(0, 6));
    const b = await account('bob_' + randomUUID().slice(0, 6));
    const asked = await api.expect(201, 'POST', '/contacts', {
      session: a.session,
      body: { username: b.name },
    });
    const conversation = asked.conversationId;
    const roomId = asked.roomId;
    const accepted = await api.expect(200, 'POST', `/contacts/${conversation}/accept`, {
      session: b.session,
    });
    check(
      'two synthetic accounts are created and connected through the HTTP API',
      accepted.state === 'accepted' && !accepted.canMessage,
      json(accepted),
    );

    // 2. Browser profiles.
    const engine = engines[engineName];
    const pagePath = exportMode ? '/live-check-probe' : '/';
    async function profile(label, person) {
      const context = await engine.launchPersistentContext(join(work, 'profile-' + label), {
        headless: true,
      });
      contexts.push(context);
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!exportMode && url.pathname.startsWith('/src/')) {
          const file = await sourceFile(decodeURIComponent(url.pathname.slice('/src/'.length)));
          if (!file) return route.fulfill({ status: 404 });
          return route.fulfill({
            status: 200,
            contentType: 'text/javascript; charset=utf-8',
            body: stripTypeScriptTypes(await readFile(file, 'utf8'), { mode: 'strip' }),
          });
        }
        return route.continue();
      });
      const tab = context.pages()[0] ?? (await context.newPage());
      const errors = [];
      tab.on('pageerror', (error) => errors.push(String(error.message).slice(0, 200)));
      const p = { label, tab, errors, context, ...person };
      p.load = async () => {
        await tab.goto(origin + pagePath);
        if (exportMode) {
          await tab.waitForFunction(() => document.body.dataset.probe === 'ready', null, {
            timeout: 60_000,
          });
          await tab.addScriptTag({ url: '/__live-check/client.mjs', type: 'module' });
        }
        await tab.waitForFunction(() => document.body.dataset.ready === 'true', null, {
          timeout: 30_000,
        });
      };
      p.call = (method, ...args) =>
        tab.evaluate(([m, x]) => window.harness[m](...x), [method, args]);
      p.open = () =>
        p.call('open', {
          userId: p.userId,
          deviceId: p.deviceId,
          storeName: p.storeName,
          session: p.session,
        });
      return p;
    }
    let alice = await profile('alice', a);
    const bob = await profile('bob', b);
    let people = [alice, bob];
    await alice.load();
    await bob.load();

    async function settle() {
      let quiet = 0;
      for (let round = 0; round < 80 && quiet < 2; round += 1) {
        let moved = 0;
        for (const person of people) {
          const result = await person.call('sync', 0);
          if (!('ok' in result)) throw new Error(person.label + ' sync: ' + json(result));
          moved += result.ok.moved + result.ok.messages;
        }
        quiet = moved === 0 ? quiet + 1 : 0;
      }
      if (quiet < 2) throw new Error('Sync did not settle');
    }
    const contactOf = async (person) =>
      (await person.call('contacts')).find((c) => c.conversationId === conversation);

    // 3. Open and key upload.
    const opened = [await alice.open(), await bob.open()];
    check(
      'Alice and Bob open their stores',
      opened.every((o) => o.ok),
      json(opened),
    );
    const kinds = [await alice.call('sentKinds'), await bob.call('sentKinds')];
    check(
      'the service accepts device keys, one-time keys and a cross-signing identity from both',
      kinds.every((k) =>
        ['keys_upload', 'signing_keys_upload', 'signatures_upload'].every((x) => k.includes(x)),
      ),
      json(kinds),
    );
    {
      const counts = await db.query(
        `select (select count(*)::int from device_keys) as devices,
                (select count(*)::int from one_time_keys) as otks,
                (select count(*)::int from cross_signing_keys) as cross`,
      );
      const row = counts.rows[0];
      check(
        'the service stores both device keys, one-time keys and six cross-signing keys',
        row.devices === 2 && row.otks > 0 && row.cross === 6,
        json(row),
      );
    }
    await settle();
    const firstView = [await alice.call('peer', b.userId), await bob.call('peer', a.userId)];
    check(
      'each sees the other’s keys through the service as known and unverified',
      firstView.every((p) => p.ok?.known && !p.ok.verified && !p.ok.changed),
      json(firstView),
    );

    // 4. Refusals before verification.
    const early = await alice.call(
      'encrypt',
      roomId,
      b.userId,
      'synthetic text before',
      uuid7(await api.now()),
    );
    check('the adapter refuses to encrypt before verification', early.error === 'not_verified');
    const earlySend = await api.call(
      'PUT',
      `/conversations/${conversation}/messages/${uuid7(await api.now())}`,
      { session: a.session, body: { ciphertext: { algorithm: 'm.megolm.v1.aes-sha2' } } },
    );
    check(
      'the service refuses a message before mutual verification',
      earlySend.status === 403 && earlySend.body?.error?.code === 'not_verified',
      json(earlySend),
    );

    // 5. SAS verification through the service's to-device queue.
    const view = (person, id) => person.call('view', id);
    async function incomingFlow(person) {
      const ids = await person.call('flows');
      for (const id of ids.reverse()) {
        const flow = await view(person, id);
        if (flow.incoming && flow.state !== 'cancelled' && flow.state !== 'done') return flow;
      }
      return undefined;
    }
    async function verify(left, right, label) {
      const requested = await left.call('request', right.userId);
      if (!requested.ok) throw new Error(label + ' request: ' + json(requested));
      await settle();
      const incoming = await incomingFlow(right);
      if (!incoming) {
        const queued = await service.context.db.query(
          'select installation_id, event from to_device order by seq',
        );
        throw new Error(
          label +
            ': the request did not arrive through the service ' +
            json({
              requested: requested.ok,
              flows: await right.call('flows'),
              got: await right.call('received'),
              sentA: await left.call('sentKinds'),
              queued: queued.rows,
            }).slice(0, 3000),
        );
      }
      const acceptedFlow = await right.call('act', incoming.id, 'accept');
      if (!('ok' in acceptedFlow)) throw new Error(label + ' accept: ' + json(acceptedFlow));
      await settle();
      const [va, vb] = [await view(left, requested.ok), await view(right, incoming.id)];
      check(
        label + ': both compare the same seven emoji and three numbers',
        va.state === 'comparing' &&
          vb.state === 'comparing' &&
          va.emoji?.length === 7 &&
          json(va.emoji) === json(vb.emoji) &&
          va.decimals?.length === 3 &&
          json(va.decimals) === json(vb.decimals),
        json([va.state, vb.state, va.emoji?.map((e) => e.symbol), va.decimals, vb.decimals]),
      );
      await left.call('act', requested.ok, 'confirmMatch');
      await settle();
      const half = [await left.call('peer', right.userId), await right.call('peer', left.userId)];
      check(
        label + ': one confirmation verifies nobody',
        half.every((p) => p.ok && !p.ok.verified),
        json(half),
      );
      await right.call('act', incoming.id, 'confirmMatch');
      await settle();
      const [da, db2] = [await view(left, requested.ok), await view(right, incoming.id)];
      const done = [await left.call('peer', right.userId), await right.call('peer', left.userId)];
      check(
        label + ': both confirm and each reports the other verified',
        da.state === 'done' &&
          db2.state === 'done' &&
          done.every((p) => p.ok?.known && p.ok.verified && !p.ok.changed),
        json([da.state, db2.state, done]),
      );
    }
    await verify(alice, bob, 'verification');

    // 6. Service-side verification flags.
    async function markVerified(left, right, label) {
      const one = await api.call('POST', `/contacts/${conversation}/verified`, {
        session: left.session,
        body: { peerGeneration: right.generation },
      });
      const notYet = await api.call('GET', '/contacts', { session: right.session });
      const two = await api.call('POST', `/contacts/${conversation}/verified`, {
        session: right.session,
        body: { peerGeneration: left.generation },
      });
      const leftView = await api.call('GET', '/contacts', { session: left.session });
      const mine = leftView.body?.find((c) => c.conversationId === conversation);
      check(
        label + ': marking verified from both sides makes canMessage true, one side does not',
        one.status === 200 &&
          one.body.canMessage === false &&
          notYet.body?.find((c) => c.conversationId === conversation)?.canMessage === false &&
          two.status === 200 &&
          two.body.canMessage === true &&
          mine?.canMessage === true,
        json([one.body, two.body, mine]),
      );
    }
    await markVerified(alice, bob, 'verification');

    // 7. Messages both ways through the service.
    async function sendFrom(from, to, label) {
      const text = longText(from.label, label);
      const messageId = uuid7(await api.now());
      const sealed = await from.call('encrypt', roomId, to.userId, text, messageId);
      if (!('ok' in sealed)) return { text, error: sealed };
      const put = await from.call(
        'api',
        'PUT',
        `/conversations/${conversation}/messages/${messageId}`,
        {
          ciphertext: sealed.ok,
        },
      );
      return { text, messageId, put, ciphertext: sealed.ok };
    }
    async function receive(sent, from, to) {
      await settle();
      const envelope = (await to.call('inbox')).find((e) => e.messageId === sent.messageId);
      if (!envelope) return { envelope: undefined, got: { error: 'not_delivered' } };
      const got = await to.call('decrypt', {
        roomId,
        senderUserId: from.userId,
        messageId: envelope.messageId,
        acceptedAt: envelope.acceptedAt,
        ciphertext: envelope.ciphertext,
      });
      return { envelope, got };
    }
    const updateOf = async (person, id) =>
      (await person.call('updates')).find((u) => u.messageId === id);

    const first = await sendFrom(alice, bob, 'first');
    check(
      'the service accepts Alice’s ciphertext with an unread deadline of seven days',
      first.put?.ok &&
        first.put.ok.messageId === first.messageId &&
        first.put.ok.deadline === first.put.ok.acceptedAt + WEEK,
      json(first.put ?? first.error),
    );
    const firstIn = await receive(first, alice, bob);
    check(
      'Bob receives the envelope through sync and decrypts the long multiline Unicode text',
      firstIn.got.ok === first.text,
      json(firstIn.got.error ? firstIn.got : firstIn.envelope?.messageId),
    );
    await settle();
    {
      // The PUT reply is the sender's acceptance. An update may follow, but never ahead of a receipt.
      const before = await updateOf(alice, first.messageId);
      check(
        'Alice’s message shows nothing beyond sent before any receipt',
        before === undefined || before.status === 'sent',
        json(before),
      );
    }
    const delivered = await bob.call('api', 'POST', `/messages/${first.messageId}/delivered`);
    await settle();
    check(
      'Bob’s delivered receipt shows as delivered for Alice',
      'ok' in delivered && (await updateOf(alice, first.messageId))?.status === 'delivered',
      json([delivered, await updateOf(alice, first.messageId)]),
    );
    const readAt = await api.now();
    const readResult = await bob.call('api', 'POST', `/messages/${first.messageId}/read`, {
      readAt,
    });
    await settle();
    const afterRead = await updateOf(alice, first.messageId);
    check(
      'Bob’s read receipt shows as read for Alice',
      readResult.ok?.outcome === 'recorded' && afterRead?.status === 'read',
      json([readResult, afterRead]),
    );
    check(
      'the read moves the deadline to read time plus seven days for both sides',
      readResult.ok?.deadline === readAt + WEEK &&
        afterRead?.deadline === readAt + WEEK &&
        (await updateOf(bob, first.messageId))?.deadline === readAt + WEEK,
      json([readAt + WEEK, readResult.ok, afterRead]),
    );

    const off = await alice.call('api', 'PUT', '/me/preferences', { readIndicators: false });
    check('Alice turns read indicators off', off.ok?.readIndicators === false, json(off));
    const reply = await sendFrom(bob, alice, 'reply');
    const replyIn = await receive(reply, bob, alice);
    check(
      'Alice receives and decrypts Bob’s long multiline Unicode reply',
      reply.put?.ok && replyIn.got.ok === reply.text,
      json([reply.put ?? reply.error, replyIn.got.error ? replyIn.got : 'ok']),
    );
    await alice.call('api', 'POST', `/messages/${reply.messageId}/delivered`);
    const replyRead = await alice.call('api', 'POST', `/messages/${reply.messageId}/read`, {
      readAt: await api.now(),
    });
    await settle();
    const replyUpdate = await updateOf(bob, reply.messageId);
    check(
      'with Alice’s indicators off, Bob sees delivered and never read',
      replyRead.ok?.outcome === 'recorded' && replyUpdate?.status === 'delivered',
      json([replyRead, replyUpdate]),
    );
    check(
      'the hidden read still moves the shared deadline',
      replyUpdate?.deadline === replyRead.ok?.deadline &&
        replyRead.ok.deadline > reply.put.ok.acceptedAt,
      json([replyUpdate, replyRead]),
    );

    // 8. Expiry: advance past the first message's read deadline.
    {
      const target = readAt + WEEK + 5;
      await api.advance(target - (await api.now()));
      await settle();
      const [ua, ub] = [
        await updateOf(alice, first.messageId),
        await updateOf(bob, first.messageId),
      ];
      check(
        'past the deadline both sides get cleared for the message',
        ua?.cleared === true && ub?.cleared === true,
        json([ua, ub]),
      );
      const row = await db.query('select ciphertext, cleared from messages where id = $1', [
        first.messageId,
      ]);
      check(
        'the service copy of the envelope is gone',
        row.rows[0] === undefined || (row.rows[0].ciphertext === null && row.rows[0].cleared),
        json(row.rows[0]),
      );
    }

    // 9. Reload both profiles and continue without a new verification.
    {
      for (const person of people) await person.load();
      const reopened = [await alice.open(), await bob.open()];
      check(
        'both stores reopen after a reload',
        reopened.every((r) => r.ok),
        json(reopened),
      );
      await settle();
      const peers = [await alice.call('peer', b.userId), await bob.call('peer', a.userId)];
      check(
        'trust persists across the reload',
        peers.every((p) => p.ok?.verified && !p.ok.changed),
        json(peers),
      );
      const out = await sendFrom(alice, bob, 'after reload');
      const outIn = await receive(out, alice, bob);
      const back = await sendFrom(bob, alice, 'reply after reload');
      const backIn = await receive(back, bob, alice);
      check(
        'the conversation continues both ways after the reload without re-verification',
        outIn.got.ok === out.text && backIn.got.ok === back.text,
        json([out.put ?? out.error, outIn.got.error, back.put ?? back.error, backIn.got.error]),
      );
    }

    // 10. Replacement: Bob enrolls a new installation in a new profile.
    {
      // An envelope for Bob's old installation that it never fetches.
      const stranded = await sendFrom(alice, bob, 'stranded');
      check('Alice sends one more message Bob never fetches', stranded.put?.ok, json(stranded.put));
      // Bob's old installation fetches it but never confirms delivery, then waits in a long-poll.
      await bob.call('sync', 0);
      bob.call('longPoll', 20);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const signedIn = await api.grant(b.email);
      check(
        'a new sign-in sees the active installation',
        signedIn.installation?.installationId === b.installationId,
        json(signedIn.installation),
      );
      const refused = await api.call('POST', '/installations', {
        body: { grant: signedIn.grant, requestId: randomUUID(), kind: 'browser' },
      });
      check(
        'enrolling without an explicit replacement is refused with installation_active',
        refused.status === 409 && refused.body?.error?.code === 'installation_active',
        json(refused),
      );
      const replaced = await api.call('POST', '/installations', {
        body: {
          grant: signedIn.grant,
          requestId: randomUUID(),
          kind: 'browser',
          replace: {
            installationId: b.installationId,
            generation: b.generation,
            acknowledgeReset: true,
          },
        },
      });
      check(
        'an explicit replacement enrolls a new installation and generation',
        replaced.status === 201 &&
          replaced.body.replaced === true &&
          replaced.body.installation.generation === b.generation + 1 &&
          replaced.body.cryptoDeviceId !== b.deviceId,
        json(replaced.body),
      );
      const poll = await bob.call('pollResult');
      check(
        'the old installation’s open long-poll ends with 401 installation_retired',
        poll.status === 401 && poll.error === 'installation_retired',
        json(poll),
      );
      const oldMe = await api.call('GET', '/me', { session: b.session });
      const oldSync = await bob.call('sync', 0);
      check(
        'every later call from the old installation gets 401 installation_retired',
        oldMe.status === 401 &&
          oldMe.body?.error?.code === 'installation_retired' &&
          oldSync.status === 401 &&
          oldSync.error === 'installation_retired',
        json([oldMe, oldSync]),
      );

      people = [alice];
      await settle();
      const contact = await contactOf(alice);
      check(
        'Alice’s contact for Bob can no longer message',
        contact && contact.canMessage === false && contact.peerGeneration === b.generation + 1,
        json(contact),
      );
      const strandedUpdate = await updateOf(alice, stranded.messageId);
      check(
        'Alice learns the stranded envelope was cleared',
        strandedUpdate?.cleared === true,
        json(strandedUpdate),
      );

      const b2 = { ...b, ...fromEnrollment(replaced.body) };
      const bob2 = await profile('bob-replacement', b2);
      people = [alice, bob2];
      await bob2.load();
      const opened2 = await bob2.open();
      check('Bob’s replacement opens a new store and identity', opened2.ok, json(opened2));
      await settle();
      const changed = await alice.call('peer', b2.userId);
      check(
        'Alice’s adapter reports Bob’s identity as changed',
        changed.ok?.known && !changed.ok.verified && changed.ok.changed,
        json(changed),
      );
      const held = await alice.call(
        'encrypt',
        roomId,
        b2.userId,
        'synthetic text for changed',
        uuid7(await api.now()),
      );
      check(
        'Alice’s adapter refuses to encrypt to the changed identity',
        held.error === 'changed',
        json(held),
      );
      const heldSend = await api.call(
        'PUT',
        `/conversations/${conversation}/messages/${uuid7(await api.now())}`,
        { session: a.session, body: { ciphertext: { algorithm: 'm.megolm.v1.aes-sha2' } } },
      );
      check(
        'the service refuses messages until both verify again',
        heldSend.status === 403 && heldSend.body?.error?.code === 'not_verified',
        json(heldSend),
      );
      const inbox2 = await bob2.call('inbox');
      check(
        'the stranded envelope for the old installation never reaches the new one',
        !inbox2.some((e) => e.messageId === stranded.messageId),
        json(inbox2.map((e) => e.messageId)),
      );

      await verify(alice, bob2, 'fresh verification');
      await markVerified(alice, bob2, 'fresh verification');
      const out = await sendFrom(alice, bob2, 'after replacement');
      const outIn = await receive(out, alice, bob2);
      const back = await sendFrom(bob2, alice, 'reply after replacement');
      const backIn = await receive(back, bob2, alice);
      check(
        'a fresh verification restores messaging both ways',
        outIn.got.ok === out.text && backIn.got.ok === back.text,
        json([out.put ?? out.error, outIn.got.error, back.put ?? back.error, backIn.got.error]),
      );
      const late = await bob2.call('inbox');
      check(
        'the stranded envelope still never reached the new installation',
        !late.some((e) => e.messageId === stranded.messageId),
      );

      // 10b. Restored older profiles through the real service. Both closed profiles are copied,
      // the conversation moves on, then each copy is opened next to the current profile.
      await alice.call('close');
      await bob2.call('close');
      await alice.context.close();
      await bob2.context.close();
      const dir = (label) => join(work, 'profile-' + label);
      await cp(dir('alice'), dir('alice-before'), { recursive: true });
      await cp(dir('bob-replacement'), dir('bob-before'), { recursive: true });
      alice = await profile('alice', a);
      const bob3 = await profile('bob-replacement', b2);
      people = [alice, bob3];
      await alice.load();
      await bob3.load();
      const back2 = [await alice.open(), await bob3.open()];
      check(
        'both current profiles reopen and pass the rollback check',
        back2.every((r) => r.ok),
        json(back2),
      );
      await settle();
      const after = await sendFrom(alice, bob3, 'after the copies');
      const afterIn = await receive(after, alice, bob3);
      check(
        'Bob reads a message sent after the copies were taken',
        afterIn.got.ok === after.text,
        json(afterIn.got.error ? afterIn.got : 'ok'),
      );
      const retained = await bob3.call('decrypt', {
        roomId,
        senderUserId: a.userId,
        messageId: after.messageId,
        acceptedAt: afterIn.envelope.acceptedAt,
        ciphertext: afterIn.envelope.ciphertext,
      });
      check(
        'the retained ciphertext of a handled message is refused: the SDK deleted its key',
        retained.error === 'undecryptable' && !retained.ok,
        json(retained),
      );
      await bob3.call('api', 'POST', `/messages/${after.messageId}/delivered`);
      await settle();
      const marks = await db.query(
        `select id, state_crypto::int as crypto, status from installations
         where id = any($1::uuid[]) order by id`,
        [[a.installationId, b2.installationId]],
      );
      check(
        'the service holds both crypto counters above zero',
        marks.rows.length === 2 && marks.rows.every((r) => r.crypto > 0 && r.status === 'active'),
        json(marks.rows),
      );

      // Alice's current profile waits in a long-poll while her older copy opens.
      alice.call('longPoll', 20);
      while (service.context.waiters.listenerCount(a.accountId) === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const oldAlice = await profile('alice-before', a);
      await oldAlice.load();
      const refusedAlice = await oldAlice.open();
      check(
        'Alice’s older copy is refused with state_rolled_back before its SDK sends anything',
        refusedAlice.error === 'state_rolled_back' &&
          refusedAlice.status === 401 &&
          (await oldAlice.call('sentKinds')).length === 0,
        json(refusedAlice),
      );
      const ended = await alice.call('pollResult');
      check(
        'the current profile’s open long-poll ends with installation_retired',
        ended.status === 401 && ended.error === 'installation_retired',
        json(ended),
      );
      const oldBob = await profile('bob-before', b2);
      await oldBob.load();
      const refusedBob = await oldBob.open();
      check(
        'Bob’s older copy, which never saw the later message, is refused the same way',
        refusedBob.error === 'state_rolled_back' && (await oldBob.call('sentKinds')).length === 0,
        json(refusedBob),
      );
      const retiredRows = await db.query(
        'select status from installations where id = any($1::uuid[])',
        [[a.installationId, b2.installationId]],
      );
      const currentMe = await api.call('GET', '/me', { session: b2.session });
      check(
        'both installations are retired and every later call from either copy is refused',
        retiredRows.rows.every((r) => r.status === 'retired') &&
          currentMe.status === 401 &&
          currentMe.body?.error?.code === 'installation_retired',
        json([retiredRows.rows, currentMe]),
      );
      const fresh = await api.grant(a.email);
      check(
        'a new sign-in finds no active installation, so it enrolls fresh without a replacement',
        fresh.installation === null,
        json(fresh.installation),
      );
    }

    // 11. The database never holds readable text.
    {
      const tables = await db.query(
        "select tablename from pg_tables where schemaname = 'public' order by tablename",
      );
      const hits = [];
      for (const { tablename } of tables.rows) {
        const found = await db.query(
          `select count(*)::int as n from "${tablename}" t where row_to_json(t)::text like $1`,
          ['%' + MARKER + '%'],
        );
        if (found.rows[0].n) hits.push(tablename);
      }
      check(
        'no table in the service database contains the readable marker text',
        tables.rows.length > 10 && hits.length === 0,
        json(hits),
      );
    }

    const errors = [alice, bob].flatMap((p) => p.errors);
    check('no uncaught page errors', errors.length === 0, json(errors));
  } catch (error) {
    check('the check ran to completion', false, String(error?.stack ?? error).slice(0, 1200));
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await service?.close().catch(() => undefined);
    try {
      cluster?.stop();
    } catch (error) {
      console.error('Could not stop the cluster:', error.message);
    }
    await rm(work, { recursive: true, force: true });
    await rm(probeRoute, { force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(
    `${engineName}${exportMode ? ' (exported build)' : ''}: ${results.length - failed} passed, ${failed} failed`,
  );
  process.exitCode = failed === 0 && results.length > 0 ? 0 : 1;
}

process.on('SIGINT', async () => {
  await rm(probeRoute, { force: true });
  process.exit(130);
});

await main();
