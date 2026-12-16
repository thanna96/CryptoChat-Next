// Runs one supported candidate, the Matrix Rust crypto WASM binding, end to end between two
// synthetic people. Each person has one installation: one persistent browser profile with the
// SDK's IndexedDB store. The driver stages the checksum-pinned release in a temporary directory,
// serves it from loopback, forcibly exits its own test browsers at chosen boundaries and
// removes every profile, snapshot and staged file afterwards.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, webkit } from '@playwright/test';
import { withProfile } from '../interop/interruptions/process.mjs';
import { createDelivery } from './delivery.mjs';
import { markerEncodings, materialOf, reusedMaterial } from './megolm.mjs';
import {
  completePass,
  longText,
  recorder,
  sanitizePath,
  SCENARIOS,
  utf8Length,
  verdict,
} from './plan.mjs';
import { serve } from './server.mjs';

const engines = { chromium, webkit };
const which = process.argv[2];
const details = process.argv.includes('--details');
if (!Object.hasOwn(engines, which) || process.platform === 'win32') {
  throw Error('Choose chromium or webkit on a POSIX host.');
}
const engine = engines[which];
const here = import.meta.dirname;

const ALICE = '@alice:example.invalid';
const BOB = '@bob:example.invalid';
const MALLORY = '@mallory:example.invalid';
const STORE = 'candidate';

const alice = { dir: 'alice', user: ALICE, device: 'ALICEWEB', peerUser: BOB };
const bob = { dir: 'bob', user: BOB, device: 'BOBWEB', peerUser: ALICE };
const bobNew = { dir: 'bob-new', user: BOB, device: 'BOBNEWWEB', peerUser: ALICE };
for (const person of [alice, bob, bobNew]) person.passphrase = randomUUID();

let work;
let server;
let delivery;
let kills = 0;
let environment;

// --- Profile sessions ----------------------------------------------------------------------

async function session(person, body, { create = false, closed = false } = {}) {
  return withProfile(engine, join(work, person.dir), server.url, async (tab) => {
    // A closed session loads the page without opening the SDK or the app database.
    if (closed) return body({ person, call: tab.call });
    const state = await tab.call('open', {
      user: person.user,
      device: person.device,
      peerUser: person.peerUser,
      storeName: STORE,
      passphrase: person.passphrase,
      create,
    });
    environment ??= {
      browser: which + ' ' + tab.version,
      userAgent: state.userAgent,
      versions: state.versions,
    };
    let killed = false;
    const handle = {
      person,
      state,
      call: tab.call,
      async kill() {
        killed = true;
        await tab.kill();
        kills += 1;
      },
    };
    const result = await body(handle);
    if (!killed) await tab.call('close');
    return result;
  });
}

const both = (a, b, body, optionsA, optionsB = optionsA) =>
  session(a, (first) => session(b, (second) => body(first, second), optionsB), optionsA);

// Starts an action that stops at a named boundary, then kills the browser there.
async function interrupt(handle, action, ...args) {
  let returned = false;
  const pending = handle.call(action, ...args).then(
    () => (returned = true),
    () => {},
  );
  let paused = null;
  for (let attempt = 0; attempt < 400 && !paused; attempt += 1) {
    if (returned) throw Error(action + ' returned without reaching its stop');
    paused = await handle.call('peek');
    if (!paused) await delay(25);
  }
  if (!paused) throw Error('Stop not reached');
  await handle.kill();
  await pending;
  return paused;
}

async function settle(...handles) {
  for (let round = 0; round < 40; round += 1) {
    let busy = false;
    for (const handle of handles) if (await handle.call('step')) busy = true;
    if (!busy) return;
  }
  throw Error('Relay traffic did not settle');
}

async function send(from, to, text, options) {
  const id = await from.call('queue', text);
  const sent = await from.call('release', id, options);
  await settle(from, to);
  const outcomes = await to.call('receive');
  return { id, sent, outcomes };
}

const shownTexts = (outcomes) =>
  outcomes.filter((entry) => entry.outcome === 'shown').map((entry) => entry.text);

const identityOf = (state) => ({
  deviceId: state.deviceId,
  curve25519: state.curve25519,
  ed25519: state.ed25519,
  ownMaster: state.ownMaster,
});
const sameIdentity = (a, b) => JSON.stringify(identityOf(a)) === JSON.stringify(identityOf(b));
const trusted = (view) =>
  Boolean(
    view?.verified && !view.violation && view.devices.length === 1 && view.devices[0].verified,
  );

