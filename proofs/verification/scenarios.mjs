// Drives the released Matrix Rust crypto bindings through synthetic verification scenarios.
// Every trust decision comes from the SDK. The relay only moves its requests in memory.
import { createOutbox } from './outbox.mjs';
import { createRelay, qrFields, replaceBytes } from './relay.mjs';

const ROOM = '!synthetic-room:example.invalid';
export const ALICE = '@alice:example.invalid';
export const BOB = '@bob:example.invalid';
const MALLORY = '@mallory:example.invalid';
export const TEXT = [
  'Synthetic note for the verification proof.',
  'Zoë · 東京 · مرحبا · 👩🏽‍💻 · é',
  'Second line with a tab\tand trailing space ',
].join('\n');

export const errorText = (error) =>
  String(error?.message ?? (typeof error === 'object' ? JSON.stringify(error) : error)).slice(
    0,
    160,
  );
// Only these errors from the pinned bindings establish the expected rejection.
// Parsing, transport, setup and unrelated SDK errors must fail their scenario.
export function rejectionReason(error) {
  const message = errorText(error);
  if (message.startsWith("The keys that are being verified didn't match (expected ")) {
    return 'QR key mismatch';
  }
  if (message.endsWith('one or more verified users have unsigned devices')) {
    return 'unsigned device';
  }
  return undefined;
}

const masterOf = (json) => Object.values(JSON.parse(json).keys)[0];
const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

function recipientsOf(shares) {
  const recipients = [];
  for (const share of shares) {
    if (share.event_type !== 'm.room.encrypted') continue;
    for (const [user, devices] of Object.entries(JSON.parse(share.body).messages)) {
      for (const device of Object.keys(devices)) recipients.push(user + ' ' + device);
    }
  }
  return recipients.sort();
}

