import type * as Sdk from '@matrix-org/matrix-sdk-crypto-wasm';
import type { SyncCrypto } from '@cryptochat/contracts/live';
import {
  CryptoRefused,
  type CryptoPort,
  type CryptoSend,
  type CryptoSession,
  type OpenOptions,
  type PeerIdentity,
  type Verification,
} from '../../live/crypto-port';
import {
  messageEventType,
  olmContent,
  olmMessageFor,
  olmPosition,
  onlySigningKey,
  outgoingPositions,
  payloadText,
  receivedDecision,
  receivedKey,
  requestKind,
  sentDecision,
  verificationState,
  vouchedKeys,
  vouchesFor,
  type MessagePayload,
  type OlmPosition,
} from './helpers';
import type { SdkModule } from './load';
import { deleteStore, openGuard, pendingDeletes, type Guard } from './storage';

// The live client's crypto, driven only through the Matrix Rust SDK's public WASM API. The SDK
// makes every trust and decryption decision. This module moves its requests through `send`,
// serializes access to its store and refuses anything it cannot prove. It trusts a contact only
// while the SDK does and their identity key is the one this installation verified last.
//
// Chat text travels as Olm-encrypted to-device content, produced by `Device.encryptToDeviceEvent`
// and decrypted by `OlmMachine.receiveSyncChangesMsc4186`, the same Olm channel the SDK uses for
// its own key traffic. Olm deletes each message key once it decrypts, so a retained ciphertext
// cannot be read again by an installation that handled it. The guard database records every
// Olm position sent and received, a digest of each verified identity key and a counter that the
// service compares on every call.

type Outgoing = {
  readonly id?: string;
  readonly type: Sdk.RequestType;
  readonly body: string;
  readonly event_type?: string;
  readonly txn_id?: string;
};

/** Stores opened by the SDK in this page. The SDK keeps their connections until a reload. */
const touched = new Set<string>();
/** Stores with a live session in this page. */
const active = new Set<string>();

const rolledBack = () =>
  new CryptoRefused(
    'rolled_back',
    'This browser’s crypto storage is older than its own records. Replace the installation.',
  );

function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Binds a contact's identity key to the contact, so a record never fits another person. */
const keyDigest = (userId: string, key: string) => sha256(userId + '|' + key);

async function processPending() {
  for (const name of pendingDeletes.list()) {
    if (touched.has(name)) continue;
    if (await deleteStore(name)) pendingDeletes.remove(name);
  }
}

export function createMatrixPort(load: () => Promise<SdkModule>): CryptoPort {
  return {
    async open(options) {
      await processPending();
      const { storeName } = options;
      if (active.has(storeName)) {
        throw new CryptoRefused('store_busy', 'This store is already open in this page.');
      }
      if (pendingDeletes.list().includes(storeName)) {
        throw new CryptoRefused('reload_required', 'This store is being deleted. Reload first.');
      }
      active.add(storeName);
      let guard: Guard | undefined;
      let machine: Sdk.OlmMachine | undefined;
      try {
        guard = await openGuard(storeName);
        // The service compares the counter before the SDK reads its store or sends anything.
        await options.checkState?.(guard.generation);
        const sdk = await load();
        touched.add(storeName);
        const handle = await sdk.StoreHandle.openWithKey(storeName, options.storeKey);
        machine = await sdk.OlmMachine.initFromStore(
          new sdk.UserId(options.userId),
          new sdk.DeviceId(options.deviceId),
          handle,
        );
        const session = new MatrixSession(sdk, machine, guard, options);
        await session.start();
        return session.api();
      } catch (error) {
        machine?.close();
        guard?.close();
        active.delete(storeName);
        throw error;
      }
    },

    async destroy(storeName) {
      if (active.has(storeName) || touched.has(storeName)) {
        // The SDK does not release its IndexedDB connection on close, so deletion from this
        // page would block forever. Record it and finish on the next page load.
        pendingDeletes.add(storeName);
        throw new CryptoRefused(
          'reload_required',
          'The store was opened in this page. It will be deleted after a reload.',
        );
      }
      pendingDeletes.add(storeName);
      if (await deleteStore(storeName)) {
        pendingDeletes.remove(storeName);
        return;
      }
      throw new CryptoRefused(
        'reload_required',
        'Another page holds the store open. It will be deleted after that page reloads or closes.',
      );
    },
  };
}

