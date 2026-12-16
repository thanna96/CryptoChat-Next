/* global crypto, document, fetch, indexedDB, location, navigator, performance, URL */
// One synthetic installation in one persistent browser profile. The SDK keeps its crypto state
// in its own IndexedDB store. This module adds the application's outbox, received text,
// accepted-event record and sync positions in a separate IndexedDB database.
// Every trust and decryption decision comes from the SDK's public API.
import * as sdk from './matrix/index.mjs';
import { duplicateReason, materialOf } from './megolm.mjs';
import { holdReason } from './outbox.mjs';

const ROOM = '!candidate:example.invalid';
const uid = (user) => new sdk.UserId(user);
const masterOf = (json) => (json ? Object.values(JSON.parse(json).keys)[0] : null);

let me;
let peer;
let machine;
let db;
const shown = new Map(); // flow ID -> QR code this device displays
const requests = new Map(); // flow ID -> verification request, kept after the SDK finishes it

// Stops at a named boundary so the driver can kill the browser process there.
function pause(point, detail = {}) {
  globalThis.paused = { point, ...detail };
  document.title = 'paused-' + point;
  return new Promise(() => {});
}
export const peek = () => globalThis.paused ?? null;

async function relay(op, extra = {}) {
  const response = await fetch(new URL('relay', location.href), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, user: me.user, device: me.device, ...extra }),
  });
  const body = await response.json();
  if (!response.ok) throw Error(op + ' refused: ' + body.error);
  return body;
}

const requestResult = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('Database deletion blocked'));
  });

function openApp() {
  const request = indexedDB.open('candidate-app', 1);
  request.onupgradeneeded = () => {
    const app = request.result;
    app.createObjectStore('kv');
    app.createObjectStore('outbox', { keyPath: 'id' });
    app.createObjectStore('received', { keyPath: 'eventId' });
    app.createObjectStore('seen');
  };
  return requestResult(request);
}