export function world(sdk) {
  const relay = createRelay();
  const people = [];
  const uid = (user) => new sdk.UserId(user);
  const T = sdk.RequestType;

  async function send(person, request) {
    if (!request) return;
    const sender = { user: person.user, device: person.device };
    const body = JSON.parse(request.body);
    const response = {
      [T.KeysUpload]: () => relay.keysUpload(sender, body),
      [T.KeysQuery]: () => relay.keysQuery(sender, body),
      [T.KeysClaim]: () => relay.keysClaim(sender, body),
      [T.ToDevice]: () => relay.toDevice(sender, request.event_type, body),
      [T.SignatureUpload]: () => relay.signaturesUpload(sender, body),
    }[request.type];
    if (!response) throw Error('Unexpected request type ' + request.type);
    const result = response();
    if (request.id) {
      await person.machine.markRequestAsSent(request.id, request.type, JSON.stringify(result));
    }
  }

  async function flush(person) {
    for (let round = 0; round < 20; round += 1) {
      const requests = await person.machine.outgoingRequests();
      if (requests.length === 0) return round > 0;
      for (const request of requests) await send(person, request);
    }
    throw Error('Outgoing requests did not settle');
  }

  async function sync(person) {
    const { events, changed, oneTimeKeyCount } = relay.sync(person.user, person.device);
    await person.machine.receiveSyncChanges(
      JSON.stringify(events),
      new sdk.DeviceLists(changed.map(uid), []),
      new Map([['signed_curve25519', oneTimeKeyCount]]),
      new Set(),
    );
    return events.length + changed.length > 0;
  }

  async function settle() {
    for (let round = 0; round < 40; round += 1) {
      let busy = false;
      for (const person of people) {
        if (await flush(person)) busy = true;
        if (await sync(person)) busy = true;
      }
      if (!busy && !relay.pending()) return;
    }
    throw Error('Loopback did not settle');
  }

  async function join(user, device, { crossSign = true } = {}) {
    relay.register(user, device);
    const machine = await sdk.OlmMachine.initialize(uid(user), new sdk.DeviceId(device));
    const person = { user, device, machine, outbox: createOutbox() };
    people.push(person);
    await machine.updateTrackedUsers([ALICE, BOB].map(uid));
    await flush(person);
    if (crossSign) await bootstrap(person);
    return person;
  }

  // Creates or replaces the participant’s cross-signing identity with the SDK.
  async function bootstrap(person) {
    const requests = await person.machine.bootstrapCrossSigning(true);
    await send(person, requests.uploadKeysRequest);
    relay.signingKeysUpload(
      { user: person.user, device: person.device },
      JSON.parse(requests.uploadSigningKeysRequest.body),
    );
    await send(person, requests.uploadSignaturesRequest);
  }

  async function view(person, peer) {
    const identity = await person.machine.getIdentity(uid(peer.user));
    if (!identity) return undefined;
    const device = await person.machine.getDevice(uid(peer.user), new sdk.DeviceId(peer.device));
    return {
      masterKey: masterOf(identity.masterKey),
      verified: identity.isVerified(),
      violation: identity.hasVerificationViolation(),
      previouslyVerified: identity.wasPreviouslyVerified(),
      deviceVerified: device?.isVerified() ?? false,
    };
  }

  async function queue(person, peer) {
    const current = await view(person, peer);
    return person.outbox.queue(peer, TEXT, current?.masterKey);
  }

  // Applies the outbox rule, then asks the SDK to share keys under its strict strategy.
  async function release(person, item) {
    const reason = person.outbox.decide(item, await view(person, item.peer));
    if (reason) return { held: reason };
    // The bindings take ownership of identifier arrays, so each call gets fresh objects.
    await send(person, await person.machine.getMissingSessions([uid(item.peer.user)]));
    const settings = new sdk.EncryptionSettings();
    settings.sharingStrategy = sdk.CollectStrategy.errorOnUnverifiedUserProblem();
    let shares;
    try {
      shares = await person.machine.shareRoomKey(
        new sdk.RoomId(ROOM),
        [uid(item.peer.user)],
        settings,
      );
    } catch (error) {
      if (rejectionReason(error) !== 'unsigned device') throw error;
      return { held: 'unsigned device' };
    }
    const recipients = recipientsOf(shares);
    for (const share of shares) await send(person, share);
    const content = await person.machine.encryptRoomEvent(
      new sdk.RoomId(ROOM),
      'm.room.message',
      JSON.stringify({ msgtype: 'm.text', body: item.text }),
    );
    item.state = 'sent';
    return { content: JSON.parse(content), recipients, sender: person.user };
  }

  // Which devices the SDK itself would give a key under its trusted-devices strategy.
  // A throwaway room keeps this probe away from the session used for real sends.
  async function trustedRecipients(person, peer) {
    await send(person, await person.machine.getMissingSessions([uid(peer.user)]));
    const settings = new sdk.EncryptionSettings();
    settings.sharingStrategy = sdk.CollectStrategy.onlyTrustedDevices();
    const probe = new sdk.RoomId('!probe-' + crypto.randomUUID() + ':example.invalid');
    return recipientsOf(await person.machine.shareRoomKey(probe, [uid(peer.user)], settings));
  }

  async function receive(person, sent) {
    await settle();
    const event = {
      type: 'm.room.encrypted',
      sender: sent.sender,
      event_id: '$' + crypto.randomUUID(),
      origin_server_ts: Date.now(),
      room_id: ROOM,
      content: sent.content,
    };
    const decrypted = await person.machine.decryptRoomEvent(
      JSON.stringify(event),
      new sdk.RoomId(ROOM),
      new sdk.DecryptionSettings(sdk.TrustRequirement.CrossSigned),
    );
    return JSON.parse(decrypted.event).content.body;
  }

  async function request(from, to, methods) {
    const device = await from.machine.getDevice(uid(to.user), new sdk.DeviceId(to.device));
    if (!device) throw Error('Peer device unknown');
    const [outgoing, toDevice] = device.requestVerification(methods);
    await send(from, toDevice);
    await settle();
    const incoming = to.machine.getVerificationRequest(uid(from.user), outgoing.flowId);
    if (!incoming) throw Error('Verification request was not delivered');
    return [outgoing, incoming];
  }

  async function sas(a, b) {
    const methods = [sdk.VerificationMethod.SasV1];
    const [requestA, requestB] = await request(a, b, methods);
    await send(b, requestB.acceptWithMethods(methods));
    await settle();
    const [sasA, start] = await requestA.startSas();
    await send(a, start);
    await settle();
    const sasB = requestB.getVerification();
    if (!(sasB instanceof sdk.Sas)) throw Error('SAS did not start for the peer');
    await send(b, sasB.accept());
    await settle();
    return { requestA, requestB, sasA, sasB };
  }

  async function confirm(person, flow) {
    for (const outgoing of await flow.confirm()) await send(person, outgoing);
    await settle();
  }

  async function qr(display, scan) {
    const M = sdk.VerificationMethod;
    const [requestD, requestS] = await request(display, scan, [M.QrCodeShowV1, M.ReciprocateV1]);
    await send(scan, requestS.acceptWithMethods([M.QrCodeScanV1, M.ReciprocateV1]));
    await settle();
    const code = await requestD.generateQrCode();
    if (!code) throw Error('No QR code offered');
    return { requestD, requestS, code, bytes: code.toBytes() };
  }

  async function scanCode(scan, requestS, bytes) {
    const parsed = sdk.QrCodeScan.fromBytes(bytes);
    let flow;
    try {
      flow = await requestS.scanQrCode(parsed);
    } catch (error) {
      if (rejectionReason(error) !== 'QR key mismatch') throw error;
      await settle();
      return { error: 'QR key mismatch' };
    }
    await send(scan, flow.reciprocate());
    await settle();
    return { flow };
  }

  return {
    relay,
    people,
    join,
    bootstrap,
    view,
    queue,
    release,
    trustedRecipients,
    receive,
    sas,
    confirm,
    qr,
    scanCode,
    send,
    settle,
  };
}

