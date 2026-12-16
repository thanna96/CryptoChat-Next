// Same-account installation verification by short authentication string for #53.
// Reuses the #38 world: every trust decision comes from the SDK, the relay only moves requests.
// One invented person, Alice, signs in on synthetic installations. Bob is her verified contact.
import { ALICE, BOB, TEXT, code, sameIndices, world } from './scenarios.mjs';

// Device labels only. No platform code runs: either label can be the existing installation.
const PHONE = 'ALICEPHONE';
const WEB = 'ALICEWEB';
const SPARE = 'ALICESPARE'; // a second installation left waiting

// What one installation's SDK reports about another device.
async function deviceTrust(sdk, viewer, user, device) {
  const found = await viewer.machine.getDevice(new sdk.UserId(user), new sdk.DeviceId(device));
  if (!found) return 'unknown';
  if (found.isCrossSigningTrusted()) return 'cross-signed';
  if (found.isLocallyTrusted()) return 'local only';
  return 'untrusted';
}

// The trust each participant's SDK reports at one step.
async function trustTable(sdk, ctx) {
  const { existing, companion, spare, bob } = ctx;
  const own = async (person) => {
    const identity = await person.machine.getIdentity(new sdk.UserId(ALICE));
    const status = await person.machine.crossSigningStatus();
    return {
      identity: identity?.isVerified() ?? false,
      // Which private cross-signing keys this installation holds locally.
      keys:
        [
          status.hasMaster && 'master',
          status.hasSelfSigning && 'self-signing',
          status.hasUserSigning && 'user-signing',
        ]
          .filter(Boolean)
          .join('+') || 'none',
      bob: (await person.machine.getIdentity(new sdk.UserId(BOB)))?.isVerified() ?? false,
    };
  };
  const table = {
    existing: {
      companion: await deviceTrust(sdk, existing, ALICE, companion.device),
      ...(await own(existing)),
    },
    companion: {
      existing: await deviceTrust(sdk, companion, ALICE, existing.device),
      ...(await own(companion)),
    },
    bob: {
      alice: (await bob.machine.getIdentity(new sdk.UserId(ALICE))).isVerified(),
      existing: await deviceTrust(sdk, bob, ALICE, existing.device),
      companion: await deviceTrust(sdk, bob, ALICE, companion.device),
    },
  };
  if (spare) {
    table.existing.spare = await deviceTrust(sdk, existing, ALICE, SPARE);
    table.companion.spare = await deviceTrust(sdk, companion, ALICE, SPARE);
    table.bob.spare = await deviceTrust(sdk, bob, ALICE, SPARE);
  }
  return table;
}

const describe = (sample) =>
  'keyed ' +
  sample.keyed +
  ', read by ' +
  sample.readers +
  ', withheld ' +
  sample.withheld +
  (sample.failures.length ? '; ' + sample.failures.join(' | ') : '');

// VerificationRequest exposes cancelInfo as a property, Sas as a method.
const requestCode = (request) => request?.cancelInfo?.cancelCode();

const brief = (table) =>
  Object.entries(table)
    .map(([who, row]) => who + ' ' + JSON.stringify(row))
    .join('; ');