class MatrixSession {
  private readonly lock = serial();
  private readonly verifications = new Map<string, VerificationFlow>();
  private readonly verificationListeners = new Set<(verification: Verification) => void>();
  private readonly own: string;
  private closed = false;
  /** Set once the SDK's store proved older than the guard. Every later call is refused. */
  private rolledBack = false;
  readonly sdk: SdkModule;
  readonly machine: Sdk.OlmMachine;
  private readonly guard: Guard;
  private readonly options: OpenOptions;

  constructor(sdk: SdkModule, machine: Sdk.OlmMachine, guard: Guard, options: OpenOptions) {
    this.sdk = sdk;
    this.machine = machine;
    this.guard = guard;
    this.options = options;
    this.own = options.userId;
  }

  api(): CryptoSession {
    return {
      receiveSync: (crypto) => this.run(() => this.receiveSync(crypto)),
      peer: (userId) => this.run(() => this.peer(userId)),
      requestVerification: (userId) => this.run(() => this.requestVerification(userId)),
      onVerification: (listener) => {
        this.verificationListeners.add(listener);
        // Deliver requests that arrived before anyone listened.
        for (const flow of this.verifications.values()) {
          if (flow.incoming && flow.state !== 'done' && flow.state !== 'cancelled') {
            queueMicrotask(() => listener(flow.view));
          }
        }
        return () => this.verificationListeners.delete(listener);
      },
      encrypt: (roomId, peerUserId, text, messageId) =>
        this.run(() => this.encrypt(roomId, peerUserId, text, messageId)),
      decrypt: (envelope) => this.run(() => this.decrypt(envelope)),
      generation: () => this.guard.generation,
      close: () => this.close(),
    };
  }

  /** Runs one operation with exclusive use of the SDK store. */
  run<T>(task: () => Promise<T>): Promise<T> {
    return this.lock(async () => {
      if (this.rolledBack) throw rolledBack();
      if (this.closed) throw new CryptoRefused('store_busy', 'The crypto session is closed.');
      return task();
    });
  }

  private uid(user: string) {
    return new this.sdk.UserId(user);
  }

  // -- Requests ------------------------------------------------------------------------------

  private get send(): CryptoSend {
    return this.options.send;
  }

  async sendRequest(request: Outgoing | undefined | null): Promise<void> {
    if (!request) return;
    const kind = requestKind(this.sdk.RequestType[request.type]);
    const body: unknown = JSON.parse(request.body);
    const route =
      kind === 'to_device'
        ? { eventType: request.event_type as string, txnId: request.txn_id as string }
        : undefined;
    // Every Olm message the SDK sends on its own passes the same sender rule as chat text.
    if (kind === 'to_device') await this.guardSent(outgoingPositions(body), request.body);
    const response = await this.send(kind, body, route);
    if (request.id) {
      await this.machine.markRequestAsSent(
        request.id,
        request.type,
        JSON.stringify(response ?? {}),
      );
    }
    if (kind === 'keys_query') await this.keysChanged(body);
  }

  /** Sends every request the SDK has queued until it has none left. */
  async flush(): Promise<void> {
    for (let round = 0; round < 20; round += 1) {
      const requests = (await this.machine.outgoingRequests()) as Outgoing[];
      if (requests.length === 0) return;
      for (const request of requests) await this.sendRequest(request);
    }
    throw new Error('Crypto requests did not settle');
  }

  /** Fetches current keys for these people now, even if no change was announced. */
  private async refresh(users: string[]): Promise<void> {
    await this.machine.updateTrackedUsers(users.map((user) => this.uid(user)));
    await this.flush();
    const query = this.machine.queryKeysForUsers(users.map((user) => this.uid(user)));
    await this.sendRequest(query as Outgoing);
  }