export const sameIndices = (a, b) =>
  a && b && a.length === b.length && a.every((v, i) => v === b[i]);
export const code = (flow) => flow?.cancelInfo()?.cancelCode();
// Require the specific cancellation on both sides of the exchange.
const rejected = (expected, ...flows) =>
  flows.every((flow) => flow.isCancelled() && code(flow) === expected);
const codes = (...flows) =>
  flows
    .map((flow) => (flow.cancelInfo()?.cancelledbyUs() ? 'sent ' : 'got ') + code(flow))
    .join(', ');

async function pair(sdk) {
  const w = world(sdk);
  const alice = await w.join(ALICE, 'ALICEDEV');
  const bob = await w.join(BOB, 'BOBDEV');
  await w.settle();
  return { w, alice, bob };
}

async function verifiedPair(sdk) {
  const ctx = await pair(sdk);
  const { sasA, sasB } = await ctx.w.sas(ctx.alice, ctx.bob);
  await ctx.w.confirm(ctx.alice, sasA);
  await ctx.w.confirm(ctx.bob, sasB);
  return ctx;
}

const heldBothWays = async ({ w, alice, bob }, check, label) => {
  const out = await w.release(alice, await w.queue(alice, bob));
  const back = await w.release(bob, await w.queue(bob, alice));
  check(label + ': Alice’s queued send is held', Boolean(out.held), out.held);
  check(label + ': Bob’s queued send is held', Boolean(back.held), back.held);
  const keyed = [
    ...(await w.trustedRecipients(alice, bob)),
    ...(await w.trustedRecipients(bob, alice)),
  ];
  check(label + ': the SDK would give neither device a key', keyed.length === 0, keyed.join());
};

const notVerified = async ({ w, alice, bob }, check, label) => {
  const a = await w.view(alice, bob);
  const b = await w.view(bob, alice);
  check(label + ': neither identity is verified', !a.verified && !b.verified);
};