// Bob sends a fresh synthetic sample to Alice in a new room under the SDK's trusted-devices
// strategy. Reports which of Alice's devices received a key and which can decrypt it.
async function freshSample(sdk, ctx) {
  const { w, bob } = ctx;
  const room = new sdk.RoomId('!sample-' + crypto.randomUUID() + ':example.invalid');
  await w.send(bob, await bob.machine.getMissingSessions([new sdk.UserId(ALICE)]));
  const settings = new sdk.EncryptionSettings();
  settings.sharingStrategy = sdk.CollectStrategy.onlyTrustedDevices();
  const shares = await bob.machine.shareRoomKey(room, [new sdk.UserId(ALICE)], settings);
  const keyed = [];
  const withheld = [];
  for (const share of shares) {
    for (const devices of Object.values(JSON.parse(share.body).messages ?? {})) {
      for (const [device, content] of Object.entries(devices)) {
        if (share.event_type === 'm.room.encrypted') keyed.push(device);
        if (share.event_type === 'm.room_key.withheld') withheld.push(device + ' ' + content.code);
      }
    }
    await w.send(bob, share);
  }
  const content = await bob.machine.encryptRoomEvent(
    room,
    'm.room.message',
    JSON.stringify({ msgtype: 'm.text', body: TEXT }),
  );
  await w.settle();
  const event = JSON.stringify({
    type: 'm.room.encrypted',
    sender: BOB,
    event_id: '$' + crypto.randomUUID(),
    origin_server_ts: Date.now(),
    room_id: room.toString(),
    content: JSON.parse(content),
  });
  const readers = [];
  const failures = [];
  for (const person of [ctx.existing, ctx.companion, ctx.spare].filter(Boolean)) {
    const id = new sdk.RoomId(room.toString());
    const options = new sdk.DecryptionSettings(sdk.TrustRequirement.CrossSigned);
    let decrypted;
    try {
      decrypted = await person.machine.decryptRoomEvent(event, id, options);
    } catch (error) {
      // Match the pinned binding's explicit refusal as well as the relay's m.unverified notice.
      const reason = error?.maybe_withheld;
      if (reason !== 'The sender has disabled encrypting to unverified devices.') throw error;
      failures.push(person.device + ': ' + reason);
      continue;
    }
    if (JSON.parse(decrypted.event).content.body !== TEXT) {
      throw new Error('Unexpected sample content on ' + person.device);
    }
    readers.push(person.device);
  }
  return {
    keyed: keyed.sort().join() || 'none',
    readers: readers.sort().join() || 'none',
    withheld: withheld.sort().join() || 'none',
    failures,
  };
}

// Alice's existing installation and Bob verify each other, then Alice signs in on a companion.
async function account(sdk, { existingId = PHONE, spare = false } = {}) {
  const w = world(sdk);
  const existing = await w.join(ALICE, existingId);
  const bob = await w.join(BOB, 'BOBDEV');
  await w.settle();
  const contact = await w.sas(existing, bob);
  await w.confirm(existing, contact.sasA);
  await w.confirm(bob, contact.sasB);
  const companionId = existingId === PHONE ? WEB : PHONE;
  const companion = await w.join(ALICE, companionId, { crossSign: false });
  const ctx = { w, existing, bob, companion };
  if (spare) ctx.spare = await w.join(ALICE, SPARE, { crossSign: false });
  await w.settle();
  return ctx;
}

// Checks for any step at which the companion must not be trusted.
async function companionUntrusted(sdk, ctx, check, label) {
  const table = await trustTable(sdk, ctx);
  check(
    label + ': the existing installation does not trust the companion',
    table.existing.companion === 'untrusted' && table.existing.identity,
    brief(table),
  );
  check(
    label + ': the companion trusts neither the existing installation nor Alice’s identity',
    table.companion.existing === 'untrusted' &&
      !table.companion.identity &&
      table.companion.keys === 'none',
  );
  check(
    label + ': Bob still trusts Alice and her existing installation but not the companion',
    table.bob.alice && table.bob.existing === 'cross-signed' && table.bob.companion === 'untrusted',
  );
  const sample = await freshSample(sdk, ctx);
  check(
    label + ': only the existing installation receives and reads a fresh sample',
    sample.keyed === ctx.existing.device &&
      sample.readers === ctx.existing.device &&
      sample.withheld ===
        [ctx.companion.device, ctx.spare && SPARE]
          .filter(Boolean)
          .sort()
          .map((device) => device + ' m.unverified')
          .join(),
    describe(sample),
  );
}