  private async bootstrap(reset: boolean): Promise<void> {
    const requests = await this.machine.bootstrapCrossSigning(reset);
    await this.sendRequest(requests.uploadKeysRequest as Outgoing | undefined);
    await this.send('signing_keys_upload', JSON.parse(requests.uploadSigningKeysRequest.body));
    await this.sendRequest(requests.uploadSignaturesRequest as Outgoing);
  }

  // -- Lifecycle -----------------------------------------------------------------------------

  start(): Promise<void> {
    return this.run(async () => {
      await this.flush();
      const status = await this.machine.crossSigningStatus();
      const complete = status.hasMaster && status.hasSelfSigning && status.hasUserSigning;
      status.free();
      if (!complete) {
        await this.bootstrap(true);
      } else {
        // An earlier open may have stopped before the identity reached the service.
        await this.refresh([this.own]);
        const identity = (await this.machine.getIdentity(this.uid(this.own))) as
          Sdk.OwnUserIdentity | undefined;
        if (!identity || !(await identity.trustsOurOwnDevice())) await this.bootstrap(false);
      }
      await this.flush();
    });
  }

  async close(): Promise<void> {
    await this.lock(async () => {
      if (this.closed) return;
      this.closed = true;
      this.verificationListeners.clear();
      this.guard.close();
      this.machine.close();
      active.delete(this.options.storeName);
    });
  }

  // -- Sync ----------------------------------------------------------------------------------

  private async receiveSync(sync: SyncCrypto): Promise<void> {
    // The SDK ignores key changes for people it does not track and drops a verification request
    // from a device it has no keys for. The service lists only the caller and accepted contacts,
    // so track them and every to-device sender, and fetch their keys before the events are read.
    const senders = (sync.toDevice ?? [])
      .map((event) => (event as { sender?: unknown } | null)?.sender)
      .filter((sender): sender is string => typeof sender === 'string');
    const users = [...new Set([...(sync.deviceListsChanged ?? []), ...senders])];
    if (users.length > 0) {
      await this.machine.updateTrackedUsers(users.map((user) => this.uid(user)));
      await this.flush();
    }
    await this.reading(async () => {
      const processed = await this.machine.receiveSyncChanges(
        JSON.stringify(sync.toDevice ?? []),
        new this.sdk.DeviceLists(
          (sync.deviceListsChanged ?? []).map((user) => this.uid(user)),
          [],
        ),
        new Map(Object.entries(sync.oneTimeKeyCounts ?? {})),
        new Set(sync.unusedFallbackKeyTypes ?? []),
      );
      type Event = { type?: unknown; sender?: unknown; content?: { transaction_id?: unknown } };
      const events: (Event | null)[] = [];
      for (const event of processed) {
        try {
          events.push(JSON.parse(event.rawEvent));
        } catch {
          continue;
        } finally {
          event.free();
        }
      }
      for (const event of events) this.sawVouched(event);
      for (const event of events) {
        if (
          event?.type === 'm.key.verification.request' &&
          typeof event.sender === 'string' &&
          event.sender !== this.own &&
          typeof event.content?.transaction_id === 'string'
        ) {
          await this.adoptIncoming(event.sender, event.content.transaction_id);
        }
      }
    });
    // Before the next key query, so the key is still the one the comparison covered.
    await this.recordVerified();
    // The SDK has the events now. What it wants to send stays queued if this fails, so a lost
    // connection must not make the caller hand over the same events again.
    await this.flush().catch((error: unknown) => {
      if (this.rolledBack) throw error;
    });
  }

