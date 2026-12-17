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
  canonicalJson,
  eventIdFor,
  materialKey,
  megolmContent,
  replayDecision,
  requestKind,
  verificationState,
} from './helpers';
import type { SdkModule } from './load';
import { deleteStore, openReplayRecord, pendingDeletes, type ReplayRecord } from './storage';

// The live client's crypto, driven only through the Matrix Rust SDK's public WASM API. The SDK
// makes every trust and decryption decision. This module moves its requests through `send`,
// serializes access to its store and refuses anything it cannot prove.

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
      const sdk = await load();
      active.add(storeName);
      try {
        touched.add(storeName);
        const handle = await sdk.StoreHandle.open(storeName, undefined);
        const machine = await sdk.OlmMachine.initFromStore(
          new sdk.UserId(options.userId),
          new sdk.DeviceId(options.deviceId),
          handle,
        );
        const replay = await openReplayRecord(storeName);
        const session = new MatrixSession(sdk, machine, replay, options);
        await session.start();
        return session.api();
      } catch (error) {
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
  readonly sdk: SdkModule;
  readonly machine: Sdk.OlmMachine;
  private readonly replay: ReplayRecord;
  private readonly options: OpenOptions;

  constructor(sdk: SdkModule, machine: Sdk.OlmMachine, replay: ReplayRecord, options: OpenOptions) {
    this.sdk = sdk;
    this.machine = machine;
    this.replay = replay;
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
      encrypt: (roomId, peerUserId, text) => this.run(() => this.encrypt(roomId, peerUserId, text)),
      decrypt: (envelope) => this.run(() => this.decrypt(envelope)),
      close: () => this.close(),
    };
  }

  /** Runs one operation with exclusive use of the SDK store. */
  run<T>(task: () => Promise<T>): Promise<T> {
    return this.lock(async () => {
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
    const response = await this.send(kind, body, route);
    if (request.id) {
      await this.machine.markRequestAsSent(
        request.id,
        request.type,
        JSON.stringify(response ?? {}),
      );
    }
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
      this.replay.close();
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
    const processed = await this.machine.receiveSyncChanges(
      JSON.stringify(sync.toDevice ?? []),
      new this.sdk.DeviceLists(
        (sync.deviceListsChanged ?? []).map((user) => this.uid(user)),
        [],
      ),
      new Map(Object.entries(sync.oneTimeKeyCounts ?? {})),
      new Set(sync.unusedFallbackKeyTypes ?? []),
    );
    for (const event of processed) {
      let parsed: { type?: unknown; sender?: unknown; content?: { transaction_id?: unknown } };
      try {
        parsed = JSON.parse(event.rawEvent);
      } catch {
        continue;
      } finally {
        event.free();
      }
      if (
        parsed.type === 'm.key.verification.request' &&
        typeof parsed.sender === 'string' &&
        parsed.sender !== this.own &&
        typeof parsed.content?.transaction_id === 'string'
      ) {
        this.adoptIncoming(parsed.sender, parsed.content.transaction_id);
      }
    }
    await this.flush();
  }

  // -- Identity ------------------------------------------------------------------------------

  private async identity(userId: string): Promise<Sdk.OtherUserIdentity | undefined> {
    if (userId === this.own) throw new Error('A contact must be another person');
    const identity = await this.machine.getIdentity(this.uid(userId));
    return identity as Sdk.OtherUserIdentity | undefined;
  }

  private async peer(userId: string): Promise<PeerIdentity> {
    await this.refresh([userId]);
    const identity = await this.identity(userId);
    if (!identity) return { known: false, verified: false, changed: false };
    const view = {
      known: true,
      verified: identity.isVerified(),
      changed: identity.hasVerificationViolation(),
    };
    identity.free();
    return view;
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
    const flow = this.track(request, false);
    await this.sendRequest(toDevice as Outgoing);
    return flow.view;
  }

  private adoptIncoming(sender: string, flowId: string) {
    if (this.verifications.has(flowId)) return;
    const request = this.machine.getVerificationRequest(this.uid(sender), flowId);
    if (!request) return;
    const flow = this.track(request, true);
    for (const listener of this.verificationListeners) {
      queueMicrotask(() => listener(flow.view));
    }
  }

  private track(request: Sdk.VerificationRequest, incoming: boolean): VerificationFlow {
    const flow = new VerificationFlow(this, request, incoming);
    this.verifications.set(request.flowId, flow);
    return flow;
  }

  // -- Messages ------------------------------------------------------------------------------

  private async encrypt(roomId: string, peerUserId: string, text: string): Promise<unknown> {
    if (typeof text !== 'string') throw new TypeError('Text must be a string');
    // Fetch the contact's keys now rather than trust the last sync, so a replacement that has not
    // been announced to this installation yet is still seen before anything is encrypted.
    await this.refresh([peerUserId]);
    const identity = await this.identity(peerUserId);
    if (!identity) {
      throw new CryptoRefused('not_verified', 'The contact has no published identity.');
    }
    const changed = identity.hasVerificationViolation();
    const verified = identity.isVerified();
    identity.free();
    if (changed) {
      throw new CryptoRefused('changed', 'The contact’s identity changed. Verify them again.');
    }
    if (!verified) throw new CryptoRefused('not_verified', 'Verify this contact first.');

    const room = () => new this.sdk.RoomId(roomId);
    await this.sendRequest(
      (await this.machine.getMissingSessions([this.uid(peerUserId)])) as Outgoing | null,
    );
    const settings = new this.sdk.EncryptionSettings();
    // Fails loudly if a verified person has an unsigned device or a replaced identity.
    settings.sharingStrategy = this.sdk.CollectStrategy.errorOnUnverifiedUserProblem();
    let shares: Sdk.ToDeviceRequest[];
    try {
      shares = await this.machine.shareRoomKey(room(), [this.uid(peerUserId)], settings);
    } catch (error) {
      const detail = String((error as Error)?.message ?? error);
      if (detail.includes('verified users have unsigned devices')) {
        throw new CryptoRefused('unsigned_device', 'The contact has an unverified installation.');
      }
      if (detail.includes('identity') && detail.includes('verif')) {
        throw new CryptoRefused('changed', 'The contact’s identity changed. Verify them again.');
      }
      throw error;
    }
    // Defense in depth: the room key may only reach the contact's verified devices.
    for (const share of shares) {
      if (share.event_type !== 'm.room.encrypted') continue;
      const messages = (JSON.parse(share.body) as { messages: Record<string, object> }).messages;
      for (const [user, devices] of Object.entries(messages)) {
        for (const deviceId of Object.keys(devices)) {
          const device =
            user === peerUserId
              ? await this.machine.getDevice(this.uid(user), new this.sdk.DeviceId(deviceId))
              : undefined;
          const trusted = device?.isVerified() ?? false;
          device?.free();
          if (!trusted) {
            await this.machine.invalidateGroupSession(room());
            throw new CryptoRefused(
              'unsigned_device',
              'The room key would reach an unverified installation.',
            );
          }
        }
      }
    }
    for (const share of shares) await this.sendRequest(share as Outgoing);
    const content = await this.machine.encryptRoomEvent(
      room(),
      'm.room.message',
      JSON.stringify({ msgtype: 'm.text', body: text }),
    );
    return JSON.parse(content) as unknown;
  }

  private async decrypt(envelope: {
    roomId: string;
    senderUserId: string;
    messageId: string;
    acceptedAt: number;
    ciphertext: unknown;
  }): Promise<string> {
    const refuse = () => new CryptoRefused('undecryptable', 'This message could not be decrypted.');
    let content;
    let key: string;
    let eventId: string;
    try {
      content = megolmContent(envelope.ciphertext);
      key = materialKey(envelope.senderUserId, content);
      eventId = eventIdFor(envelope.messageId);
    } catch {
      throw refuse();
    }
    const digest = await sha256(canonicalJson(content));
    const decision = replayDecision(await this.replay.get(key), {
      messageId: envelope.messageId,
      digest,
    });
    if (decision === 'replayed') {
      throw new CryptoRefused('replayed', 'This message was already received.');
    }
    const event = {
      type: 'm.room.encrypted',
      sender: envelope.senderUserId,
      event_id: eventId,
      origin_server_ts: Math.round(envelope.acceptedAt * 1000),
      room_id: envelope.roomId,
      content,
    };
    let decrypted: Sdk.DecryptedRoomEvent;
    try {
      decrypted = await this.machine.decryptRoomEvent(
        JSON.stringify(event),
        new this.sdk.RoomId(envelope.roomId),
        new this.sdk.DecryptionSettings(this.sdk.TrustRequirement.CrossSigned),
      );
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === this.sdk.DecryptionErrorCode.MissingRoomKey) {
        throw new CryptoRefused('missing_key', 'The key for this message has not arrived yet.');
      }
      throw refuse();
    }
    let text: unknown;
    let senderDevice: string | undefined;
    try {
      const sender = decrypted.sender.toString();
      senderDevice = decrypted.senderDevice?.toString();
      const clear = JSON.parse(decrypted.event) as {
        type?: unknown;
        room_id?: unknown;
        content?: { msgtype?: unknown; body?: unknown };
      };
      if (
        sender !== envelope.senderUserId ||
        clear.type !== 'm.room.message' ||
        clear.content?.msgtype !== 'm.text'
      ) {
        throw refuse();
      }
      text = clear.content.body;
    } finally {
      decrypted.free();
    }
    if (typeof text !== 'string' || !senderDevice) throw refuse();
    // Only show text from an installation this one verified.
    const device = await this.machine.getDevice(
      this.uid(envelope.senderUserId),
      new this.sdk.DeviceId(senderDevice),
    );
    const trusted = device?.isVerified() ?? false;
    device?.free();
    if (!trusted) throw refuse();
    if (decision === 'new') {
      await this.replay.put({ key, messageId: envelope.messageId, digest });
    }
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

  constructor(session: MatrixSession, request: Sdk.VerificationRequest, incoming: boolean) {
    this.session = session;
    this.request = request;
    this.incoming = incoming;
    request.registerChangesCallback(async () => this.changed());
    this.view = new VerificationView(this, request.flowId, request.otherUserId.toString());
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
