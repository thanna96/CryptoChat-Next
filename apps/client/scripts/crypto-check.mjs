#!/usr/bin/env node
/* global document, window */
// Checks the web crypto adapter in a real browser engine with two isolated persistent profiles
// (Alice and Bob). Their crypto requests and sync go through the in-memory relay from the
// verification proof. Synthetic people, `example.invalid` identifiers and loopback only.
//
//   node apps/client/scripts/crypto-check.mjs chromium|webkit [--export]
//
// Without --export the adapter's TypeScript is served with its types stripped. With --export a
// temporary route is added, the live build is exported with Expo, the route is removed again and
// the same checks run against the exported bundle and its vendor copy of the SDK.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { createRelay } from '../../../proofs/verification/relay.mjs';
import { olmContent, olmPosition } from '../src/platform/crypto/helpers.ts';
import { vendorCrypto } from './vendor-crypto.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const client = join(here, '..');
const engines = { chromium, webkit };
const engineName = process.argv[2];
const exportMode = process.argv.includes('--export');
const details = process.argv.includes('--details');
if (!engines[engineName]) {
  console.error('Usage: node apps/client/scripts/crypto-check.mjs chromium|webkit [--export]');
  process.exit(2);
}

const ALICE = '@alice:example.invalid';
const BOB = '@bob:example.invalid';
const CAROL = '@carol:example.invalid';
const ROOM = '!synthetic-conversation:example.invalid';
const WAITING_ID = randomUUID();
const MARKER = 'synthetic-marker-' + randomUUID().slice(0, 8);
const lines = [
  'Synthetic note for the adapter check.',
  'Zoë · 東京 · مرحبا · שלום · नमस्ते · 안녕하세요 · สวัสดี · Ελληνικά',
  'Combining: e\u0301 a\u0308 · emoji 👩🏽‍💻 🏳️‍🌈 · tab\tand trailing space ',
];
const longText = (who) =>
  [MARKER + ' from ' + who, ...Array.from({ length: 14 }, (_, i) => lines[i % 3] + ' ' + i)]
    .join('\n')
    .slice(0, 2000);

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
};

// -- Relay -----------------------------------------------------------------------------------

const relay = createRelay();
const traffic = [];

// Devices whose cross-signing uploads the relay drops, as a service listing a device that the
// account's identity never signed.
const unsignedDevices = new Set();
// Key claims the relay fails, as an interrupted Olm session setup.
let failClaims = 0;
// Keys the relay lists for a person instead of the current ones, as a service that lists a
// replaced identity again. Only Alice asks for them.
let relisted = null;
// Cross-signing identities uploaded by Alice's and Bob's own installations.
const identityUploads = () =>
  traffic.filter(
    (t) =>
      t.kind === 'signing_keys_upload' &&
      [ALICE, BOB].includes(t.user) &&
      !unsignedDevices.has(t.device),
  ).length;

function relayRequest({ user, device, kind, body, route }) {
  const sender = { user, device };
  traffic.push({ user, device, kind, text: JSON.stringify(body) });
  if (unsignedDevices.has(device) && ['signing_keys_upload', 'signatures_upload'].includes(kind)) {
    return {};
  }
  if (kind === 'keys_claim' && failClaims > 0) {
    failClaims -= 1;
    throw new Error('Synthetic claim failure');
  }
  switch (kind) {
    case 'keys_upload':
      return relay.keysUpload(sender, body);
    case 'keys_query':
      return listKeys(relay.keysQuery(sender, body), sender);
    case 'keys_claim':
      return relay.keysClaim(sender, body);
    case 'signatures_upload':
      return relay.signaturesUpload(sender, body);
    case 'signing_keys_upload':
      return relay.signingKeysUpload(sender, body);
    case 'to_device':
      return relay.toDevice(sender, route.eventType, body);
    default:
      throw new Error('Unknown request kind');
  }
}

function listKeys(response, sender) {
  if (!relisted || sender.user !== ALICE) return response;
  const identity = ['master_keys', 'self_signing_keys'];
  for (const part of relisted.identityOnly ? identity : ['device_keys', ...identity]) {
    if (relisted.user in response[part])
      response[part][relisted.user] = structuredClone(relisted.keys[part][relisted.user]);
  }
  return response;
}

function relaySync({ user, device }) {
  const { events, changed, oneTimeKeyCount } = relay.sync(user, device);
  return {
    toDevice: events,
    deviceListsChanged: changed,
    oneTimeKeyCounts: { signed_curve25519: oneTimeKeyCount },
    unusedFallbackKeyTypes: ['signed_curve25519'],
  };
}

// Stands in for the service's rollback check: the highest crypto counter per store. A lower
// value at open is a restored older copy. See `stateHeader` in packages/contracts/src/live.ts.
const highs = new Map();
const stateLog = [];
function stateCheck({ store, generation, open }) {
  const high = highs.get(store) ?? 0;
  stateLog.push({ store, generation, open });
  if (open && generation < high) return { ok: false };
  highs.set(store, Math.max(high, generation));
  return { ok: true };
}

// -- Server ----------------------------------------------------------------------------------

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