async function companionTrusted(sdk, ctx, check, label) {
  const table = await trustTable(sdk, ctx);
  check(
    label + ': the existing installation reports cross-signing trust in the companion',
    table.existing.companion === 'cross-signed',
    brief(table),
  );
  check(
    label + ': the companion trusts the existing installation and Alice’s identity',
    table.companion.existing === 'cross-signed' && table.companion.identity,
  );
  check(
    label + ': Bob trusts the companion through Alice’s identity',
    table.bob.alice &&
      table.bob.existing === 'cross-signed' &&
      table.bob.companion === 'cross-signed',
  );
  // The SDK requests and shares the private cross-signing keys by itself after approval.
  const asked = ctx.w.relay.log.some(
    (entry) => entry.type === 'm.secret.request' && entry.from.device === ctx.companion.device,
  );
  const { keys, bob } = table.companion;
  check(
    label + ': the companion obtains all private cross-signing keys',
    asked && keys === 'master+self-signing+user-signing' && bob,
    'secret request ' + asked + ', keys ' + keys + ', trusts Bob ' + bob,
  );
  const sample = await freshSample(sdk, ctx);
  const both = [PHONE, WEB].sort().join();
  check(
    label + ': both installations receive and read a fresh sample',
    sample.keyed === both && sample.readers === both && sample.withheld === 'none',
    describe(sample),
  );
  return table;
}

// Both installations derive the same values, then confirm in the given order.
async function selfSas(sdk, check, { existingId, initiator, firstConfirm }) {
  const ctx = await account(sdk, { existingId });
  const { w } = ctx;
  await companionUntrusted(sdk, ctx, check, 'after sign-in alone');
  const pick = (role) =>
    role === 'existing' ? [ctx.existing, ctx.companion] : [ctx.companion, ctx.existing];
  const [from, to] = pick(initiator);
  const flows = await w.sas(from, to);
  const byPerson = new Map([
    [from, flows.sasA],
    [to, flows.sasB],
  ]);
  check(
    'both installations show the same seven emoji',
    sameIndices(flows.sasA.emojiIndex(), flows.sasB.emojiIndex()) &&
      flows.sasA.emojiIndex().length === 7,
  );
  check(
    'both installations show the same decimals',
    sameIndices(flows.sasA.decimals(), flows.sasB.decimals()),
  );
  const [first, second] = pick(firstConfirm);
  await w.confirm(first, byPerson.get(first));
  check(
    'one confirmation completes neither installation',
    !flows.sasA.isDone() && !flows.sasB.isDone(),
  );
  await companionUntrusted(sdk, ctx, check, 'after one confirmation');
  await w.confirm(second, byPerson.get(second));
  check('both installations finish', flows.sasA.isDone() && flows.sasB.isDone());
  return { ctx, table: await companionTrusted(sdk, ctx, check, 'after both confirmations') };
}