export const scenarios = {
  async 'SAS with both confirmations'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const toBob = await w.queue(alice, bob);
    const toAlice = await w.queue(bob, alice);
    check('queued before verification is held', Boolean((await w.release(alice, toBob)).held));
    const { sasA, sasB } = await w.sas(alice, bob);
    check(
      'both sides derive the same seven emoji',
      sameIndices(sasA.emojiIndex(), sasB.emojiIndex()) && sasA.emojiIndex().length === 7,
    );
    check('both sides derive the same decimals', sameIndices(sasA.decimals(), sasB.decimals()));
    await w.confirm(alice, sasA);
    check('Alice confirming alone completes neither side', !sasA.isDone() && !sasB.isDone());
    await notVerified(ctx, check, 'after one confirmation');
    await heldBothWays(ctx, check, 'after one confirmation');
    await w.confirm(bob, sasB);
    check('both sides finish after both confirmations', sasA.isDone() && sasB.isDone());
    const a = await w.view(alice, bob);
    const b = await w.view(bob, alice);
    check('Alice now trusts Bob’s identity and device', a.verified && a.deviceVerified);
    check('Bob now trusts Alice’s identity and device', b.verified && b.deviceVerified);
    const sent = await w.release(alice, toBob);
    check('Alice’s original queued send is released', !sent.held, sent.held);
    check(
      'only Bob’s verified device receives the key',
      sent.recipients?.join() === BOB + ' BOBDEV',
    );
    check('Bob decrypts the exact synthetic text', (await w.receive(bob, sent)) === TEXT);
    const reply = await w.release(bob, toAlice);
    check('Bob’s original queued send is released', !reply.held, reply.held);
    check('Alice decrypts the exact synthetic text', (await w.receive(alice, reply)) === TEXT);
    check(
      'the SDK’s trusted-devices strategy now includes Bob’s device',
      (await w.trustedRecipients(alice, bob)).join() === BOB + ' BOBDEV',
    );
  },

  async 'SAS confirmed by one person, then cancelled'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const { sasA, sasB } = await w.sas(alice, bob);
    await w.confirm(alice, sasA);
    await w.send(bob, sasB.cancel());
    await w.settle();
    check(
      'both sides record a user cancellation',
      code(sasA) === 'm.user' && code(sasB) === 'm.user',
    );
    await notVerified(ctx, check, 'after cancellation');
    await heldBothWays(ctx, check, 'after cancellation');
  },

  async 'verification request declined'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const device = await alice.machine.getDevice(new sdk.UserId(BOB), new sdk.DeviceId('BOBDEV'));
    const [outgoing, toDevice] = device.requestVerification([sdk.VerificationMethod.SasV1]);
    await w.send(alice, toDevice);
    await w.settle();
    const incoming = bob.machine.getVerificationRequest(new sdk.UserId(ALICE), outgoing.flowId);
    await w.send(bob, incoming.cancel());
    await w.settle();
    check('both requests are cancelled', outgoing.isCancelled() && incoming.isCancelled());
    check('no SAS can start after the decline', (await outgoing.startSas()) === undefined);
    await notVerified(ctx, check, 'after decline');
    await heldBothWays(ctx, check, 'after decline');
  },

  async 'SAS mismatch reported by a person'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const { sasA, sasB } = await w.sas(alice, bob);
    await w.send(bob, sasB.cancelWithCode('m.mismatched_sas'));
    await w.settle();
    check(
      'both sides record the mismatch',
      code(sasA) === 'm.mismatched_sas' && code(sasB) === 'm.mismatched_sas',
    );
    check('a later confirmation sends nothing', (await sasA.confirm()).length === 0);
    await notVerified(ctx, check, 'after mismatch');
    await heldBothWays(ctx, check, 'after mismatch');
  },

  async 'SAS key substituted in transit, both people confirm anyway'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const mallory = await w.join(MALLORY, 'MALLORYDEV', { crossSign: false });
    const substitute = mallory.machine.identityKeys.curve25519.toBase64();
    w.relay.hooks.toDevice = (event) =>
      event.type === 'm.key.verification.key' && event.sender === ALICE
        ? { ...event, content: { ...event.content, key: substitute } }
        : event;
    const { sasA, sasB } = await w.sas(alice, bob);
    check('the two people see different emoji', !sameIndices(sasA.emojiIndex(), sasB.emojiIndex()));
    w.relay.hooks.toDevice = (event) => event;
    await w.confirm(alice, sasA);
    await w.confirm(bob, sasB);
    check(
      'the SDK cancels instead of trusting either key',
      rejected('m.mismatched_sas', sasA, sasB),
      codes(sasA, sasB),
    );
    await notVerified(ctx, check, 'after substitution');
    await heldBothWays(ctx, check, 'after substitution');
  },

  async 'SAS commitment broken by a substituted key'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const mallory = await w.join(MALLORY, 'MALLORYDEV', { crossSign: false });
    const substitute = mallory.machine.identityKeys.curve25519.toBase64();
    w.relay.hooks.toDevice = (event) =>
      event.type === 'm.key.verification.key' && event.sender === BOB
        ? { ...event, content: { ...event.content, key: substitute } }
        : event;
    const { sasA, sasB } = await w.sas(alice, bob);
    check(
      'Alice’s SDK cancels the flow',
      rejected('m.key_mismatch', sasA, sasB) && sasA.cancelInfo().cancelledbyUs(),
      codes(sasA, sasB),
    );
    check('no short code is offered to Alice', sasA.emojiIndex() === undefined);
    await notVerified(ctx, check, 'after commitment failure');
    await heldBothWays(ctx, check, 'after commitment failure');
  },

  async 'SAS MAC forged in transit'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const { sasA, sasB } = await w.sas(alice, bob);
    w.relay.hooks.toDevice = (event) => {
      if (event.type !== 'm.key.verification.mac' || event.sender !== ALICE) return event;
      const keys = event.content.keys;
      const forged = (keys[0] === 'A' ? 'B' : 'A') + keys.slice(1);
      return { ...event, content: { ...event.content, keys: forged } };
    };
    await w.confirm(alice, sasA);
    await w.confirm(bob, sasB);
    check(
      'Bob’s SDK cancels on the forged MAC',
      rejected('m.mismatched_sas', sasA, sasB) && sasB.cancelInfo().cancelledbyUs(),
      codes(sasA, sasB),
    );
    await notVerified(ctx, check, 'after forged MAC');
    await heldBothWays(ctx, check, 'after forged MAC');
  },

  async 'QR shown by Alice and scanned by Bob'(sdk, check) {
    await qrBilateral(sdk, check, 'alice');
  },

  async 'QR shown by Bob and scanned by Alice'(sdk, check) {
    await qrBilateral(sdk, check, 'bob');
  },

  async 'QR scan not confirmed, display cancelled'(sdk, check) {
    const ctx = await pair(sdk);
    const { w, alice, bob } = ctx;
    const { requestS, code: shown, bytes } = await w.qr(alice, bob);
    const { flow } = await w.scanCode(bob, requestS, bytes);
    check('Alice sees the scan before confirming', shown.hasBeenScanned());
    await w.send(alice, shown.cancel());
    await w.settle();
    check('both QR flows are cancelled', shown.isCancelled() && flow.isCancelled());
    await notVerified(ctx, check, 'after cancelled scan');
    await heldBothWays(ctx, check, 'after cancelled scan');
  },

  async 'QR with a substituted identity key'(sdk, check) {
    await qrTampered(sdk, check, 'first');
  },

  async 'QR with a substituted key for the scanner'(sdk, check) {
    await qrTampered(sdk, check, 'second');
  },

  async 'QR with a substituted shared secret'(sdk, check) {
    await qrTampered(sdk, check, 'secret');
  },

  async 'forged device endorsement and substituted device keys'(sdk, check) {
    const ctx = await verifiedPair(sdk);
    const { w, alice, bob } = ctx;
    const before = (
      await alice.machine.getDevice(new sdk.UserId(BOB), new sdk.DeviceId('BOBDEV'))
    ).ed25519Key.toBase64();
    const ssk = (await alice.machine.getIdentity(new sdk.UserId(BOB))).selfSigningKey;
    const sskId = Object.keys(JSON.parse(ssk).keys)[0];
    let injected = 0;
    w.relay.hooks.query = (response, requester) => {
      const keys = response.device_keys[BOB];
      if (requester.user !== ALICE || !keys?.EXTRA) return response;
      injected += 1;
      // Relabel the device’s own valid signature as an endorsement from Bob’s self-signing key.
      keys.EXTRA.signatures[BOB][sskId] = keys.EXTRA.signatures[BOB]['ed25519:EXTRA'];
      // Present the extra device’s signing key under Bob’s known device.
      keys.BOBDEV.keys['ed25519:BOBDEV'] = keys.EXTRA.keys['ed25519:EXTRA'];
      return response;
    };
    await w.join(BOB, 'EXTRA', { crossSign: false });
    await w.settle();
    const extra = await alice.machine.getDevice(new sdk.UserId(BOB), new sdk.DeviceId('EXTRA'));
    check('the relay served the forgery to Alice', injected > 0, injected + ' responses');
    check('Alice learns about the extra device', Boolean(extra));
    check(
      'the forged endorsement is not accepted',
      !extra.isCrossSignedByOwner() && !extra.isCrossSigningTrusted() && !extra.isVerified(),
    );
    const known = await alice.machine.getDevice(new sdk.UserId(BOB), new sdk.DeviceId('BOBDEV'));
    check(
      'Bob’s known device keeps its original signing key',
      known.ed25519Key.toBase64() === before && known.isVerified(),
    );
    check('Bob’s identity remains verified', (await w.view(alice, bob)).verified);
    const item = await w.queue(alice, bob);
    const held = await w.release(alice, item);
    check('the queued send is held by the SDK', held.held === 'unsigned device', held.held);
    w.relay.hooks.query = (response) => response;
    w.relay.remove(BOB, 'EXTRA');
    await w.settle();
    const sent = await w.release(alice, item);
    check('the send resumes once the unsigned device is gone', !sent.held, sent.held);
    check(
      'only Bob’s verified device receives the key',
      sent.recipients?.join() === BOB + ' BOBDEV',
    );
    check('Bob decrypts the exact synthetic text', (await w.receive(bob, sent)) === TEXT);
    // Control: a second device that Bob really signs is trusted through his verified identity.
    const second = await w.join(BOB, 'SECOND', { crossSign: false });
    await w.settle();
    const own = await bob.machine.getDevice(new sdk.UserId(BOB), new sdk.DeviceId('SECOND'));
    await w.send(bob, await own.verify());
    await w.settle();
    const signed = await alice.machine.getDevice(new sdk.UserId(BOB), new sdk.DeviceId('SECOND'));
    check('a genuinely signed second device is trusted', signed.isCrossSigningTrusted());
    const both = await w.release(alice, await w.queue(alice, bob));
    check(
      'the session is extended to the newly signed device',
      both.recipients?.join() === BOB + ' SECOND',
      both.held ?? both.recipients?.join(),
    );
    check('Bob’s first device decrypts it', (await w.receive(bob, both)) === TEXT);
    check('Bob’s second device decrypts it', (await w.receive(second, both)) === TEXT);
  },

  async 'identity replaced while a send is queued'(sdk, check) {
    const ctx = await verifiedPair(sdk);
    const { w, alice, bob } = ctx;
    const stale = await w.queue(alice, bob);
    const first = (await w.view(alice, bob)).masterKey;
    await w.bootstrap(bob);
    await w.settle();
    const changed = await w.view(alice, bob);
    check('Alice sees a new master key for Bob', changed.masterKey !== first);
    check(
      'the SDK flags the change',
      !changed.verified && changed.violation && changed.previouslyVerified,
    );
    const held = await w.release(alice, stale);
    check('the stale send is held', held.held === 'identity changed after queueing', held.held);
    const probe = alice.outbox.queue(bob, TEXT, changed.masterKey);
    const refused = await w.release(alice, probe);
    check('a send bound to the new key is also held', Boolean(refused.held), refused.held);
    const { sasA, sasB } = await w.sas(alice, bob);
    await w.confirm(alice, sasA);
    await w.confirm(bob, sasB);
    const after = await w.view(alice, bob);
    check('fresh verification clears the flag', after.verified && !after.violation);
    const again = await w.release(alice, stale);
    check('the stale send still needs confirmation', again.held === 'needs confirmation');
    const fresh = await w.release(alice, await w.queue(alice, bob));
    check('a newly queued send is released', !fresh.held, fresh.held);
    check('Bob decrypts the exact synthetic text', (await w.receive(bob, fresh)) === TEXT);
  },
};