async function staticFile(root, path) {
  const file = join(root, normalize(path));
  if (file !== root && !file.startsWith(root + sep)) return undefined;
  try {
    return (await stat(file)).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

async function startServer(exportDir) {
  let origin;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      const path = decodeURIComponent(url.pathname);
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
      );
      if (request.method === 'POST' && path.startsWith('/__relay/')) {
        if (request.headers.origin !== origin) return response.writeHead(403).end();
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result =
          path === '/__relay/sync'
            ? relaySync(payload)
            : path === '/__relay/state'
              ? stateCheck(payload)
              : relayRequest(payload);
        return response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(result ?? {}));
      }
      if (request.method !== 'GET') return response.writeHead(405).end();
      let file;
      let body;
      if (path.startsWith('/__harness/')) {
        file = await staticFile(join(here, 'crypto-check'), path.slice('/__harness/'.length));
      } else if (!exportMode && path === '/') {
        file = join(here, 'crypto-check', 'index.html');
      } else if (!exportMode && path.startsWith('/src/')) {
        file = await sourceFile(path.slice('/src/'.length));
        if (file) {
          body = stripTypeScriptTypes(await readFile(file, 'utf8'), { mode: 'strip' });
          return response.writeHead(200, { 'Content-Type': types['.js'] }).end(body);
        }
      } else if (!exportMode && path.startsWith('/vendor/')) {
        file = await staticFile(join(client, 'public', 'vendor'), path.slice('/vendor/'.length));
      } else if (exportMode) {
        file = await staticFile(exportDir, path.slice(1));
        if (!file && !extname(path)) file = join(exportDir, 'index.html');
      }
      if (!file) return response.writeHead(404).end();
      const content = await readFile(file);
      return response
        .writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' })
        .end(content);
    } catch (error) {
      if (!response.headersSent) response.writeHead(500).end(String(error?.message ?? error));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

// -- Export ----------------------------------------------------------------------------------

const probeRoute = join(client, 'src', 'app', 'crypto-check-probe.tsx');
const probeSource = `// Temporary route written by scripts/crypto-check.mjs --export. Never commit it.
import { useEffect } from 'react';
import { Text } from 'react-native';
import { createCryptoPort } from '../platform/crypto';

export default function CryptoCheckProbe() {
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

// -- Checks ----------------------------------------------------------------------------------

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok) });
  console.log((ok ? 'pass ' : 'FAIL ') + name + (detail && (details || !ok) ? ' · ' + detail : ''));
}

const json = (value) => JSON.stringify(value);

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'cryptochat-crypto-check-'));
  let server;
  const contexts = [];
  try {
    await vendorCrypto({ quiet: true });
    let exportDir;
    if (exportMode) {
      exportDir = join(work, 'export');
      console.log('Exporting the live web build with a temporary probe route…');
      await exportLive(exportDir);
      const wasm = await stat(
        join(exportDir, 'vendor/dist/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm'),
      );
      check('the export contains the vendor copy of the SDK', wasm.size > 1_000_000);
    }
    server = await startServer(exportDir);
    const engine = engines[engineName];
    const page = exportMode ? '/crypto-check-probe' : '/';

    async function profile(label, dir = label) {
      const context = await engine.launchPersistentContext(join(work, dir), { headless: true });
      contexts.push(context);
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === server.origin ? route.continue() : route.abort(),
      );
      const tab = context.pages()[0] ?? (await context.newPage());
      const errors = [];
      tab.on('pageerror', (error) => errors.push(String(error.message).slice(0, 200)));
      const person = { label, tab, errors };
      person.load = async () => {
        await tab.goto(server.origin + page);
        if (exportMode) {
          await tab.waitForFunction(() => document.body.dataset.probe === 'ready', null, {
            timeout: 30_000,
          });
          await tab.addScriptTag({ url: '/__harness/client.mjs', type: 'module' });
        }
        await tab.waitForFunction(() => document.body.dataset.ready === 'true', null, {
          timeout: 30_000,
        });
      };
      person.call = (method, ...args) =>
        tab.evaluate(([m, a]) => window.harness[m](...a), [method, args]);
      person.dir = join(work, dir);
      person.closeProfile = () => context.close();
      return person;
    }

    // Copies a closed profile directory, as a backup tool or a person copying files would.
    const copyProfile = async (from, to) => {
      await rm(join(work, to), { recursive: true, force: true });
      await cp(join(work, from), join(work, to), { recursive: true });
    };
    // Closes a person's browser and opens it again from a profile directory.
    async function reopen(person, dir) {
      await person.closeProfile();
      const next = await profile(person.label, dir);
      Object.assign(person, next);
      await person.load();
      return person;
    }

    const alice = await profile('alice');
    const bob = await profile('bob');
    const people = [alice, bob];
    await alice.load();
    await bob.load();

    const retired = [];
    async function settle() {
      let quiet = 0;
      for (let round = 0; round < 60 && quiet < 2; round += 1) {
        // Nobody syncs a retired installation, so drop what the relay queues for it.
        for (const slot of retired) relay.sync(slot.user, slot.device);
        let moved = 0;
        for (const person of people) {
          const result = await person.call('sync');
          if (!('ok' in result)) throw new Error(person.label + ' sync: ' + json(result));
          moved += result.ok;
        }
        quiet = moved === 0 && !relay.pending() ? quiet + 1 : 0;
      }
      if (quiet < 2) throw new Error('The relay did not settle');
    }

    const view = (person, id) => person.call('view', id);
    const incomingFlow = async (person) => {
      const ids = await person.call('flows');
      for (const id of ids.reverse()) {
        const flow = await view(person, id);
        if (flow.incoming && flow.state !== 'cancelled' && flow.state !== 'done') return flow;
      }
      return undefined;
    };

    // Starts a verification from Alice and brings both sides to the comparison.
    async function compare(from, to, toUser) {
      const requested = await from.call('request', toUser);
      if (!requested.ok) throw new Error('request: ' + json(requested));
      await settle();
      const incoming = await incomingFlow(to);
      if (!incoming) throw new Error('The verification request did not arrive');
      const accepted = await to.call('act', incoming.id, 'accept');
      if (!('ok' in accepted)) throw new Error('accept: ' + json(accepted));
      await settle();
      return { a: requested.ok, b: incoming.id };
    }

    const envelope = (senderUserId, ciphertext, messageId = randomUUID()) => ({
      roomId: ROOM,
      senderUserId,
      messageId,
      acceptedAt: Math.floor(Date.now() / 1000),
      ciphertext,
    });

    async function exchange(label, from, fromUser, to, toUser) {
      const text = longText(fromUser) + '\n' + label;
      const messageId = randomUUID();
      const sent = await from.call('encrypt', ROOM, toUser, text, messageId);
      if (!('ok' in sent)) return { error: sent };
      const item = envelope(fromUser, sent.ok, messageId);
      await settle();
      const got = await to.call('decrypt', item);
      return { text, got: got.ok, envelope: item, error: got.ok ? undefined : got };
    }
    const positionOf = (content) =>
      Object.values(olmContent(content).ciphertext).map((m) => olmPosition(m))[0];

    const stores = { alice: 'alice-' + randomUUID(), bob: 'bob-' + randomUUID() };
    const ids = { alice: 'ALICEDEV', bob: 'BOBDEV' };

    // 8b. Restored copies of closed profiles. A full copy holds every database of the origin, as
    // copying the profile folder does. A partial restore puts back only the SDK's two databases,
    // as a tool restoring single files could in WebKit, where each database is its own file.
    async function restores() {
      const dirs = { alice: 'alice', bob: 'bob' };
      const user = { alice: ALICE, bob: BOB };
      const openAs = (person, who, options = {}) =>
        person.call('open', {
          userId: user[who],
          deviceId: ids[who],
          storeName: stores[who],
          ...options,
        });
      const sdkDatabases = (who) => [
        stores[who] + '::matrix-sdk-crypto',
        stores[who] + '::matrix-sdk-crypto-meta',
      ];
      const sentBy = (who) => traffic.filter((t) => t.user === user[who]).length;
      // Closes the person's browser, copies the folder, and opens the person again from `dir`.
      async function swap(person, who, copyTo, dir = dirs[who]) {
        await person.call('close');
        await person.closeProfile();
        if (copyTo) await copyProfile(dirs[who], copyTo);
        dirs[who] = dir;
        await reopen(person, dir);
      }
      async function side(who, dir) {
        const person = await profile(who + '-' + dir, dir);
        await person.load();
        return person;
      }

      // A. Retained ciphertext. A copy of Bob without the guard's list of received messages shows
      // the SDK's own verdict on a message Bob already handled. The verified key stays, or the
      // SDK would not be asked at all.
      const kept = await exchange('retained', alice, ALICE, bob, BOB);
      check('the retained message was read once', kept.got === kept.text, json(kept.error));
      await swap(bob, 'bob', 'bob-guardless');
      await openAs(bob, 'bob');
      {
        const copy = await side('bob', 'bob-guardless');
        const cleared = await copy.call(
          'clearStore',
          stores.bob + '::cryptochat-guard',
          'received',
        );
        const opened = await openAs(copy, 'bob', { check: false });
        const sdk = await copy.call('decrypt', kept.envelope);
        check(
          'retained ciphertext: the SDK itself refuses a message it already decrypted',
          cleared.ok && opened.ok && sdk.error === 'undecryptable' && !sdk.ok,
          json([cleared, opened, sdk]),
        );
        await copy.closeProfile();
      }

      // B. Full restore of the receiver.
      await swap(bob, 'bob', 'bob-before');
      check('Bob reopens with the service check', (await openAs(bob, 'bob')).ok);
      const later = await exchange('after the copy', alice, ALICE, bob, BOB);
      check('Bob read a message after the copy', later.got === later.text, json(later.error));
      await swap(bob, 'bob', 'bob-now', 'bob-before');
      const before = sentBy('bob');
      const refused = await openAs(bob, 'bob');
      check(
        'full restore of the receiver: the older copy is refused before the SDK sends anything',
        refused.error === 'state_rolled_back' && sentBy('bob') === before,
        json(refused),
      );
      {
        const opened = await openAs(bob, 'bob', { check: false });
        const reread = await bob.call('decrypt', later.envelope);
        check(
          'remaining exposure: run without the check, the older copy reads a message handled after it was taken',
          opened.ok && reread.ok === later.text,
          json(reread.error),
        );
        const earlier = await bob.call('decrypt', kept.envelope);
        check(
          'the older copy still cannot read a message handled before it was taken',
          earlier.error === 'undecryptable' && !earlier.ok,
          json(earlier),
        );
      }
      await swap(bob, 'bob', null, 'bob-now');
      check('the current copy of Bob opens with the check', (await openAs(bob, 'bob')).ok);

      // C. Full restore of the sender.
      await swap(alice, 'alice', 'alice-before');
      check('Alice reopens with the service check', (await openAs(alice, 'alice')).ok);
      const sent = await exchange('sent after the copy', alice, ALICE, bob, BOB);
      check('Bob read Alice’s message', sent.got === sent.text, json(sent.error));
      const used = positionOf(sent.envelope.ciphertext);
      await swap(alice, 'alice', 'alice-now', 'alice-before');
      const quiet = sentBy('alice');
      const stopped = await openAs(alice, 'alice');
      check(
        'full restore of the sender: the older copy is refused before the SDK sends anything',
        stopped.error === 'state_rolled_back' && sentBy('alice') === quiet,
        json(stopped),
      );
      {
        await openAs(alice, 'alice', { check: false });
        const again = await alice.call('encrypt', ROOM, BOB, 'synthetic other text', randomUUID());
        const position = again.ok && positionOf(again.ok);
        check(
          'what the check prevents: run without it, the older copy encrypts at a used chain index',
          position && position.ratchetKey === used.ratchetKey && position.index === used.index,
          json([position, used]),
        );
      }
      await swap(alice, 'alice', null, 'alice-now');
      check('the current copy of Alice opens with the check', (await openAs(alice, 'alice')).ok);

      // D. Partial restore of the sender's SDK databases, in a copy of Alice's profile.
      await swap(alice, 'alice', 'alice-partial');
      {
        const copy = await side('alice', 'alice-partial');
        const saved = await copy.call('snapshot', sdkDatabases('alice'), 'sdk');
        await openAs(copy, 'alice', { check: false });
        const first = await copy.call('encrypt', ROOM, BOB, 'synthetic first text', randomUUID());
        await copy.load();
        const put = await copy.call('restore', 'sdk');
        const opened = await openAs(copy, 'alice', { check: false });
        const mark = traffic.length;
        const reuse = await copy.call('encrypt', ROOM, BOB, 'synthetic second text', randomUUID());
        const after = await copy.call('encrypt', ROOM, BOB, 'synthetic third text', randomUUID());
        check(
          'partial restore of the sender: the guard refuses the reused chain index before anything leaves',
          saved.ok > 0 &&
            first.ok &&
            put.ok?.length === 2 &&
            opened.ok &&
            reuse.error === 'rolled_back' &&
            !reuse.ok &&
            !traffic.slice(mark).some((t) => t.kind === 'to_device'),
          json([saved, put, opened, reuse]),
        );
        check(
          'the rolled back session refuses every later call',
          after.error === 'rolled_back',
          json(after),
        );
        await copy.closeProfile();
      }
      await openAs(alice, 'alice');

      // E. Partial restore of the receiver's SDK databases, in a copy of Bob's profile.
      await swap(bob, 'bob', 'bob-partial');
      await bob.call('close');
      await bob.closeProfile();
      {
        const copy = await side('bob', 'bob-partial');
        await copy.call('snapshot', sdkDatabases('bob'), 'sdk');
        await openAs(copy, 'bob', { check: false });
        const text = 'synthetic text for the partial restore';
        const id = randomUUID();
        const out = await alice.call('encrypt', ROOM, BOB, text, id);
        const item = envelope(ALICE, out.ok, id);
        const read = await copy.call('decrypt', item);
        await copy.load();
        await copy.call('restore', 'sdk');
        await openAs(copy, 'bob', { check: false });
        const same = await copy.call('decrypt', item);
        const renamed = await copy.call('decrypt', envelope(ALICE, out.ok));
        check(
          'partial restore of the receiver: the guard refuses a handled message again',
          read.ok === text &&
            same.error === 'undecryptable' &&
            renamed.error === 'replayed' &&
            !same.ok &&
            !renamed.ok,
          json([read.error, same, renamed]),
        );
        await copy.load();
        const cleared = await copy.call(
          'clearStore',
          stores.bob + '::cryptochat-guard',
          'received',
        );
        await openAs(copy, 'bob', { check: false });
        const bare = await copy.call('decrypt', item);
        check(
          'without that record, the restored SDK databases read the handled message again',
          cleared.ok && bare.ok === text,
          json([cleared, bare.error]),
        );
        await copy.closeProfile();
      }
      await reopen(bob, dirs.bob);
      check('Bob opens again after the partial restore checks', (await openAs(bob, 'bob')).ok);
    }

    // 1. Open and key upload.
    relay.register(ALICE, ids.alice);
    relay.register(BOB, ids.bob);
    const openA = await alice.call('open', {
      userId: ALICE,
      deviceId: ids.alice,
      storeName: stores.alice,
    });
    const openB = await bob.call('open', { userId: BOB, deviceId: ids.bob, storeName: stores.bob });
    check('Alice and Bob open their stores', openA.ok && openB.ok, json([openA, openB]));
    const kinds = (user) => new Set(traffic.filter((t) => t.user === user).map((t) => t.kind));
    check(
      'both upload device keys, one-time keys and a cross-signing identity',
      [ALICE, BOB].every((u) =>
        ['keys_upload', 'signing_keys_upload', 'signatures_upload'].every((k) => kinds(u).has(k)),
      ),
    );
    await settle();
    const dbs = await alice.call('databases');
    check(
      'the store is persisted in IndexedDB under the store name',
      dbs.ok?.includes(stores.alice + '::matrix-sdk-crypto'),
      json(dbs),
    );
    const firstView = [await alice.call('peer', BOB), await bob.call('peer', ALICE)];
    check(
      'each sees the other as known and unverified',
      firstView.every((p) => p.ok?.known && !p.ok.verified && !p.ok.changed),
      json(firstView),
    );

    // 2. Refusal before verification.
    const early = await alice.call(
      'encrypt',
      ROOM,
      BOB,
      'synthetic text before verification',
      randomUUID(),
    );
    check('encrypt is refused before verification', early.error === 'not_verified', json(early));
    check(
      'nothing encrypted left before verification',
      !traffic.some((t) => t.kind === 'to_device' && t.text.includes('m.room.encrypted')),
    );

    // 3. Mismatch.
    {
      const { a, b } = await compare(alice, bob, BOB);
      const [va, vb] = [await view(alice, a), await view(bob, b)];
      check(
        'mismatch run: both reach the comparison',
        va.state === 'comparing' && vb.state === 'comparing',
        json([va.state, vb.state]),
      );
      await bob.call('act', b, 'reportMismatch');
      await settle();
      const [ca, cb] = [await view(alice, a), await view(bob, b)];
      check(
        'a reported mismatch cancels both sides with m.mismatched_sas',
        ca.state === 'cancelled' &&
          cb.state === 'cancelled' &&
          ca.cancelCode === 'm.mismatched_sas' &&
          cb.cancelCode === 'm.mismatched_sas',
        json([ca.state, ca.cancelCode, cb.state, cb.cancelCode]),
      );
      const peers = [await alice.call('peer', BOB), await bob.call('peer', ALICE)];
      check(
        'the mismatch verifies nobody',
        peers.every((p) => p.ok && !p.ok.verified),
        json(peers),
      );
    }

    // 4. Cancellation after one confirmation.
    {
      const { a, b } = await compare(alice, bob, BOB);
      await alice.call('act', a, 'confirmMatch');
      await settle();
      const [wa, wb] = [await view(alice, a), await view(bob, b)];
      check(
        'cancel run: Alice waits after confirming, Bob still compares',
        wa.state === 'waiting' && wb.state === 'comparing',
        json([wa.state, wb.state]),
      );
      await alice.call('act', a, 'cancel');
      await settle();
      const [ca, cb] = [await view(alice, a), await view(bob, b)];
      check(
        'a cancellation ends both sides with m.user',
        ca.state === 'cancelled' &&
          cb.state === 'cancelled' &&
          ca.cancelCode === 'm.user' &&
          cb.cancelCode === 'm.user',
        json([ca.state, ca.cancelCode, cb.state, cb.cancelCode]),
      );
      const peers = [await alice.call('peer', BOB), await bob.call('peer', ALICE)];
      check(
        'the cancellation verifies nobody',
        peers.every((p) => p.ok && !p.ok.verified),
        json(peers),
      );
      const refused = await bob.call(
        'encrypt',
        ROOM,
        ALICE,
        'synthetic text after cancel',
        randomUUID(),
      );
      check('encrypt is still refused', refused.error === 'not_verified', json(refused));
    }

    // 5. Mutual SAS verification.
    async function verify(left, leftUser, right, rightUser, label, rightTrusts = false) {
      const { a, b } = await compare(left, right, rightUser);
      const [va, vb] = [await view(left, a), await view(right, b)];
      check(
        label + ': both compare the same seven emoji and three numbers',
        va.state === 'comparing' &&
          vb.state === 'comparing' &&
          va.emoji?.length === 7 &&
          json(va.emoji) === json(vb.emoji) &&
          va.decimals?.length === 3 &&
          json(va.decimals) === json(vb.decimals),
        json([va.emoji?.map((e) => e.symbol), va.decimals, vb.decimals]),
      );
      await left.call('act', a, 'confirmMatch');
      await settle();
      const [ha, hb] = [await view(left, a), await view(right, b)];
      const half = [await left.call('peer', rightUser), await right.call('peer', leftUser)];
      check(
        label + ': one confirmation completes neither side',
        ha.state === 'waiting' &&
          hb.state === 'comparing' &&
          !half[0].ok.verified &&
          half[1].ok.verified === rightTrusts,
        json([ha.state, hb.state, half]),
      );
      await right.call('act', b, 'confirmMatch');
      await settle();
      const [da, db] = [await view(left, a), await view(right, b)];
      check(
        label + ': both sides are done after both confirm',
        da.state === 'done' && db.state === 'done',
        json([da.state, db.state]),
      );
      check(
        label + ': the contact is verified as soon as the comparison is done',
        da.atDone?.verified === true && db.atDone?.verified === true,
        json([da.atDone, db.atDone]),
      );
      check(
        label + ': subscribers heard the changes',
        da.changes > 0 && db.changes > 0,
        json([da.changes, db.changes]),
      );
      const done = [await left.call('peer', rightUser), await right.call('peer', leftUser)];
      check(
        label + ': each now reports the other verified and unchanged',
        done.every((p) => p.ok?.known && p.ok.verified && !p.ok.changed),
        json(done),
      );
    }
    await verify(alice, ALICE, bob, BOB, 'verification');
    // What the relay listed for Bob's first identity, for the relisting check in part 9.
    const firstKeys = structuredClone(
      relay.keysQuery({ user: ALICE, device: ids.alice }, { device_keys: { [BOB]: [] } }),
    );

    // 6. Encrypt and decrypt both ways.
    const uses = (who) => ({
      claims: traffic.filter((t) => t.user === who && t.kind === 'keys_claim').length,
      toDevice: traffic.filter((t) => t.user === who && t.kind === 'to_device').length,
    });
    const usedBefore = { alice: uses(ALICE), bob: uses(BOB) };
    const usedSince = (who, key) => {
      const now = uses(who);
      return {
        claims: now.claims - usedBefore[key].claims,
        toDevice: now.toDevice - usedBefore[key].toDevice,
      };
    };
    const toBob = await exchange('first', alice, ALICE, bob, BOB);
    const firstUse = usedSince(ALICE, 'alice');
    check(
      'Bob decrypts Alice’s long multiline Unicode text exactly',
      toBob.got === toBob.text,
      json(toBob.error),
    );
    const toAlice = await exchange('first reply', bob, BOB, alice, ALICE);
    check(
      'Alice decrypts Bob’s long multiline Unicode text exactly',
      toAlice.got === toAlice.text,
      json(toAlice.error),
    );
    check(
      'the relay never saw readable text',
      !traffic.some((t) => t.text.includes(MARKER)) &&
        !json(toBob.envelope?.ciphertext).includes(MARKER),
    );
    check(
      'the ciphertext is Olm content for Bob’s one installation, not a Megolm room event',
      toBob.envelope?.ciphertext?.algorithm === 'm.olm.v1.curve25519-aes-sha2' &&
        Object.keys(toBob.envelope.ciphertext.ciphertext).length === 1,
      json(Object.keys(toBob.envelope?.ciphertext ?? {})),
    );
    const replyUse = usedSince(BOB, 'bob');
    for (let i = 0; i < 10; i += 1) {
      await exchange('ordinary ' + i, alice, ALICE, bob, BOB);
      await exchange('ordinary reply ' + i, bob, BOB, alice, ALICE);
    }
    const conversationUse = { alice: usedSince(ALICE, 'alice'), bob: usedSince(BOB, 'bob') };
    console.log('limits: ' + json({ firstUse, replyUse, conversationUse }));
    check(
      'a first message claims one key and sends no to-device event',
      firstUse.claims === 1 && firstUse.toDevice === 0,
      json(firstUse),
    );
    check(
      'the reply and 20 more messages claim no key and send no to-device event',
      replyUse.claims === 0 &&
        conversationUse.alice.claims === 1 &&
        conversationUse.bob.claims === 0 &&
        conversationUse.alice.toDevice === 0 &&
        conversationUse.bob.toDevice === 0,
      json({ replyUse, conversationUse }),
    );
    check(
      'no room key or other encrypted to-device event was sent',
      !traffic.some((t) => t.kind === 'to_device' && t.text.includes('m.olm.v1')),
      json(traffic.filter((t) => t.kind === 'to_device').map((t) => t.text.slice(0, 80))),
    );

    // 7. Tampering, forgery, binding and replay.
    {
      const original = toBob.envelope;
      const flip = (content) => {
        const [recipient, message] = Object.entries(content.ciphertext)[0];
        const body = message.body;
        const at = Math.floor(body.length / 2);
        const changed = body.slice(0, at) + (body[at] === 'A' ? 'B' : 'A') + body.slice(at + 1);
        return { ...content, ciphertext: { [recipient]: { ...message, body: changed } } };
      };
      // A fresh message, altered before Bob ever sees the genuine one: the SDK's own verdict.
      const text = 'synthetic text that will be altered';
      const id = randomUUID();
      const sent = await alice.call('encrypt', ROOM, BOB, text, id);
      const tampered = await bob.call('decrypt', envelope(ALICE, flip(sent.ok), id));
      check('altered ciphertext is rejected', tampered.error === 'undecryptable', json(tampered));
      const genuine = await bob.call('decrypt', envelope(ALICE, sent.ok, id));
      check(
        'the genuine message still decrypts after the altered copy',
        genuine.ok === text,
        json(genuine.error),
      );
      check('the rejection carries no text', !json(tampered).includes(MARKER));
      const forged = await bob.call('decrypt', { ...envelope(BOB, original.ciphertext) });
      check('a forged sender is rejected', forged.error === 'undecryptable', json(forged));
      // A third verified contact. A message from Alice delivered inside Carol's conversation.
      const carol = await profile('carol');
      await carol.load();
      people.push(carol);
      relay.register(CAROL, 'CAROLDEV');
      const openC = await carol.call('open', {
        userId: CAROL,
        deviceId: 'CAROLDEV',
        storeName: 'carol-' + randomUUID(),
      });
      check('a third person opens a store', openC.ok, json(openC));
      await settle();
      await verify(bob, BOB, carol, CAROL, 'third contact');
      const crossId = randomUUID();
      const crossText = 'synthetic text sent to Bob by Alice';
      const cross = await alice.call('encrypt', ROOM, BOB, crossText, crossId);
      const asCarol = await bob.call('decrypt', {
        ...envelope(CAROL, cross.ok, crossId),
        roomId: '!carol-conversation:example.invalid',
      });
      check(
        'a verified contact’s message delivered in another verified contact’s conversation is refused',
        asCarol.error === 'undecryptable' && !asCarol.ok,
        json(asCarol),
      );
      const asAlice = await bob.call('decrypt', envelope(ALICE, cross.ok, crossId));
      check(
        'the refusal cost no key: the same message still decrypts in its own conversation',
        asAlice.ok === crossText,
        json(asAlice),
      );
      // Bob has no Olm session with Carol yet. A failed session setup refuses, sends nothing
      // and leaves nothing readable, and the next attempt sets the session up.
      failClaims = 1;
      const quiet = traffic.filter((t) => t.user === BOB && t.kind === 'to_device').length;
      const setupText = 'synthetic text while the session setup fails';
      const failedSetup = await bob.call('encrypt', ROOM, CAROL, setupText, randomUUID());
      check(
        'a failed Olm session setup refuses with no ciphertext and no text',
        !('ok' in failedSetup) && !json(failedSetup).includes('synthetic') && failClaims === 0,
        json(failedSetup),
      );
      check(
        'nothing left Bob and no readable text reached the relay',
        traffic.filter((t) => t.user === BOB && t.kind === 'to_device').length === quiet &&
          !traffic.some((t) => t.text.includes(setupText)),
      );
      const setupId = randomUUID();
      const retried = await bob.call('encrypt', ROOM, CAROL, setupText, setupId);
      const readByCarol = await carol.call('decrypt', envelope(BOB, retried.ok, setupId));
      check(
        'the next attempt sets the session up and Carol reads it',
        readByCarol.ok === setupText,
        json([retried.error, readByCarol.error]),
      );
      people.splice(people.indexOf(carol), 1);
      retired.push({ user: CAROL, device: 'CAROLDEV' });
      await carol.closeProfile();

      // A device the service lists under Bob that Bob's identity never signed.
      const extra = await profile('bob-extra');
      await extra.load();
      unsignedDevices.add('BOBEXTRA');
      relay.register(BOB, 'BOBEXTRA');
      await extra.call('open', {
        userId: BOB,
        deviceId: 'BOBEXTRA',
        storeName: 'bob-extra-' + randomUUID(),
      });
      const claimsBefore = traffic.filter((t) => t.kind === 'keys_claim').length;
      const toDeviceBefore = traffic.filter((t) => t.kind === 'to_device').length;
      const listed = await alice.call(
        'encrypt',
        ROOM,
        BOB,
        'synthetic text with an extra device',
        randomUUID(),
      );
      check(
        'two listed devices, one never signed by the identity: encrypt is refused',
        listed.error === 'unsigned_device' && !json(listed).includes('synthetic text'),
        json(listed),
      );
      check(
        'the refusal claimed no key and sent nothing',
        traffic.filter((t) => t.kind === 'keys_claim').length === claimsBefore &&
          traffic.filter((t) => t.kind === 'to_device').length === toDeviceBefore,
      );
      relay.remove(BOB, 'BOBEXTRA');
      retired.push({ user: BOB, device: 'BOBEXTRA' });
      await extra.closeProfile();
      await settle();
      const restoredOne = await exchange('after the extra device left', alice, ALICE, bob, BOB);
      check(
        'once the service lists one device again, messages flow',
        restoredOne.got === restoredOne.text,
        json(restoredOne.error),
      );
      // Binding: the payload names its conversation and message ID inside the encryption.
      const boundId = randomUUID();
      const bound = await alice.call('encrypt', ROOM, BOB, 'synthetic bound text', boundId);
      const moved = await bob.call('decrypt', {
        ...envelope(ALICE, bound.ok, boundId),
        roomId: '!another-conversation:example.invalid',
      });
      check(
        'a ciphertext delivered under another conversation is not shown',
        moved.error === 'undecryptable' && !moved.ok,
        json(moved),
      );
      const renamed = await alice.call(
        'encrypt',
        ROOM,
        BOB,
        'synthetic renamed text',
        randomUUID(),
      );
      const relabelled = await bob.call('decrypt', envelope(ALICE, renamed.ok, randomUUID()));
      check(
        'a ciphertext delivered under another message ID is not shown',
        relabelled.error === 'undecryptable' && !relabelled.ok,
        json(relabelled),
      );
      const again = await bob.call('decrypt', original);
      check(
        'the same envelope again is refused: the SDK deleted its key on the first decryption',
        again.error === 'undecryptable' && !again.ok,
        json(again),
      );
      const replay = await bob.call('decrypt', envelope(ALICE, original.ciphertext));
      check(
        'the same ciphertext under a new message ID is refused as a replay',
        replay.error === 'replayed',
        json(replay),
      );
      const own = await alice.call('decrypt', envelope(BOB, original.ciphertext));
      check(
        'the sender cannot decrypt its own ciphertext',
        own.error === 'undecryptable' && !own.ok,
        json(own),
      );
      const garbage = await bob.call(
        'decrypt',
        envelope(ALICE, { algorithm: 'm.olm.v1.curve25519-aes-sha2' }),
      );
      check('malformed ciphertext is rejected', garbage.error === 'undecryptable', json(garbage));
      const megolm = await bob.call(
        'decrypt',
        envelope(ALICE, { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'AwgA', session_id: 'S' }),
      );
      check('Megolm content is no longer accepted', megolm.error === 'undecryptable', json(megolm));
    }

    // 8. Reload and continue.
    {
      for (const person of people) await person.load();
      const reopened = [
        await alice.call('open', { userId: ALICE, deviceId: ids.alice, storeName: stores.alice }),
        await bob.call('open', { userId: BOB, deviceId: ids.bob, storeName: stores.bob }),
      ];
      check(
        'both stores reopen after a reload',
        reopened.every((r) => r.ok),
        json(reopened),
      );
      check('reopening uploads no new cross-signing identity', identityUploads() === 2);
      await settle();
      const peers = [await alice.call('peer', BOB), await bob.call('peer', ALICE)];
      check(
        'trust persists across the reload',
        peers.every((p) => p.ok?.verified && !p.ok.changed),
        json(peers),
      );
      const out = await exchange('after reload', alice, ALICE, bob, BOB);
      const back = await exchange('reply after reload', bob, BOB, alice, ALICE);
      check(
        'the conversation continues both ways without a new verification',
        out.got === out.text && back.got === back.text,
        json([out.error, back.error]),
      );
      const old = await bob.call('decrypt', toBob.envelope);
      check(
        'a handled envelope stays unreadable after the reload',
        old.error === 'undecryptable' && !old.ok,
        json(old),
      );
      const replay = await bob.call('decrypt', envelope(ALICE, toBob.envelope.ciphertext));
      check('the guard record survives the reload', replay.error === 'replayed', json(replay));
    }

    // 8b. Forward secrecy and restored profiles.
    await restores();

    // 9. Identity change: Bob enrolls a new installation.
    {
      await bob.call('close');
      const early = await bob.call('destroy', stores.bob);
      check(
        'deleting an open store asks for a reload',
        early.error === 'reload_required',
        json(early),
      );
      relay.remove(BOB, ids.bob);
      retired.push({ user: BOB, device: ids.bob });
      await bob.load();
      const oldStore = stores.bob;
      stores.bob = 'bob-' + randomUUID();
      // The service picks installation IDs. This one equals the replaced identity's key, the worst
      // case for the comparison in which that identity is listed again.
      ids.bob = Object.values(firstKeys.master_keys[BOB].keys)[0];
      relay.register(BOB, ids.bob);
      const opened = await bob.call('open', {
        userId: BOB,
        deviceId: ids.bob,
        storeName: stores.bob,
      });
      check(
        'Bob’s new installation opens with a new identity',
        opened.ok && identityUploads() === 3,
        json(opened),
      );
      // Alice has not synced since. Encrypting must still notice the new identity.
      const aliceTraffic = () =>
        traffic.filter((t) => t.user === ALICE && ['to_device', 'keys_claim'].includes(t.kind))
          .length;
      const quietBefore = aliceTraffic();
      const beforeSync = await alice.call(
        'encrypt',
        ROOM,
        BOB,
        'synthetic text before a sync',
        randomUUID(),
      );
      check(
        'encrypt right after the contact replaced, before any sync, is refused',
        beforeSync.error === 'changed' && !json(beforeSync).includes('synthetic text'),
        json(beforeSync),
      );
      check(
        'no ciphertext left Alice for the replaced device',
        aliceTraffic() === quietBefore,
        json(traffic.slice(-3)),
      );
      const remaining = await bob.call('databases');
      check(
        'the retired store was deleted after the reload',
        remaining.ok && !remaining.ok.some((name) => name.startsWith(oldStore)),
        json(remaining),
      );
      await settle();
      const changed = await alice.call('peer', BOB);
      check(
        'Alice sees Bob’s identity as changed',
        changed.ok?.known && !changed.ok.verified && changed.ok.changed,
        json(changed),
      );
      const held = await alice.call(
        'encrypt',
        ROOM,
        BOB,
        'synthetic text for a changed identity',
        randomUUID(),
      );
      check('encrypt to the changed identity is refused', held.error === 'changed', json(held));
      const fresh = await bob.call('peer', ALICE);
      check(
        'Bob’s new installation does not trust Alice yet',
        fresh.ok?.known && !fresh.ok.verified,
        json(fresh),
      );
      await verify(alice, ALICE, bob, BOB, 'fresh verification');
      const out = await exchange('after replacement', alice, ALICE, bob, BOB);
      const back = await exchange('reply after replacement', bob, BOB, alice, ALICE);
      check(
        'the conversation resumes both ways after the fresh verification',
        out.got === out.text && back.got === back.text,
        json([out.error, back.error]),
      );
      // The service lists the replaced identity again. Alice signed it once, so the SDK still
      // trusts it. Only the key she verified last may count.
      relisted = { user: BOB, keys: firstKeys };
      const relistedView = await alice.call('peer', BOB);
      check(
        'a replaced identity that is listed again counts as changed',
        relistedView.ok?.known && !relistedView.ok.verified && relistedView.ok.changed,
        json(relistedView),
      );
      const toOld = await alice.call('encrypt', ROOM, BOB, 'synthetic text', randomUUID());
      check('encrypt to the replaced identity is refused', toOld.error === 'changed', json(toOld));
      relisted = null;
      const currentView = await alice.call('peer', BOB);
      check(
        'the current identity needs a fresh verification after that',
        currentView.ok && !currentView.ok.verified && currentView.ok.changed,
        json(currentView),
      );
      // A real comparison with Bob's new installation while the service lists the replaced
      // identity beside it. Both people see the same emoji, but Bob never vouched for that key.
      relisted = { user: BOB, keys: firstKeys, identityOnly: true };
      const mixed = await compare(alice, bob, BOB);
      await alice.call('act', mixed.a, 'confirmMatch');
      await settle();
      await bob.call('act', mixed.b, 'confirmMatch');
      await settle();
      const mixedState = [(await view(alice, mixed.a)).state, (await view(bob, mixed.b)).state];
      const mixedView = await alice.call('peer', BOB);
      check(
        'a comparison verifies no identity the contact did not vouch for',
        mixedView.ok?.known && !mixedView.ok.verified && mixedView.ok.changed,
        json([mixedState, mixedView]),
      );
      relisted = { user: BOB, keys: firstKeys };
      const toMixed = await alice.call('encrypt', ROOM, BOB, 'synthetic text', randomUUID());
      check(
        'encrypt to the replaced installation is refused after that comparison',
        toMixed.error === 'changed',
        json(toMixed),
      );
      relisted = null;
      await verify(alice, ALICE, bob, BOB, 'verification after a relisted identity', true);
      const resumed = await exchange('after a relisted identity', alice, ALICE, bob, BOB);
      // Confirming a comparison ends the earlier trust until this one is complete.
      await verify(alice, ALICE, bob, BOB, 'verifying a trusted contact again', true);
      // The service ends the comparison itself after Bob confirmed. Alice confirmed nothing.
      relisted = { user: BOB, keys: firstKeys };
      await alice.call('peer', BOB);
      relisted = null;
      const ended = await compare(alice, bob, BOB);
      const waiting = await bob.call('encrypt', ROOM, ALICE, 'synthetic waiting text', WAITING_ID);
      await bob.call('act', ended.b, 'confirmMatch');
      await settle();
      relay.toDevice({ user: BOB, device: ids.bob }, 'm.key.verification.done', {
        messages: { [ALICE]: { [ids.alice]: { transaction_id: ended.a } } },
      });
      await settle();
      const [endedView, endedPeer] = [await view(alice, ended.a), await alice.call('peer', BOB)];
      check(
        'a comparison this person never confirmed is not done and verifies nobody',
        endedView.state !== 'done' && endedPeer.ok && !endedPeer.ok.verified,
        json([endedView.state, endedPeer]),
      );
      const heldBack = await alice.call('decrypt', envelope(BOB, waiting.ok, WAITING_ID));
      check(
        'a message from a contact who must be verified again is left for later',
        heldBack.error === 'not_verified',
        json(heldBack),
      );
      await alice.call('act', ended.a, 'cancel');
      await settle();
      // An unreadable event beside the genuine closing one must not hide it.
      const plainSync = relay.sync;
      relay.sync = (user, device) => {
        const result = plainSync(user, device);
        if (result.events.some((event) => event?.type === 'm.key.verification.mac'))
          result.events.unshift(null);
        return result;
      };
      await verify(alice, ALICE, bob, BOB, 'verification beside an unreadable event');
      relay.sync = plainSync;
      const readLater = await alice.call('decrypt', envelope(BOB, waiting.ok, WAITING_ID));
      check(
        'that message is readable after the fresh verification',
        readLater.ok === 'synthetic waiting text',
        json(readLater),
      );
      check('messages flow again', resumed.got === resumed.text, json(resumed.error));
      const lost = await bob.call('decrypt', toBob.envelope);
      check(
        'the new installation cannot read the old history',
        lost.error === 'undecryptable' && !lost.ok,
        json(lost),
      );
    }

    const errors = people.flatMap((p) => p.errors);
    check('no uncaught page errors', errors.length === 0, json(errors));
  } catch (error) {
    check('the check ran to completion', false, String(error?.stack ?? error).slice(0, 800));
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await server?.close();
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