  /**
   * Hands events to the SDK and goes through what it read. If that stops half way, the SDK may have
   * acted on an event nobody here saw, so no comparison that is open now can verify anyone.
   */
  private async reading<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      for (const flow of this.verifications.values()) flow.voided = true;
      throw error;
    }
  }

  // -- Identity ------------------------------------------------------------------------------

  private async identity(userId: string): Promise<Sdk.OtherUserIdentity | undefined> {
    if (userId === this.own) throw new Error('A contact must be another person');
    const identity = await this.machine.getIdentity(this.uid(userId));
    return identity as Sdk.OtherUserIdentity | undefined;
  }

  /** The SDK's current view of a contact. `key` is undefined unless there is one usable key. */
  private async published(userId: string) {
    const identity = await this.identity(userId);
    if (!identity) return undefined;
    try {
      return {
        signed: identity.isVerified() && !identity.hasVerificationViolation(),
        violation: identity.hasVerificationViolation(),
        key: onlySigningKey(identity.selfSigningKey) && onlySigningKey(identity.masterKey),
      };
    } finally {
      identity.free();
    }
  }

  /**
   * How this installation sees a contact. The SDK trusts every identity this account ever signed,
   * so on its own it would trust a replaced one again if the service listed it again. The guard
   * holds the one key this installation verified last, and only that key counts.
   */
  private async trust(userId: string): Promise<PeerIdentity> {
    const now = await this.published(userId);
    if (!now) return { known: false, verified: false, changed: false };
    const recorded = await this.guard.verified(await sha256(userId));
    const same = now.key !== undefined && recorded === (await keyDigest(userId, now.key));
    return {
      known: true,
      verified: now.signed && same,
      changed: now.violation || (now.signed && !same),
    };
  }

  private async peer(userId: string): Promise<PeerIdentity> {
    await this.refresh([userId]);
    return this.trust(userId);
  }

  /**
   * Runs after every key query, the only place where the SDK's view of a contact changes. A key
   * other than the verified one ends that verification for good. A comparison that was running
   * while the key changed verifies nothing.
   */
  private async keysChanged(query: unknown): Promise<void> {
    const users = Object.keys((query as { device_keys?: object } | null)?.device_keys ?? {});
    for (const userId of users) {
      if (userId === this.own) continue;
      const key = (await this.published(userId))?.key;
      for (const flow of this.verifications.values()) {
        if (flow.peerUserId === userId) flow.sawKey(key);
      }
      const contact = await sha256(userId);
      const recorded = await this.guard.verified(contact);
      if (recorded === undefined) continue;
      if (key !== undefined && recorded === (await keyDigest(userId, key))) continue;
      await this.guard.advance({ verified: { contact, digest: null } });
    }
    await this.recordVerified();
  }

  /** Every event the SDK read goes through here, including one it ignored. */
  private sawVouched(event: unknown): void {
    const vouched = vouchedKeys(event);
    if (vouched) this.verifications.get(vouched.flowId)?.vouched.push(vouched.names);
  }

  /**
   * Runs when this person confirms a comparison. From here on only this comparison can make the
   * contact trusted: an earlier record may be of a key that the service brought back, and an
   * earlier comparison may have covered an installation that was replaced since.
   */
  async confirming(flow: VerificationFlow): Promise<void> {
    if (flow.confirmed) return;
    for (const other of this.verifications.values()) {
      if (other !== flow && other.peerUserId === flow.peerUserId) other.voided = true;
    }
    const contact = await sha256(flow.peerUserId);
    if (await this.guard.verified(contact)) {
      await this.guard.advance({ verified: { contact, digest: null } });
    }
    flow.confirmed = true;
  }

  /**
   * Records the key of every comparison both people confirmed. The SDK shows its own signature on
   * the contact's identity only once a key query returned it, so this also runs after each query.
   * That signature can be from an earlier comparison, so this one must have covered the key itself.
   */
  private async recordVerified(): Promise<void> {
    for (const flow of this.verifications.values()) {
      if (flow.recorded || flow.voided || !flow.confirmed || flow.state !== 'done') continue;
      const userId = flow.peerUserId;
      const now = await this.published(userId);
      if (!now?.signed || now.key === undefined || now.key !== flow.key) continue;
      if (!flow.covered(now.key)) continue;
      flow.recorded = true;
      await this.guard.advance({
        verified: { contact: await sha256(userId), digest: await keyDigest(userId, now.key) },
      });
    }
  }

  // -- Verification --------------------------------------------------------------------------

  private async requestVerification(userId: string): Promise<Verification> {
    await this.refresh([userId]);
    const devices = await this.machine.getUserDevices(this.uid(userId));
    const live = devices.devices().filter((device) => !device.isDeleted());
    if (live.length !== 1) {
      throw new CryptoRefused(
        'device_count',
        'Verification needs exactly one installation for the contact.',
      );
    }
    const device = live[0] as Sdk.Device;
    const [request, toDevice] = device.requestVerification([this.sdk.VerificationMethod.SasV1]);
    const flow = this.track(request, false, (await this.published(userId))?.key);
    await this.sendRequest(toDevice as Outgoing);
    return flow.view;
  }

  private async adoptIncoming(sender: string, flowId: string) {
    if (this.verifications.has(flowId)) return;
    const key = (await this.published(sender))?.key;
    const request = this.machine.getVerificationRequest(this.uid(sender), flowId);
    if (!request) return;
    const flow = this.track(request, true, key);
    for (const listener of this.verificationListeners) {
      queueMicrotask(() => listener(flow.view));
    }
  }

  private track(
    request: Sdk.VerificationRequest,
    incoming: boolean,
    key: string | undefined,
  ): VerificationFlow {
    const flow = new VerificationFlow(this, request, incoming, key);
    this.verifications.set(request.flowId, flow);
    return flow;
  }

  // -- Rollback guard --------------------------------------------------------------------------

  /**
   * Refuses an Olm ciphertext whose position this installation already used for other bytes,
   * then records it and advances the counter before the ciphertext can leave the adapter.
   */
  private async guardSent(positions: OlmPosition[], bytes: string): Promise<void> {
    if (positions.length === 0) return;
    const digest = await sha256(bytes);
    const fresh: { position: OlmPosition; digest: string }[] = [];
    for (const position of positions) {
      const decision = sentDecision(await this.guard.sent(position), position.index, digest);
      if (decision === 'reused') {
        this.rolledBack = true;
        throw rolledBack();
      }
      if (decision === 'new') fresh.push({ position, digest });
    }
    if (fresh.length) await this.guard.advance({ sent: fresh });
  }

  // -- Messages ------------------------------------------------------------------------------

  private async encrypt(
    roomId: string,
    peerUserId: string,
    text: string,
    messageId: string | undefined,
  ): Promise<unknown> {
    if (typeof text !== 'string') throw new TypeError('Text must be a string');
    if (typeof messageId !== 'string' || messageId.length === 0) {
      throw new TypeError('A message ID is required');
    }
    // Fetch the contact's keys now rather than trust the last sync, so a replacement that has not
    // been announced to this installation yet is still seen before anything is encrypted.
    await this.refresh([peerUserId]);
    const { known, verified, changed } = await this.trust(peerUserId);
    if (!known) {
      throw new CryptoRefused('not_verified', 'The contact has no published identity.');
    }
    if (changed) {
      throw new CryptoRefused('changed', 'The contact’s identity changed. Verify them again.');
    }
    if (!verified) throw new CryptoRefused('not_verified', 'Verify this contact first.');

    const devices = await this.machine.getUserDevices(this.uid(peerUserId));
    const live = devices.devices().filter((device) => !device.isDeleted());
    let encrypted: string;
    let recipientKey: string | undefined;
    try {
      // The text may only reach the contact's one installation, verified through their identity.
      if (live.some((device) => !device.isCrossSigningTrusted())) {
        throw new CryptoRefused('unsigned_device', 'The contact has an unverified installation.');
      }
      if (live.length !== 1) {
        throw new CryptoRefused('device_count', 'The contact needs exactly one installation.');
      }
      const device = live[0] as Sdk.Device;
      recipientKey = device.curve25519Key?.toBase64();
      // Claim a key and set up an Olm session only once the one installation is known to be
      // verified, so a device the identity never signed costs no claim.
      await this.sendRequest(
        (await this.machine.getMissingSessions([this.uid(peerUserId)])) as Outgoing | null,
      );
      const payload: MessagePayload = {
        msgtype: 'm.text',
        body: text,
        room_id: roomId,
        message_id: messageId,
      };
      try {
        encrypted = await device.encryptToDeviceEvent(
          messageEventType,
          payload,
          this.sdk.CollectStrategy.errorOnUnverifiedUserProblem(),
        );
      } catch (error) {
        const detail = String((error as Error)?.message ?? error);
        if (detail.includes('identity') && detail.includes('verif')) {
          throw new CryptoRefused('changed', 'The contact’s identity changed. Verify them again.');
        }
        throw error;
      }
    } finally {
      for (const device of live) device.free();
      devices.free();
    }
    if (!recipientKey) throw new Error('The contact’s installation has no identity key');
    const content = olmContent(JSON.parse(encrypted));
    const position = olmPosition(olmMessageFor(content, recipientKey));
    await this.guardSent([position], encrypted);
    return content;
  }

  /**
   * The claimed sender's installation that owns this identity key, as the SDK sees it now, and
   * whether the SDK knows any installation of the sender at all.
   */
  private async senderDevice(userId: string, senderKey: string) {
    const devices = await this.machine.getUserDevices(this.uid(userId));
    let known = false;
    let found: { deviceId: string; verified: boolean } | undefined;
    try {
      for (const device of devices.devices()) {
        if (!device.isDeleted()) known = true;
        if (!found && !device.isDeleted() && device.curve25519Key?.toBase64() === senderKey) {
          found = {
            deviceId: device.deviceId.toString(),
            verified: device.isCrossSigningTrusted(),
          };
        }
        device.free();
      }
    } finally {
      devices.free();
    }
    return { known, device: found };
  }

  private async decrypt(envelope: {
    roomId: string;
    senderUserId: string;
    messageId: string;
    acceptedAt: number;
    ciphertext: unknown;
  }): Promise<string> {
    const refuse = () => new CryptoRefused('undecryptable', 'This message could not be decrypted.');
    const sender = envelope.senderUserId;
    if (sender === this.own) throw refuse();
    let content;
    let position: OlmPosition;
    try {
      content = olmContent(envelope.ciphertext);
      const ownKey = this.machine.identityKeys.curve25519.toBase64();
      position = olmPosition(olmMessageFor(content, ownKey));
    } catch {
      throw refuse();
    }
    // The SDK deletes the message key as it decrypts. Hand it only a message from a verified
    // installation of the claimed sender, so an unknown sender never costs the key.
    let found = await this.senderDevice(sender, content.sender_key);
    if (!found.device) {
      await this.refresh([sender]);
      found = await this.senderDevice(sender, content.sender_key);
    }
    const device = found.device;
    if (!device) {
      // Another installation's key under this sender's name is refused. No keys at all may
      // still be on their way.
      if (found.known) throw refuse();
      throw new CryptoRefused('missing_key', 'The sender’s keys have not arrived yet.');
    }
    // Verifying the contact again can still make this message readable, and its key is unused.
    if (!(await this.trust(sender)).verified) {
      throw new CryptoRefused('not_verified', 'Verify this contact to read this message.');
    }
    if (!device.verified) throw refuse();
    const key = receivedKey(content.sender_key, position);
    const decision = receivedDecision(await this.guard.received(key), envelope.messageId);
    if (decision === 'replayed') {
      throw new CryptoRefused('replayed', 'This message was already received.');
    }
    if (decision === 'consumed') throw refuse();

    const { consumed, text } = await this.reading(async () => {
      let consumed = false;
      let text: string | null = null;
      const processed = await this.machine.receiveSyncChangesMsc4186(
        JSON.stringify([{ type: 'm.room.encrypted', sender, content }]),
        new this.sdk.DeviceLists([], []),
        new Map(),
        undefined,
        new this.sdk.DecryptionSettings(this.sdk.TrustRequirement.CrossSigned),
      );
      for (const item of processed) {
        try {
          if (item.type !== this.sdk.ProcessedToDeviceEventType.Decrypted) continue;
          const decrypted = item as Sdk.DecryptedToDeviceEvent;
          consumed = true;
          let raw: unknown;
          try {
            raw = JSON.parse(decrypted.rawEvent);
          } catch {
            continue;
          }
          this.sawVouched(raw);
          const info = decrypted.encryptionInfo;
          const trusted =
            info.isSenderVerified() &&
            info.sender.toString() === sender &&
            info.senderDevice?.toString() === device.deviceId &&
            info.senderCurve25519Key === content.sender_key;
          info.free();
          if (!trusted) continue;
          text = payloadText(raw, {
            sender,
            roomId: envelope.roomId,
            messageId: envelope.messageId,
          });
        } finally {
          item.free();
        }
      }
      return { consumed, text };
    });
    // The key is gone either way. Remember the position so a replay is refused by name.
    if (consumed) await this.guard.advance({ received: { key, messageId: envelope.messageId } });
    // The text can never be read again, so it must not depend on what the SDK wants to send next.
    void this.run(() => this.flush()).catch(() => undefined);
    if (text === null) throw refuse();
    return text;
  }

  // -- Verification events -------------------------------------------------------------------

  /** Called by a flow from an SDK change callback. Runs after the current operation. */
  advance(flow: VerificationFlow): void {
    void this.run(() => flow.advance()).catch(() => undefined);
  }
}