// One durable transaction. Each operation is [store, 'put' | 'delete', value or key, key].
function write(operations) {
  return new Promise((resolve, reject) => {
    const stores = [...new Set(operations.map(([store]) => store))];
    const transaction = db.transaction(stores, 'readwrite', { durability: 'strict' });
    for (const [store, action, value, key] of operations) {
      if (action === 'put') transaction.objectStore(store).put(value, key);
      else transaction.objectStore(store).delete(value);
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}
const read = (store, key) => requestResult(db.transaction(store).objectStore(store).get(key));
const readAll = (store) => requestResult(db.transaction(store).objectStore(store).getAll());

const operations = () => ({
  [sdk.RequestType.KeysUpload]: 'keysUpload',
  [sdk.RequestType.KeysQuery]: 'keysQuery',
  [sdk.RequestType.KeysClaim]: 'keysClaim',
  [sdk.RequestType.ToDevice]: 'toDevice',
  [sdk.RequestType.SignatureUpload]: 'signaturesUpload',
});

async function send(request, stopAfterRelay) {
  if (!request) return;
  const op = operations()[request.type];
  if (!op) throw Error('Unexpected request type ' + request.type);
  const result = await relay(op, { body: JSON.parse(request.body), eventType: request.event_type });
  if (stopAfterRelay) await pause(stopAfterRelay);
  if (request.id) {
    await machine.markRequestAsSent(request.id, request.type, JSON.stringify(result));
  }
}

async function flush() {
  for (let round = 0; round < 20; round += 1) {
    const requests = await machine.outgoingRequests();
    if (requests.length === 0) return round > 0;
    for (const request of requests) await send(request);
  }
  throw Error('Outgoing requests did not settle');
}

async function syncOnce() {
  const since = (await read('kv', 'since')) ?? 0;
  const { events, changed, oneTimeKeyCount, next } = await relay('sync', { since });
  await machine.receiveSyncChanges(
    JSON.stringify(events),
    new sdk.DeviceLists(changed.map(uid), []),
    new Map([['signed_curve25519', oneTimeKeyCount]]),
    new Set(),
  );
  if (next !== since) await write([['kv', 'put', next, 'since']]);
  return events.length + changed.length > 0;
}

// One round of uploads, queries and to-device delivery. True if anything moved.
export async function step() {
  const before = await flush();
  const synced = await syncOnce();
  const after = await flush();
  return before || synced || after;
}

export async function view() {
  const identity = await machine.getIdentity(uid(peer));
  if (!identity) return null;
  const devices = (await machine.getUserDevices(uid(peer))).devices();
  return {
    masterKey: masterOf(identity.masterKey),
    verified: identity.isVerified(),
    violation: identity.hasVerificationViolation(),
    previouslyVerified: identity.wasPreviouslyVerified(),
    devices: devices.map((device) => ({
      id: device.deviceId.toString(),
      verified: device.isVerified(),
    })),
  };
}

async function describe() {
  const status = await machine.crossSigningStatus();
  const own = await machine.getIdentity(uid(me.user));
  const versions = sdk.getVersions();
  return {
    deviceId: machine.deviceId.toString(),
    curve25519: machine.identityKeys.curve25519.toBase64(),
    ed25519: machine.identityKeys.ed25519.toBase64(),
    created: machine.deviceCreationTimeMs,
    ownMaster: masterOf(own?.masterKey),
    crossSigning: [status.hasMaster, status.hasSelfSigning, status.hasUserSigning],
    peer: await view(),
    versions: { crypto: versions.matrix_sdk_crypto, vodozemac: versions.vodozemac },
    userAgent: navigator.userAgent,
  };
}

// Opens the SDK store and the app database. `create` makes a new cross-signing identity.
// A reopen never bootstraps, so a missing identity shows up instead of being replaced.
export async function open({ user, device, peerUser, storeName, passphrase, create }) {
  await sdk.initAsync();
  me = { user, device };
  peer = peerUser;
  machine = await sdk.OlmMachine.initialize(
    uid(user),
    new sdk.DeviceId(device),
    storeName,
    passphrase,
  );
  db = await openApp();
  if (create) {
    await flush();
    const requests = await machine.bootstrapCrossSigning(true);
    await send(requests.uploadKeysRequest);
    await relay('signingKeysUpload', { body: JSON.parse(requests.uploadSigningKeysRequest.body) });
    await send(requests.uploadSignaturesRequest);
  }
  await machine.updateTrackedUsers([uid(peer)]);
  await flush();
  return describe();
}

export const state = () => describe();

async function peerDevice() {
  const devices = (await machine.getUserDevices(uid(peer))).devices();
  if (devices.length !== 1)
    throw Error('Expected one contact installation, found ' + devices.length);
  return devices[0];
}

function request(flowId) {
  const found = requests.get(flowId) ?? machine.getVerificationRequest(uid(peer), flowId);
  if (!found) throw Error('Verification request not found');
  requests.set(flowId, found);
  return found;
}
const methods = (names) => names.map((name) => sdk.VerificationMethod[name]);

export async function requestVerification(names) {
  const [outgoing, toDevice] = (await peerDevice()).requestVerification(methods(names));
  requests.set(outgoing.flowId, outgoing);
  await send(toDevice);
  return outgoing.flowId;
}

export async function acceptVerification(flowId, names) {
  await send(request(flowId).acceptWithMethods(methods(names)));
}

export async function startSas(flowId) {
  const [, start] = await request(flowId).startSas();
  await send(start);
}

function sas(flowId) {
  const flow = request(flowId).getVerification();
  if (!(flow instanceof sdk.Sas)) throw Error('No SAS flow');
  return flow;
}

export async function acceptSas(flowId) {
  await send(sas(flowId).accept());
}

export function sasCodes(flowId) {
  const flow = sas(flowId);
  return {
    emoji: flow.emojiIndex() ? [...flow.emojiIndex()] : null,
    decimals: flow.decimals() ? [...flow.decimals()] : null,
  };
}

export async function confirmSas(flowId) {
  for (const outgoing of await sas(flowId).confirm()) await send(outgoing);
}

export async function showQr(flowId) {
  const code = await request(flowId).generateQrCode();
  if (!code) throw Error('No QR code offered');
  shown.set(flowId, code);
  return [...code.toBytes()];
}

export async function scanQr(flowId, bytes) {
  const flow = await request(flowId).scanQrCode(
    sdk.QrCodeScan.fromBytes(new Uint8ClampedArray(bytes)),
  );
  await send(flow.reciprocate());
}

export async function confirmScanned(flowId) {
  const code = shown.get(flowId);
  if (!code?.hasBeenScanned()) throw Error('The QR code has not been scanned');
  await send(code.confirmScanning());
}

export function flowState(flowId) {
  const found = request(flowId);
  return {
    done: found.isDone(),
    cancelled: found.isCancelled(),
    code: found.cancelInfo?.cancelCode(),
  };
}

export async function queue(text) {
  const current = await view();
  const item = {
    id: crypto.randomUUID(),
    at: performance.timeOrigin + performance.now(),
    text,
    queuedMasterKey: current?.masterKey ?? null,
    state: 'queued',
  };
  await write([['outbox', 'put', item]]);
  return item.id;
}

export async function outbox() {
  const items = await readAll('outbox');
  return items
    .sort((a, b) => a.at - b.at)
    .map(({ id, state, sessionId, index, eventId, txnId }) => ({
      id,
      state,
      sessionId,
      index,
      eventId,
      txnId,
    }));
}

// Release order: the outbox rule, then the SDK's strict key sharing, encryption, an app commit
// of the ciphertext and its transaction ID, submission and an app commit of the event ID.
// A stored ciphertext is resubmitted unchanged, never encrypted again.
export async function release(id, { stop, rotateEachMessage } = {}) {
  let item = await read('outbox', id);
  if (!item) throw Error('Unknown outbox item');
  if (item.state === 'sent') return { state: 'sent', eventId: item.eventId };
  if (item.state === 'needs confirmation') return { held: 'needs confirmation' };
  if (item.state === 'queued') {
    const reason = holdReason({ queuedMasterKey: item.queuedMasterKey, identity: await view() });
    if (reason) {
      if (reason === 'identity changed after queueing') {
        await write([['outbox', 'put', { ...item, state: 'needs confirmation' }]]);
      }
      return { held: reason };
    }
    await send(await machine.getMissingSessions([uid(peer)]));
    const settings = new sdk.EncryptionSettings();
    settings.sharingStrategy = sdk.CollectStrategy.errorOnUnverifiedUserProblem();
    if (rotateEachMessage) settings.rotationPeriodMessages = 1n;
    let shares;
    try {
      shares = await machine.shareRoomKey(new sdk.RoomId(ROOM), [uid(peer)], settings);
    } catch (error) {
      if (String(error?.message).endsWith('one or more verified users have unsigned devices')) {
        return { held: 'unsigned device' };
      }
      throw error;
    }
    if (stop === 'keys-sent' && shares.length === 0) throw Error('No key share to interrupt');
    for (const share of shares) await send(share, stop === 'keys-sent' ? stop : undefined);
    const content = JSON.parse(
      await machine.encryptRoomEvent(
        new sdk.RoomId(ROOM),
        'm.room.message',
        JSON.stringify({ msgtype: 'm.text', body: item.text }),
      ),
    );
    const material = materialOf(content);
    if (stop === 'encrypted') await pause('encrypted', { content, ...material });
    item = { ...item, state: 'encrypted', content, txnId: crypto.randomUUID(), ...material };
    await write([['outbox', 'put', item]]);
    if (stop === 'persisted') await pause('persisted', material);
  }
  const result = await relay('submit', { txnId: item.txnId, content: item.content });
  if (stop === 'submitted') await pause('submitted', { eventId: result.event_id });
  await write([['outbox', 'put', { ...item, state: 'sent', eventId: result.event_id }]]);
  return {
    eventId: result.event_id,
    repeated: result.repeated,
    sessionId: item.sessionId,
    index: item.index,
    content: item.content,
  };
}

function decryptionError(error) {
  const code = error?.code;
  return {
    code: typeof code === 'number' ? sdk.DecryptionErrorCode[code] : undefined,
    message: String(error?.description ?? error?.message ?? error).slice(0, 160),
  };
}

async function decrypt(event) {
  const full = { ...event, origin_server_ts: Date.now(), room_id: ROOM };
  try {
    const result = await machine.decryptRoomEvent(
      JSON.stringify(full),
      new sdk.RoomId(ROOM),
      new sdk.DecryptionSettings(sdk.TrustRequirement.CrossSigned),
    );
    return {
      body: JSON.parse(result.event).content.body,
      sender: result.sender.toString(),
      shield: sdk.ShieldColor[result.shieldState(true).color],
    };
  } catch (error) {
    return { error: decryptionError(error) };
  }
}

// Reads the room feed from the stored cursor. The SDK result is recorded for every event,
// including those the app refuses to show.
export async function receive({ stop } = {}) {
  let cursor = (await read('kv', 'cursor')) ?? 0;
  const { events } = await relay('room', { cursor });
  const outcomes = [];
  for (const event of events) {
    cursor += 1;
    const base = { eventId: event.event_id };
    let material;
    try {
      material = materialOf(event.content);
    } catch (error) {
      await write([['kv', 'put', cursor, 'cursor']]);
      outcomes.push({ ...base, outcome: 'malformed', detail: error.message });
      continue;
    }
    const key = material.sessionId + '#' + material.index;
    const prior = await read('seen', key);
    const reason = prior
      ? duplicateReason(new Map([[key, prior]]), {
          eventId: event.event_id,
          ...material,
          ciphertext: event.content.ciphertext,
        })
      : null;
    const result = await decrypt(event);
    const observed = { ...base, ...material, sdk: result.error ? 'refused' : 'decrypted' };
    if (reason || result.error) {
      await write([['kv', 'put', cursor, 'cursor']]);
      outcomes.push({ ...observed, outcome: reason ?? 'undecryptable', error: result.error });
      continue;
    }
    if (stop === 'decrypted') await pause('decrypted', base);
    await write([
      ['received', 'put', { eventId: event.event_id, sender: result.sender, text: result.body }],
      ['seen', 'put', { eventId: event.event_id, ciphertext: event.content.ciphertext }, key],
    ]);
    if (stop === 'stored') await pause('stored', base);
    await write([['kv', 'put', cursor, 'cursor']]);
    outcomes.push({ ...observed, outcome: 'shown', text: result.body, shield: result.shield });
  }
  return outcomes;
}

export const received = () => readAll('received');

export async function deleteReceived(eventId) {
  await write([
    ['received', 'delete', eventId],
    ['kv', 'put', true, 'deleted:' + eventId],
  ]);
}

// Asks the SDK to decrypt a retained copy directly, outside the app's rules.
export const decryptCopy = (event) => decrypt(event);

// Lists the SDK's inbound session IDs. The predicate declines every export,
// so no key material leaves the SDK.
export async function inboundSessions() {
  const ids = [];
  await machine.exportRoomKeys((session) => {
    ids.push(session.sessionId);
    return false;
  });
  return ids.sort();
}

export async function roomKeyCount() {
  return (await machine.roomKeyCounts()).total;
}

export const invalidateOutbound = () => machine.invalidateGroupSession(new sdk.RoomId(ROOM));

export async function deleteSent(id) {
  await write([['outbox', 'delete', id]]);
}

// Public OlmMachine methods whose names suggest deleting or discarding stored material.
export function deletionMethods() {
  return Object.getOwnPropertyNames(sdk.OlmMachine.prototype)
    .filter((name) => /delete|remove|forget|discard|purge|clear|invalidate|erase|wipe/i.test(name))
    .sort();
}

export function close() {
  machine?.close();
  db?.close();
  machine = db = null;
}

// The browser equivalent of clearing this origin's site data, from a page that has not
// opened the SDK. Returns the database names it removed.
export async function clearSiteData() {
  const names = (await indexedDB.databases()).map((entry) => entry.name).sort();
  for (const name of names) await requestResult(indexedDB.deleteDatabase(name));
  return names;
}