// Every ciphertext that reached the relay, grouped by sender device.
function submittedMaterial() {
  return delivery.submissions
    .filter((entry) => !entry.repeated)
    .map((entry) => {
      const content = JSON.parse(entry.content);
      return { ...materialOf(content), ciphertext: content.ciphertext, device: entry.device };
    });
}

async function scanProfile(name, marker) {
  const directory = join(work, name);
  const needles = markerEncodings(marker).map((bytes) => Buffer.from(bytes));
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const found = [];
  let files = 0;
  for (const entry of entries.filter((item) => item.isFile())) {
    files += 1;
    const path = join(entry.parentPath, entry.name);
    const bytes = await readFile(path);
    if (needles.some((needle) => bytes.includes(needle))) {
      found.push(sanitizePath(relative(directory, path)));
    }
  }
  return { files, found };
}

// --- Scenarios -----------------------------------------------------------------------------

const before = {};
const lost = []; // ciphertexts that existed only in memory when their browser was killed

async function journey(check) {
  for (const person of [alice, bob]) delivery.register(person.user, person.device);
  await both(
    alice,
    bob,
    async (a, b) => {
      check(
        'each profile creates its own cross-signing identity',
        a.state.crossSigning.every(Boolean) && b.state.crossSigning.every(Boolean),
      );
      await settle(a, b);
      const early = [await a.call('view'), await b.call('view')];
      check(
        'each sees one unverified installation for the other',
        early.every((v) => v && !v.verified && v.devices.length === 1 && !v.devices[0].verified),
      );
      const firstText = longText('Queued by Alice before verification');
      const replyText = longText('Queued by Bob before verification');
      const queued = await a.call('queue', firstText);
      const queuedBack = await b.call('queue', replyText);
      const held = await a.call('release', queued);
      check(
        'Alice’s queued send is held before verification',
        held.held === 'identity not verified',
        held.held,
      );

      const flow = await a.call('requestVerification', ['SasV1']);
      await settle(a, b);
      await b.call('acceptVerification', flow, ['SasV1']);
      await settle(a, b);
      await a.call('startSas', flow);
      await settle(a, b);
      await b.call('acceptSas', flow);
      await settle(a, b);
      const codes = [await a.call('sasCodes', flow), await b.call('sasCodes', flow)];
      check(
        'both installations show the same seven emoji and decimals',
        codes[0].emoji?.length === 7 &&
          JSON.stringify(codes[0]) === JSON.stringify(codes[1]) &&
          codes[0].decimals?.length === 3,
      );
      await a.call('confirmSas', flow);
      await settle(a, b);
      const half = [await a.call('view'), await b.call('view')];
      check(
        'one confirmation verifies neither side',
        !half[0].verified && !half[1].verified && !(await a.call('flowState', flow)).done,
      );
      const stillHeld = [await a.call('release', queued), await b.call('release', queuedBack)];
      check(
        'both queued sends stay held after one confirmation',
        stillHeld.every((entry) => entry.held === 'identity not verified'),
        stillHeld.map((entry) => entry.held).join(', '),
      );
      await b.call('confirmSas', flow);
      await settle(a, b);
      const flows = [await a.call('flowState', flow), await b.call('flowState', flow)];
      const views = [await a.call('view'), await b.call('view')];
      check(
        'after both confirm, each trusts the other’s identity and installation',
        flows.every((f) => f.done) && views.every(trusted),
      );

      const out = await a.call('release', queued);
      await settle(a, b);
      const first = await b.call('receive');
      check(
        'Alice’s held send is released and Bob decrypts the exact text',
        !out.held && shownTexts(first).join() === firstText && first[0].shield === 'None',
        out.held ?? first.map((entry) => entry.outcome + ' ' + entry.shield).join(),
      );
      const back = await b.call('release', queuedBack);
      await settle(a, b);
      const reply = await a.call('receive');
      check(
        'Bob’s held send is released and Alice decrypts the exact text',
        !back.held && shownTexts(reply).join() === replyText,
        back.held,
      );

      const forward = [];
      const backward = [];
      for (let round = 1; round <= 3; round += 1) {
        const toBob = longText('Alice to Bob, message ' + round);
        const toAlice = longText('Bob to Alice, message ' + round);
        forward.push(...shownTexts((await send(a, b, toBob)).outcomes).map((t) => t === toBob));
        backward.push(
          ...shownTexts((await send(b, a, toAlice)).outcomes).map((t) => t === toAlice),
        );
      }
      check(
        'three more long multiline Unicode messages arrive intact each way',
        forward.length === 3 && backward.length === 3 && [...forward, ...backward].every(Boolean),
        utf8Length(longText('Alice to Bob, message 1')) + ' UTF-8 bytes each',
      );
      const reused = reusedMaterial(submittedMaterial());
      check('no session and message index carries two ciphertexts', reused.length === 0, reused);
      before.alice = a.state;
      before.bob = b.state;
      before.masters = { alice: a.state.ownMaster, bob: b.state.ownMaster };
    },
    { create: true },
  );
}