class VerificationFlow {
  readonly view: Verification;
  private sas: Sdk.Sas | undefined;
  private readonly listeners = new Set<() => void>();
  private sasAccepted = false;
  private sasStarting = false;
  private readonly session: MatrixSession;
  private readonly request: Sdk.VerificationRequest;
  readonly incoming: boolean;
  readonly peerUserId: string;
  /** The contact's identity key all along, or null once it changed during this comparison. */
  key: string | null | undefined;
  /** The guard holds the key this comparison verified. */
  recorded = false;
  /** This person confirmed the match. Nothing that arrives can set it. */
  confirmed = false;
  /** This comparison can no longer verify anyone. */
  voided = false;
  /** The key names in each closing event for this comparison, genuine or not. */
  readonly vouched: string[][] = [];

  constructor(
    session: MatrixSession,
    request: Sdk.VerificationRequest,
    incoming: boolean,
    key: string | undefined,
  ) {
    this.session = session;
    this.request = request;
    this.incoming = incoming;
    this.peerUserId = request.otherUserId.toString();
    this.key = key;
    request.registerChangesCallback(async () => this.changed());
    this.view = new VerificationView(this, request.flowId, this.peerUserId);
  }

  get emoji() {
    const list = this.presentable ? this.sas?.emoji() : undefined;
    if (!list) return undefined;
    const view = list.map((item) => ({ symbol: item.symbol, description: item.description }));
    for (const item of list) item.free();
    return view;
  }