export const sameAccountScenarios = {
  async 'own SAS, phone trusted, started and first confirmed by the phone'(sdk, check) {
    await selfSas(sdk, check, {
      existingId: PHONE,
      initiator: 'existing',
      firstConfirm: 'existing',
    });
  },

  async 'own SAS, browser trusted, started and first confirmed by the new phone'(sdk, check) {
    await selfSas(sdk, check, {
      existingId: WEB,
      initiator: 'companion',
      firstConfirm: 'companion',
    });
  },

  async 'own verification declined by the existing installation'(sdk, check) {
    const ctx = await account(sdk);
    const { w, existing, companion } = ctx;
    const device = await companion.machine.getDevice(
      new sdk.UserId(ALICE),
      new sdk.DeviceId(PHONE),
    );
    const [outgoing, toDevice] = device.requestVerification([sdk.VerificationMethod.SasV1]);
    await w.send(companion, toDevice);
    await w.settle();
    const incoming = existing.machine.getVerificationRequest(
      new sdk.UserId(ALICE),
      outgoing.flowId,
    );
    check('the existing installation receives the companion’s request', Boolean(incoming));
    await w.send(existing, incoming.cancel());
    await w.settle();
    check(
      'both requests are cancelled by a person',
      outgoing.isCancelled() &&
        incoming.isCancelled() &&
        requestCode(outgoing) === 'm.user' &&
        requestCode(incoming) === 'm.user',
      requestCode(outgoing) + ', ' + requestCode(incoming),
    );
    check('no SAS can start after the decline', (await outgoing.startSas()) === undefined);
    await companionUntrusted(sdk, ctx, check, 'after decline');
  },

  async 'own SAS confirmed by the existing installation, then cancelled by the companion'(
    sdk,
    check,
  ) {
    const ctx = await account(sdk);
    const { w, existing, companion } = ctx;
    const { sasA, sasB } = await w.sas(existing, companion);
    await w.confirm(existing, sasA);
    await w.send(companion, sasB.cancel());
    await w.settle();
    check(
      'both installations record a person’s cancellation',
      code(sasA) === 'm.user' && code(sasB) === 'm.user',
    );
    check(
      'a late confirmation by the companion sends nothing',
      (await sasB.confirm()).length === 0,
    );
    await companionUntrusted(sdk, ctx, check, 'after one-sided confirmation and cancellation');
  },

  async 'own request with a second installation waiting'(sdk, check) {
    const ctx = await account(sdk, { spare: true });
    const { w, existing, companion, spare } = ctx;
    const methods = [sdk.VerificationMethod.SasV1];
    const alice = new sdk.UserId(ALICE);
    // The companion asks Alice's other installations through her identity.
    const askAll = async () => {
      const identity = await companion.machine.getIdentity(alice);
      const [outgoing, toDevices] = await identity.requestVerification(methods);
      await w.send(companion, toDevices);
      await w.settle();
      return { outgoing, addressed: Object.keys(JSON.parse(toDevices.body).messages[ALICE]) };
    };
    const first = await askAll();
    check(
      'the SDK addresses the companion’s request to the existing installation only',
      first.addressed.join() === existing.device &&
        !spare.machine.getVerificationRequest(alice, first.outgoing.flowId),
      'addressed ' + first.addressed.join(),
    );
    // The waiting installation asks directly while the companion's request is still open.
    const target = await spare.machine.getDevice(alice, new sdk.DeviceId(existing.device));
    const [waiting, waitingRequest] = target.requestVerification(methods);
    await w.send(spare, waitingRequest);
    await w.settle();
    const cancelled = w.relay.log
      .filter(
        (entry) =>
          entry.type === 'm.key.verification.cancel' && entry.from.device === existing.device,
      )
      .map((entry) => entry.to.device)
      .sort()
      .join();
    check(
      'the existing installation’s SDK cancels both concurrent requests',
      first.outgoing.isCancelled() &&
        waiting.isCancelled() &&
        requestCode(first.outgoing) === 'm.user' &&
        requestCode(waiting) === 'm.user' &&
        cancelled === [SPARE, companion.device].sort().join(),
      requestCode(first.outgoing) + ', ' + requestCode(waiting) + ' from ' + cancelled,
    );
    await companionUntrusted(sdk, ctx, check, 'after the concurrent requests');
    // The companion asks again on its own. The waiting installation stays signed in and idle.
    const retry = await askAll();
    const atExisting = existing.machine.getVerificationRequest(alice, retry.outgoing.flowId);
    await w.send(existing, atExisting.acceptWithMethods(methods));
    await w.settle();
    const [sasCompanion, start] = await retry.outgoing.startSas();
    await w.send(companion, start);
    await w.settle();
    const sasExisting = atExisting.getVerification();
    await w.send(existing, sasExisting.accept());
    await w.settle();
    check(
      'both sides show the same values on the retry',
      sameIndices(sasCompanion.emojiIndex(), sasExisting.emojiIndex()) &&
        sameIndices(sasCompanion.decimals(), sasExisting.decimals()),
    );
    await w.confirm(existing, sasExisting);
    await w.confirm(companion, sasCompanion);
    check(
      'the existing installation and companion finish',
      sasCompanion.isDone() && sasExisting.isDone(),
    );
    const table = await trustTable(sdk, ctx);
    check(
      'the existing installation and companion trust each other, not the waiting installation',
      table.existing.companion === 'cross-signed' &&
        table.companion.existing === 'cross-signed' &&
        table.existing.spare === 'untrusted' &&
        table.companion.spare === 'untrusted',
      brief(table),
    );
    check(
      'Bob trusts the existing installation and companion but not the waiting installation',
      table.bob.alice &&
        table.bob.existing === 'cross-signed' &&
        table.bob.companion === 'cross-signed' &&
        table.bob.spare === 'untrusted',
    );
    const both = [PHONE, WEB].sort().join();
    const sample = await freshSample(sdk, ctx);
    check(
      'the waiting installation neither receives nor reads a fresh sample',
      sample.keyed === both &&
        sample.readers === both &&
        sample.withheld === SPARE + ' m.unverified',
      describe(sample),
    );
  },
};