async function restart(check) {
  const lastIndex = Math.max(
    ...submittedMaterial()
      .filter((entry) => entry.device === alice.device)
      .map((entry) => entry.index),
  );
  await both(alice, bob, async (a, b) => {
    check(
      'both reopen with the same device and identity keys',
      sameIdentity(a.state, before.alice) && sameIdentity(b.state, before.bob),
    );
    check(
      'both keep all three private cross-signing keys',
      a.state.crossSigning.every(Boolean) && b.state.crossSigning.every(Boolean),
    );
    check(
      'each still trusts the unchanged contact with no new verification',
      trusted(a.state.peer) &&
        trusted(b.state.peer) &&
        a.state.peer.masterKey === before.masters.bob &&
        b.state.peer.masterKey === before.masters.alice,
    );
    await settle(a, b);
    const redelivered = [...(await a.call('receive')), ...(await b.call('receive'))];
    const outboxes = [...(await a.call('outbox')), ...(await b.call('outbox'))];
    check(
      'nothing is redelivered and every queued send is recorded as sent',
      redelivered.length === 0 && outboxes.every((item) => item.state === 'sent'),
    );
    const texts = [longText('After restart, Alice 1'), longText('After restart, Bob 1')];
    const out = await send(a, b, texts[0]);
    const back = await send(b, a, texts[1]);
    check(
      'the conversation continues both ways after a cold start',
      shownTexts(out.outcomes).join() === texts[0] && shownTexts(back.outcomes).join() === texts[1],
    );
    console.log(
      '  After the cold start Alice sent at index ' + out.sent.index + ', previously ' + lastIndex,
    );
    await b.kill();
    await a.kill();
  });
  await both(alice, bob, async (a, b) => {
    check(
      'both reopen after a forced exit with the same identity and trust',
      sameIdentity(a.state, before.alice) &&
        sameIdentity(b.state, before.bob) &&
        trusted(a.state.peer) &&
        trusted(b.state.peer),
    );
    const texts = [longText('After forced exit, Alice'), longText('After forced exit, Bob')];
    const out = await send(a, b, texts[0]);
    const back = await send(b, a, texts[1]);
    check(
      'the conversation continues both ways after the forced exit',
      shownTexts(out.outcomes).join() === texts[0] && shownTexts(back.outcomes).join() === texts[1],
    );
  });
  const reused = reusedMaterial(submittedMaterial());
  check('no session and message index carries two ciphertexts', reused.length === 0, reused);
}