  get decimals(): [number, number, number] | undefined {
    const numbers = this.presentable ? this.sas?.decimals() : undefined;
    return numbers && numbers.length === 3
      ? [numbers[0] as number, numbers[1] as number, numbers[2] as number]
      : undefined;
  }

  get cancelCode() {
    const info = this.sas?.cancelInfo() ?? this.request.cancelInfo;
    if (!info) return undefined;
    const code = info.cancelCode();
    info.free();
    return code;
  }

  accept(): Promise<void> {
    return this.session.run(async () => {
      if (!this.incoming) throw new Error('Only the person asked can accept');
      const methods = [this.session.sdk.VerificationMethod.SasV1];
      await this.session.sendRequest(
        this.request.acceptWithMethods(methods) as Outgoing | undefined,
      );
      await this.advance();
    });
  }

  confirmMatch(): Promise<void> {
    return this.session.run(async () => {
      const sas = this.sas;
      if (!sas || !this.presentable) throw new Error('Nothing to compare yet');
      await this.session.confirming(this);
      for (const outgoing of await sas.confirm()) {
        await this.session.sendRequest(outgoing as Outgoing);
      }
      await this.session.flush();
      this.changed();
    });
  }

  reportMismatch(): Promise<void> {
    return this.session.run(async () => {
      const outgoing = this.sas
        ? this.sas.cancelWithCode('m.mismatched_sas')
        : this.request.cancel();
      await this.session.sendRequest(outgoing as Outgoing | undefined);
      this.changed();
    });
  }