async function qrBilateral(sdk, check, shower) {
  const ctx = await pair(sdk);
  const { w } = ctx;
  const [display, scan] = shower === 'alice' ? [ctx.alice, ctx.bob] : [ctx.bob, ctx.alice];
  const toScan = await w.queue(display, scan);
  const toDisplay = await w.queue(scan, display);
  const { requestD, requestS, code: shown, bytes } = await w.qr(display, scan);
  const fields = qrFields(bytes);
  check('QR payload uses mode 0 for another user', fields.mode === 0 && fields.version === 2);
  const { flow, error } = await w.scanCode(scan, requestS, bytes);
  check('the scanner accepts the genuine code', Boolean(flow), error);
  check('the display waits for its person to confirm', shown.hasBeenScanned() && !shown.isDone());
  check('the scanner is not done before that', !flow.isDone());
  await notVerified(ctx, check, 'before display confirmation');
  await heldBothWays(ctx, check, 'before display confirmation');
  await w.send(display, shown.confirmScanning());
  await w.settle();
  check('both flows finish', shown.isDone() && flow.isDone() && requestD.isDone());
  const d = await w.view(display, scan);
  const s = await w.view(scan, display);
  check('the display trusts the scanner', d.verified && d.deviceVerified);
  check('the scanner trusts the display', s.verified && s.deviceVerified);
  const out = await w.release(display, toScan);
  check('the display’s queued send is released', !out.held, out.held);
  check('the scanner decrypts it', (await w.receive(scan, out)) === TEXT);
  const back = await w.release(scan, toDisplay);
  check('the scanner’s queued send is released', !back.held, back.held);
  check('the display decrypts it', (await w.receive(display, back)) === TEXT);
}