async function exits(check) {
  const killsBefore = kills;
  const expectedState = {
    'keys-sent': 'queued',
    encrypted: 'queued',
    persisted: 'encrypted',
    submitted: 'encrypted',
  };
  for (const stop of Object.keys(expectedState)) {
    const text = longText('Interrupted at ' + stop);
    const feedBefore = delivery.room(bob.user, bob.device, 0).next;
    let id;
    const paused = await session(alice, async (a) => {
      if (stop === 'keys-sent') await a.call('invalidateOutbound');
      id = await a.call('queue', text);
      return interrupt(a, 'release', id, { stop });
    });
    if (stop === 'encrypted') lost.push(paused);
    await both(alice, bob, async (a, b) => {
      const item = (await a.call('outbox')).find((entry) => entry.id === id);
      check(
        stop + ': Alice reopens with the same identity and the item ' + expectedState[stop],
        sameIdentity(a.state, before.alice) && item?.state === expectedState[stop],
        item?.state,
      );
      let other;
      if (stop === 'encrypted') {
        // A different message goes first, so any reissued index would carry other content.
        other = longText('Typed after the exit at ' + stop);
        await a.call('release', await a.call('queue', other));
      }
      const resent = await a.call('release', id);
      await settle(a, b);
      const outcomes = await b.call('receive');
      const shown = shownTexts(outcomes);
      check(
        stop + ': Bob shows the message exactly once',
        shown.filter((entry) => entry === text).length === 1 &&
          outcomes.every((entry) => entry.outcome === 'shown'),
        outcomes.map((entry) => entry.outcome).join(', '),
      );
      const added = delivery.room(bob.user, bob.device, 0).next - feedBefore;
      check(
        stop + ': the relay stored one event per message',
        added === (other ? 2 : 1),
        added + ' events',
      );
      if (stop === 'submitted') {
        check(
          'submitted: the retry reuses the stored transaction and event',
          resent.repeated === true,
        );
      }
      if (stop === 'encrypted') {
        const later = submittedMaterial()
          .filter((entry) => entry.sessionId === paused.sessionId)
          .map((entry) => entry.index);
        check(
          'encrypted: the lost ciphertext’s session and index are not reissued',
          !later.includes(paused.index),
          'lost at index ' + paused.index + ', submitted in that session: ' + later.join(', '),
        );
      }
    });
  }

  for (const stop of ['decrypted', 'stored']) {
    const text = longText('Received while stopping at ' + stop);
    await session(alice, async (a) => {
      await a.call('release', await a.call('queue', text));
    });
    await session(bob, async (b) => {
      await b.call('step');
      await interrupt(b, 'receive', { stop });
    });
    await session(bob, async (b) => {
      check(
        stop + ': Bob reopens with the same identity and trust',
        sameIdentity(b.state, before.bob) && trusted(b.state.peer),
      );
      const outcomes = await b.call('receive');
      const kept = (await b.call('received')).filter((entry) => entry.text === text);
      const expected = stop === 'decrypted' ? 'shown' : 'replayed event';
      check(
        stop + ': redelivery leaves exactly one stored copy',
        outcomes.length === 1 && outcomes[0].outcome === expected && kept.length === 1,
        outcomes.map((entry) => entry.outcome + ' (SDK ' + entry.sdk + ')').join(', '),
      );
    });
  }
  const reused = reusedMaterial(submittedMaterial());
  check(
    'no submitted session and message index carries two ciphertexts',
    reused.length === 0,
    reused,
  );
  check(
    'six forced browser exits, one per boundary',
    kills - killsBefore === 6,
    kills - killsBefore,
  );
}

async function rollback(check) {
  // Receiver: copy Bob's closed profile after he holds the current session key.
  const warm = longText('Before the receiver snapshot');
  await both(alice, bob, async (a, b) => {
    await send(a, b, warm);
  });
  await cp(join(work, 'bob'), join(work, 'bob-snapshot'), { recursive: true });
  const message = longText('Delivered after the receiver snapshot');
  let delivered;
  await both(alice, bob, async (a, b) => {
    const result = await send(a, b, message);
    delivered = delivery.events().find((event) => event.event_id === result.sent.eventId);
    check('the current receiver shows the new message', shownTexts(result.outcomes)[0] === message);
    delivery.inject(bob.user, bob.device, {
      ...delivered,
      sender: ALICE,
      type: 'm.room.encrypted',
    });
    const replay = await b.call('receive');
    check(
      'the current receiver refuses a replay of it',
      replay.length === 1 && replay[0].outcome === 'replayed event',
      replay.map((entry) => entry.outcome + ' (SDK ' + entry.sdk + ')').join(),
    );
  });
  await rename(join(work, 'bob'), join(work, 'bob-current'));
  await rename(join(work, 'bob-snapshot'), join(work, 'bob'));
  await session(bob, async (b) => {
    check(
      'the restored receiver opens with the same identity and trust',
      sameIdentity(b.state, before.bob) && trusted(b.state.peer),
    );
    const outcomes = await b.call('receive');
    const again = outcomes.filter((entry) => entry.outcome === 'shown' && entry.text === message);
    check(
      'the restored receiver does not show a message the current profile already handled',
      again.length === 0,
      outcomes.map((entry) => entry.outcome + ' (SDK ' + entry.sdk + ')').join(', '),
    );
  });
  await rm(join(work, 'bob'), { recursive: true, force: true });
  await rename(join(work, 'bob-current'), join(work, 'bob'));

  // Sender: copy Alice's closed profile after her current session has sent at least once.
  await cp(join(work, 'alice'), join(work, 'alice-snapshot'), { recursive: true });
  const first = longText('Sent after the sender snapshot');
  let sentFirst;
  await both(alice, bob, async (a, b) => {
    const result = await send(a, b, first);
    sentFirst = result.sent;
    check('Bob shows the first post-snapshot message', shownTexts(result.outcomes)[0] === first);
  });
  await rm(join(work, 'alice'), { recursive: true, force: true });
  await rename(join(work, 'alice-snapshot'), join(work, 'alice'));
  const second = longText('Different text from the restored sender');
  await both(alice, bob, async (a, b) => {
    check(
      'the restored sender opens with the same identity and trust',
      sameIdentity(a.state, before.alice) && trusted(a.state.peer),
    );
    const known = (await a.call('outbox')).some((item) => item.eventId === sentFirst.eventId);
    check('the restored sender still records the message it sent after the snapshot', known);
    const result = await send(a, b, second);
    const same =
      result.sent.sessionId === sentFirst.sessionId && result.sent.index === sentFirst.index;
    check(
      'the restored sender does not reuse a session and message index',
      !same,
      'first ' + sentFirst.index + ', after restore ' + result.sent.index,
    );
    const outcome = result.outcomes[0];
    check(
      'Bob does not show different text under a reused index',
      !(outcome?.outcome === 'shown' && same),
      outcome && outcome.outcome + ' (SDK ' + outcome.sdk + ')',
    );
  });
}