  cancel(): Promise<void> {
    return this.session.run(async () => {
      const outgoing = this.sas ? this.sas.cancel() : this.request.cancel();
      await this.session.sendRequest(outgoing as Outgoing | undefined);
      this.changed();
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  sawKey(key: string | undefined): void {
    if (this.key === undefined) this.key = key;
    else if (this.key !== key) this.key = null;
  }

  /** Whether the contact's own client vouched for this identity key in this comparison. */
  covered(key: string): boolean {
    return vouchesFor(this.vouched, this.sas?.otherDeviceId.toString(), key);
  }

  get presentable(): boolean {
    return Boolean(this.sas && !this.sas.isCancelled() && this.sas.canBePresented());
  }

  get state() {
    return verificationState({
      requestCancelled: this.request.isCancelled(),
      requestReady: this.request.isReady(),
      requestDone: this.request.isDone(),
      sas: this.sas && {
        cancelled: this.sas.isCancelled(),
        done: this.sas.isDone(),
        presentable: this.sas.canBePresented(),
        weConfirmed: this.sas.haveWeConfirmed(),
      },
    });
  }

  changed(): void {
    this.session.advance(this);
    for (const listener of this.listeners) queueMicrotask(listener);
  }

  /**
   * Moves the SAS flow forward without a person's input: the requester starts SAS once the
   * request is ready, and the other side accepts it. Comparing still needs both people.
   */
  async advance(): Promise<void> {
    if (this.request.isCancelled() || this.request.isDone()) return;
    if (!this.sas) {
      const current = this.request.getVerification();
      if (current instanceof this.session.sdk.Sas) this.attach(current);
    }
    if (!this.sas && this.request.isReady() && this.request.weStarted() && !this.sasStarting) {
      this.sasStarting = true;
      const started = await this.request.startSas();
      if (started) {
        const [sas, outgoing] = started;
        this.attach(sas);
        await this.session.sendRequest(outgoing as Outgoing);
      }
    }
    if (this.sas && !this.sas.weStarted() && !this.sasAccepted && !this.sas.isCancelled()) {
      this.sasAccepted = true;
      await this.session.sendRequest(this.sas.accept() as Outgoing | undefined);
    }
  }

  private attach(sas: Sdk.Sas) {
    this.sas = sas;
    sas.registerChangesCallback(async () => this.changed());
    for (const listener of this.listeners) queueMicrotask(listener);
  }
}

/** What the client sees. Methods are bound, so they can be passed around as callbacks. */
class VerificationView implements Verification {
  readonly #flow: VerificationFlow;
  readonly id: string;
  readonly peerUserId: string;
  readonly incoming: boolean;

  constructor(flow: VerificationFlow, id: string, peerUserId: string) {
    this.#flow = flow;
    this.id = id;
    this.peerUserId = peerUserId;
    this.incoming = flow.incoming;
  }

  get state() {
    return this.#flow.state;
  }
  get emoji() {
    return this.#flow.emoji;
  }
  get decimals() {
    return this.#flow.decimals;
  }
  get cancelCode() {
    return this.#flow.cancelCode;
  }

  readonly accept = () => this.#flow.accept();
  readonly confirmMatch = () => this.#flow.confirmMatch();
  readonly reportMismatch = () => this.#flow.reportMismatch();
  readonly cancel = () => this.#flow.cancel();
  readonly subscribe = (listener: () => void) => this.#flow.subscribe(listener);
}