async function qrTampered(sdk, check, field) {
  const ctx = await pair(sdk);
  const { w, alice, bob } = ctx;
  const mallory = await w.join(MALLORY, 'MALLORYDEV');
  await w.settle();
  const own = await mallory.machine.getIdentity(new sdk.UserId(MALLORY));
  const substitute = fromBase64(masterOf(own.masterKey));
  const { requestS, code: shown, bytes } = await w.qr(alice, bob);
  const fields = qrFields(bytes);
  const replacement =
    field === 'secret' ? bytes.slice(fields.secret).map((byte) => byte ^ 0xff) : substitute;
  const offset = { first: fields.first, second: fields.second, secret: fields.secret }[field];
  const { flow, error } = await w.scanCode(bob, requestS, replaceBytes(bytes, offset, replacement));
  const cancels = w.relay.log
    .filter((entry) => entry.type === 'm.key.verification.cancel')
    .map((entry) => entry.from.user);
  if (field === 'secret') {
    check(
      'Alice’s SDK rejects the reciprocation',
      rejected('m.key_mismatch', shown, flow) &&
        !shown.hasBeenScanned() &&
        cancels.join() === ALICE,
      codes(shown) + ' from ' + cancels.join(),
    );
  } else {
    check('Bob’s SDK rejects the code', error === 'QR key mismatch', error);
  }
  // Even if Alice’s person presses confirm afterwards, nothing may become verified.
  await w.send(alice, shown.confirmScanning());
  await w.settle();
  await notVerified(ctx, check, 'after substituted QR and a late confirmation');
  await heldBothWays(ctx, check, 'after substituted QR');
}

export function completePass(results, set = scenarios) {
  const required = Object.keys(set);
  return (
    required.length > 0 &&
    results.length === required.length &&
    results.every(
      (result, index) =>
        result.name === required[index] &&
        result.passed === true &&
        result.checks.length > 0 &&
        result.checks.every((check) => check.ok === true),
    )
  );
}

// The default set is the #38 contact suite. Other suites pass their own scenarios.
export async function run(sdk, report = () => {}, set = scenarios) {
  const results = [];
  for (const [name, scenario] of Object.entries(set)) {
    const checks = [];
    const check = (label, ok, detail) => {
      checks.push({ label, ok: Boolean(ok), detail });
    };
    try {
      await scenario(sdk, check);
    } catch (error) {
      checks.push({ label: 'scenario completed', ok: false, detail: errorText(error) });
    }
    const passed = checks.length > 0 && checks.every((entry) => entry.ok);
    results.push({ name, passed, checks });
    report({ name, passed, checks });
  }
  return results;
}