function flip(ciphertext, at) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const next = alphabet[(alphabet.indexOf(ciphertext[at]) + 1) % alphabet.length];
  return ciphertext.slice(0, at) + next + ciphertext.slice(at + 1);
}

async function hostile(check) {
  const texts = [1, 2, 3].map((n) => longText('Hostile relay check ' + n));
  await both(alice, bob, async (a, b) => {
    // Hold Bob's copies so the driver decides what he receives and in which order.
    const held = [];
    delivery.hooks.room = (event, target) =>
      target.device === bob.device ? (held.push(event), null) : event;
    for (const text of texts) await a.call('release', await a.call('queue', text));
    delivery.hooks.room = null;
    await settle(a, b);
    const [one, two, three] = held;
    const deliver = (event) => delivery.inject(bob.user, bob.device, event);
    const fresh = (event, changes = {}) => ({
      ...event,
      event_id: '$injected-' + randomUUID(),
      ...changes,
    });
    deliver(
      fresh(two, { content: { ...two.content, ciphertext: flip(two.content.ciphertext, 40) } }),
    );
    deliver(fresh(three, { sender: MALLORY }));
    deliver(two);
    deliver(one);
    deliver(one);
    deliver(fresh(one));
    deliver(three);
    const outcomes = await b.call('receive');
    const summary = outcomes.map((entry) => entry.outcome + ' (SDK ' + entry.sdk + ')');
    const codes = outcomes.map((entry) => entry.error?.code);
    check(
      'altered ciphertext is refused by the SDK',
      outcomes[0]?.sdk === 'refused',
      codes[0] + ': ' + outcomes[0]?.error?.message,
    );
    check(
      'a forged sender is refused by the SDK',
      outcomes[1]?.sdk === 'refused',
      codes[1] + ': ' + outcomes[1]?.error?.message,
    );
    check(
      'reordered messages both decrypt',
      outcomes[2]?.text === texts[1] && outcomes[3]?.text === texts[0],
      summary.slice(2, 4).join(', '),
    );
    check(
      'a replayed event is not shown again',
      outcomes[4]?.outcome === 'replayed event',
      summary[4],
    );
    check(
      'a duplicate under a new event ID is not shown again',
      outcomes[5]?.outcome === 'duplicate under a new event ID',
      summary[5],
    );
    check(
      'each genuine message is shown exactly once',
      JSON.stringify(shownTexts(outcomes).sort()) === JSON.stringify([...texts].sort()),
      summary.join(', '),
    );
    console.log('  Relay tampering observed: ' + summary.join('; '));
  });

  // Bob's installation is replaced: a fresh identity on a new installation, no history.
  let stale;
  await session(alice, async (a) => {
    stale = await a.call('queue', longText('Queued for the old installation'));
  });
  delivery.remove(bob.user, bob.device);
  delivery.register(bobNew.user, bobNew.device);
  await both(
    alice,
    bobNew,
    async (a, b) => {
      before.bobNewCurve = b.state.curve25519;
      await settle(a, b);
      const changed = await a.call('view');
      check(
        'Alice’s SDK reports the changed identity',
        changed.masterKey !== before.masters.bob &&
          !changed.verified &&
          changed.violation &&
          changed.previouslyVerified,
      );
      const held = await a.call('release', stale);
      check(
        'the send queued for the old identity is held',
        held.held === 'identity changed after queueing',
        held.held,
      );
      const bound = await a.call('queue', longText('Queued for the new identity'));
      const unverified = await a.call('release', bound);
      check(
        'a send queued for the new identity waits for verification',
        Boolean(unverified.held),
        unverified.held,
      );
      // Fresh verification by QR: Alice displays, the new installation scans.
      const flow = await a.call('requestVerification', ['QrCodeShowV1', 'ReciprocateV1']);
      await settle(a, b);
      await b.call('acceptVerification', flow, ['QrCodeScanV1', 'ReciprocateV1']);
      await settle(a, b);
      const bytes = await a.call('showQr', flow);
      await b.call('scanQr', flow, bytes);
      await settle(a, b);
      const scanned = [await a.call('view'), await b.call('view')];
      check('scanning alone verifies neither side', !scanned[0].verified && !scanned[1].verified);
      await a.call('confirmScanned', flow);
      await settle(a, b);
      check(
        'after Alice confirms the scan both trust the new identity',
        trusted(await a.call('view')) && trusted(await b.call('view')),
      );
      const again = await a.call('release', stale);
      check(
        'the stale send still needs confirmation and is never retargeted',
        again.held === 'needs confirmation',
        again.held,
      );
      const out = await a.call('release', bound);
      await settle(a, b);
      const outcomes = await b.call('receive');
      const history = outcomes.filter((entry) => entry.outcome === 'shown');
      check(
        'the new installation decrypts only the message sent after verification',
        !out.held &&
          history.length === 1 &&
          history[0].text === longText('Queued for the new identity'),
        outcomes.map((entry) => entry.outcome + (entry.error ? ' ' + entry.error.code : '')).join(),
      );
      const reply = longText('First reply from the new installation');
      const back = await send(b, a, reply);
      check('Alice decrypts the new installation’s reply', shownTexts(back.outcomes)[0] === reply);
    },
    { create: false },
    { create: true },
  );
}

async function expiry(check) {
  const marker = 'expiry-' + randomUUID();
  const text = marker + '\nZoë · 東京 · مرحبا';
  let retained;
  let sentId;
  let sessionId;
  await both(alice, bobNew, async (a, b) => {
    // Known meanings: the outbound session, a pending history bundle flag and the secret inbox.
    const known = ['clearRoomPendingKeyBundle', 'deleteSecretsFromInbox', 'invalidateGroupSession'];
    const methods = await b.call('deletionMethods');
    check(
      'no public OlmMachine method deletes a received session or message key',
      methods.every((name) => known.includes(name)),
      methods.join(', '),
    );
    await a.call('invalidateOutbound');
    const result = await send(a, b, text);
    sentId = result.id;
    sessionId = result.sent.sessionId;
    retained = delivery.events().find((event) => event.event_id === result.sent.eventId);
    retained = { ...retained, sender: ALICE, type: 'm.room.encrypted' };
    check('Bob shows the marked message', shownTexts(result.outcomes)[0] === text);
    check(
      'Bob’s SDK holds the message session',
      (await b.call('inboundSessions')).includes(sessionId),
    );
  });
  const stored = [await scanProfile('alice', marker), await scanProfile('bob-new', marker)];
  check(
    'control: the marker is found in both closed profiles while the app keeps the text',
    stored.every((scan) => scan.found.length > 0),
    stored.map((scan) => scan.found.join(', ') + ' of ' + scan.files + ' files').join('; '),
  );

  await both(alice, bobNew, async (a, b) => {
    await a.call('deleteSent', sentId);
    await b.call('deleteReceived', retained.event_id);
    // The only supported drop is the sender's outbound session.
    await a.call('invalidateOutbound');
    check(
      'the app copies are gone',
      !(await b.call('received')).some((entry) => entry.text === text) &&
        !(await a.call('outbox')).some((entry) => entry.id === sentId),
    );
    const copy = await b.call('decryptCopy', retained);
    check(
      'after deletion Bob’s SDK can no longer decrypt the retained ciphertext',
      copy.body !== text,
      copy.error?.code ?? 'decrypted the marked text',
    );
    const own = await a.call('decryptCopy', retained);
    check(
      'after deletion Alice’s SDK can no longer decrypt her retained ciphertext',
      own.body !== text,
      own.error?.code ?? 'decrypted the marked text',
    );
  });
  const after = [await scanProfile('alice', marker), await scanProfile('bob-new', marker)];
  check(
    'no marker remains in either closed profile after app deletion',
    after.every((scan) => scan.found.length === 0),
    after.map((scan) => scan.found.join(', ') || 'none').join('; '),
  );
  await session(bobNew, async (b) => {
    const copy = await b.call('decryptCopy', retained);
    check(
      'after a restart Bob’s SDK can no longer decrypt the retained ciphertext',
      copy.body !== text,
      copy.error?.code ?? 'decrypted the marked text',
    );
    check(
      'the session is no longer in Bob’s SDK store',
      !(await b.call('inboundSessions')).includes(sessionId),
    );
  });
  await session(
    bobNew,
    async (b) => {
      const removed = await b.call('clearSiteData');
      check(
        'clearing site data removes every database for the origin',
        removed.length >= 2,
        removed.join(', '),
      );
    },
    { closed: true },
  );
  await session(bobNew, async (b) => {
    const copy = await b.call('decryptCopy', retained);
    check(
      'after clearing site data the retained ciphertext cannot be decrypted',
      Boolean(copy.error),
      copy.error?.code,
    );
    check(
      'clearing site data also discards the identity, so contacts must verify again',
      !b.state.crossSigning.some(Boolean) && b.state.curve25519 !== before.bobNewCurve,
      JSON.stringify(b.state.crossSigning),
    );
  });
  const cleared = await scanProfile('bob-new', marker);
  console.log(
    '  Marker after clearing Bob’s site data: ' + (cleared.found.join(', ') || 'none found'),
  );
}

// --- Driver --------------------------------------------------------------------------------

function report(results) {
  console.log(environment?.browser + ', persistent Playwright profile');
  if (environment) {
    console.log('  User agent:', environment.userAgent);
    console.log(
      '  Matrix Rust crypto',
      environment.versions.crypto + ', vodozemac',
      environment.versions.vodozemac,
    );
  }
  let checks = 0;
  for (const result of results) {
    checks += result.checks.length;
    console.log('  ' + verdict(result).padEnd(12) + result.name);
    for (const entry of result.checks.filter((item) => details || !item.ok)) {
      const note = entry.detail === undefined ? '' : ' (' + JSON.stringify(entry.detail) + ')';
      console.log('    ' + (entry.ok ? 'ok: ' : 'failed: ') + entry.label + note);
    }
  }
  console.log(
    '  ' + results.length + ' scenarios, ' + checks + ' checks, ' + kills + ' forced exits',
  );
}

work = await mkdtemp(join(tmpdir(), 'cryptochat-candidate-'));
try {
  const staged = execFileSync('sh', [join(here, '../bindings/prepare.sh'), 'browser'], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: work },
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
  const web = join(staged, 'web');
  await mkdir(join(web, 'candidate'), { recursive: true });
  await mkdir(join(web, 'verification'), { recursive: true });
  for (const file of ['index.html', 'device.js', 'megolm.mjs']) {
    await cp(join(here, file), join(web, 'candidate', file));
  }
  await cp(join(here, '../verification/outbox.mjs'), join(web, 'verification/outbox.mjs'));
  delivery = createDelivery();
  server = await serve(web, delivery);
  const run = recorder();
  const bodies = [journey, restart, exits, rollback, hostile, expiry];
  for (const [index, body] of bodies.entries()) {
    await run.scenario(SCENARIOS[index], body);
    console.log('Finished: ' + SCENARIOS[index]);
  }
  if (server.failures.length) console.log('Relay refusals:', server.failures);
  report(run.results);
  const passed = completePass(run.results);
  console.log(
    passed
      ? 'Every scenario passed. Not a desktop Safari, physical iPhone or integrated result.'
      : 'Not a pass. Each STOP above names the check that failed.',
  );
  if (!passed) process.exitCode = 1;
} finally {
  server?.close();
  await rm(work, { recursive: true, force: true, maxRetries: 3 });
}
