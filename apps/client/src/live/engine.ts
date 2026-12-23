import type {
  Contact,
  Enrollment,
  Envelope,
  InstallationSummary,
  Me,
  MessageUpdate,
  ReportReason,
  SyncResponse,
} from '@cryptochat/contracts/live';
import { limits, stateEarlierRuns } from '@cryptochat/contracts/live';
import { ApiFailure, type Api } from './api.ts';
import { wording } from './deployment.ts';
import {
  CryptoUnavailable,
  type CryptoPort,
  type CryptoSession,
  type PeerIdentity,
  type Verification,
} from './crypto-port.ts';
import type { Kv, PendingWipe, Vault } from './kv.ts';
import {
  admit,
  afterTransientFailure,
  applyAccepted,
  applyReadResult,
  applyUpdate,
  canRecordRead,
  chatReady,
  clockNow,
  failedFor,
  failureForCode,
  idStillAcceptable,
  markerFor,
  mergeContacts,
  received,
  recordRead,
  retryClockMs,
  retryDelayMs,
  retryWindowOpen,
  sweep,
  syncBackoffMs,
  syncQuery,
  type LocalMessage,
  type Marker,
  type SendFailure,
} from './model.ts';
import { pinAllowsMessages, pinContacts, pinVerified, type Pins } from './pins.ts';
import { conversationsToClear } from './privacy.ts';
import { uuidv4, uuidv7 } from './uuid.ts';

export type Account = {
  session: string;
  accountId: string;
  username: string;
  installation: InstallationSummary;
  cryptoUserId: string;
  cryptoDeviceId: string;
  storeName: string;
};

export type CryptoStatus = 'closed' | 'opening' | 'ready' | 'unavailable';

export type EngineState = {
  phase: 'loading' | 'signed-out' | 'locked' | 'ready';
  /** The page is about to reload without its keys. Show nothing. */
  locking: boolean;
  /** Stored records are open and the service has not said yet that they may stay. Show nothing. */
  waiting: boolean;
  /** Why the person is back at sign-in. Never contains message text. */
  notice: string | null;
  account: Account | null;
  contacts: Contact[];
  messages: Record<string, LocalMessage>;
  markers: Record<string, Marker>;
  drafts: Record<string, string>;
  favorites: Record<string, boolean>;
  /** Sends held until a fresh verification. */
  held: Record<string, boolean>;
  peers: Record<string, PeerIdentity>;
  /** The latest verification per peer crypto user ID. */
  verifications: Record<string, Verification>;
  /** A short explanation for the verification dialog, keyed by conversation. */
  verifyNotes: Record<string, string>;
  /** Conversations paused because the service changed or reused their identifiers. */
  pinConflicts: Record<string, boolean>;
  offline: boolean;
  readIndicators: boolean;
  crypto: CryptoStatus;
  /** Highest service or device time observed, in seconds. Deadlines never move back with it. */
  clock: number;
  /** The device clock is behind `clock` and no answer arrived since. Text stays hidden. */
  clockBehind: boolean;
  /** A problem with the outbox the person should know about. Never contains message text. */
  alert: string | null;
  version: number;
};

export type EngineDeps = {
  /**
   * Builds an API client bound to a session token getter and the rollback check value, which it
   * must send as `stateHeader` on every authenticated call.
   */
  api: (session: () => string | null, state: () => string | null) => Api;
  /** Readable only while `vault` is open. */
  kv: Kv;
  vault: Vault;
  port: CryptoPort;
  wipe: { get(): PendingWipe | null; set(value: PendingWipe): void; clear(): void };
  /** Reloads the page. The crypto store can only be removed before the SDK opens it. */
  reload: () => void;
  nowMs?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Long-poll length in seconds. Tests shorten it. */
  syncWait?: number;
};

export const notices = {
  retired:
    'This browser was signed out because CryptoChat was set up somewhere else, or the session ended. Messages stored here were removed.',
  unprotected:
    'An earlier version of CryptoChat stored messages in this browser without encryption. They were removed and this browser was signed out. Sign in again and choose a passphrase. Your contacts will need to verify you again.',
  forgotten:
    'The messages and keys in this browser were removed. Sign in again and choose a new passphrase. Your contacts will need to verify you again.',
  signedOut: 'You signed out. Messages stored in this browser were removed.',
  deleted: 'Your account was deleted. Messages stored in this browser were removed.',
  rolledBack:
    'This browser’s storage is older than what CryptoChat last saw from it, as if it was restored from a copy. To keep old keys from being used again, this browser was signed out and its messages removed. Sign in for a fresh start. Your contacts will need to verify you again.',
};

export const outboxAlerts = {
  storage:
    'This browser could not save the message, so it was not sent. Your text is still in the composer. Free some space or leave private browsing, then try again.',
};

const tickMs = 1000;
/** Without an answer for this long, or offline, a browser shows what it has stored. */
export const answerWaitMs = 6000;
/** Lock and wipe wait this long for running work, then the page goes regardless. */
export const closeWaitMs = 5000;
const skewMs = limits.skewSeconds * 1000;
/** Deletions that follow each other share one rewrite of the local database. */
export const scrubDelayMs = 2000;
export const scrubEveryMs = 60_000;

export class LiveEngine {
  private state: EngineState = {
    phase: 'loading',
    locking: false,
    waiting: false,
    notice: null,
    account: null,
    contacts: [],
    messages: {},
    markers: {},
    drafts: {},
    favorites: {},
    held: {},
    peers: {},
    verifications: {},
    verifyNotes: {},
    pinConflicts: {},
    offline: false,
    readIndicators: true,
    crypto: 'closed',
    clock: 0,
    clockBehind: false,
    alert: null,
    version: 0,
  };
  private listeners = new Set<() => void>();
  private cursor: string | null = null;
  /**
   * Service time minus device time at the last answer, or 0 when they agree within the tolerated
   * skew. Null until a service answered, and again once the device clock is set back.
   */
  private offsetMs: number | null = null;
  private deviceMs = 0;
  /** Encrypted chat could not start because the service did not answer. */
  private cryptoWaits = false;
  private session: CryptoSession | null = null;
  private running = false;
  /** The sync response being applied, or the last one. */
  private applying: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private ticker: unknown = null;
  private scrubTimer: unknown = null;
  private scrubbedMs = 0;
  private wake: (() => void) | null = null;
  private inflight = new Set<string>();
  /** Next attempt for pending reads and receipts, in milliseconds. In memory only. */
  private backoff = new Map<string, { at: number; failures: number }>();
  private viewing: string | null = null;
  /** Messages each mounted thread reports as on screen. Only these can count as read. */
  private presented = new Map<string, Set<string>>();
  /** Identifiers pinned per conversation. Loaded with the first contact list. */
  private pins: Pins | undefined;
  private pinsLoaded = false;
  private visible = true;
  private unsubscribers: (() => void)[] = [];
  /** A random ID for this page load, so the service can tell a late request from a restored copy. */
  private readonly runId = uuidv4();
  /** Earlier page loads of this profile, named to the service until it accepts a call. */
  private earlierRuns: string[] = [];
  /** The app store's state counter, as committed. */
  private appGeneration = 0;
  /** The crypto store's counter, once the adapter has read it. */
  private cryptoGeneration: number | null = null;
  readonly api: Api;
  private readonly nowMs: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private readonly deps: EngineDeps;

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.api = deps.api(
      () => this.state.account?.session ?? null,
      () => this.stateReport(),
    );
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as number));
  }

  // -------------------------------------------------------------------------------------------
  // Store for React
  // -------------------------------------------------------------------------------------------

  getState = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<EngineState>) {
    this.state = { ...this.state, ...patch, version: this.state.version + 1 };
    for (const listener of this.listeners) listener();
  }

  now() {
    return clockNow(this.nowMs() + Math.max(0, this.offsetMs ?? 0), this.state.clock);
  }

  /**
   * Learns how far the device clock is off. A service time well behind an earlier one says
   * nothing. A second or two behind is only answers that overtook each other.
   */
  private heard(serverTime: number) {
    const behind = serverTime < this.state.clock - limits.skewSeconds;
    const offset = behind ? 0 : serverTime * 1000 - this.nowMs();
    this.offsetMs = Math.abs(offset) <= skewMs ? 0 : offset;
    this.deviceMs = this.nowMs();
  }

  /**
   * A device clock behind a service time already seen was set back, so nobody knows which
   * deadlines passed meanwhile. Text stays hidden until the service answers.
   */
  private checkClock() {
    const device = this.nowMs();
    if (device < this.deviceMs - skewMs) this.offsetMs = null;
    this.deviceMs = device;
    const clockBehind = this.offsetMs === null && device < this.state.clock * 1000 - skewMs;
    if (clockBehind !== this.state.clockBehind) this.set({ clockBehind });
  }

  /** Waits for work that a stalled connection can hold up, but only for `closeWaitMs`. */
  private within(work: Promise<unknown>) {
    return new Promise<void>((resolve) => {
      const timer = this.setTimer(resolve, closeWaitMs);
      void work
        .catch(() => {})
        .then(() => {
          this.clearTimer(timer);
          resolve();
        });
    });
  }

  /** The rollback check value for the service, once both counters are known. */
  private stateReport(): string | null {
    const crypto = this.session?.generation() ?? this.cryptoGeneration;
    if (crypto === null) return null;
    const earlier = this.earlierRuns.length ? ':' + this.earlierRuns.join(',') : '';
    return `${this.runId}:${crypto}:${this.appGeneration}${earlier}`;
  }

  /**
   * Advances the app store's counter after a change a restored older copy must not undo: a
   * message stored, removed or cleared. Calls after this report the new value.
   */
  private async advanceApp() {
    try {
      // Another tab of this profile may have advanced it since this one loaded.
      const next = Math.max(this.appGeneration, await this.storedGeneration()) + 1;
      await this.deps.kv.set('generation', next);
      this.appGeneration = Math.max(this.appGeneration, next);
    } catch {
      // Not durable: keep reporting the committed value.
    }
  }

  /**
   * Leaves this page load's ID in the profile for the next one, and reads the earlier ones. Runs
   * before the first report, so a report that outlives its tab is never from an unnamed run.
   */
  private async recordRun() {
    try {
      const runs = (await this.deps.kv.get<string[]>('runs')) ?? [];
      const earlier = runs.filter((run) => run !== this.runId).slice(-stateEarlierRuns);
      this.earlierRuns = earlier;
      await this.deps.kv.set('runs', [...earlier, this.runId].slice(-stateEarlierRuns));
    } catch {
      // Without the record a late first report fails closed.
    }
  }

  private async storedGeneration(): Promise<number> {
    return (await this.deps.kv.get<number>('generation')) ?? 0;
  }

  // -------------------------------------------------------------------------------------------
  // Start, sign-in and retirement
  // -------------------------------------------------------------------------------------------

  /** Finishes a wipe, asks for the passphrase or loads what is stored. */
  async start() {
    const pending = this.deps.wipe.get();
    if (pending) {
      // This page load has not opened the SDK, so its store can be removed now.
      if (pending.storeName) await this.deps.port.destroy(pending.storeName).catch(() => {});
      await this.deps.kv.clear().catch(() => {});
      this.deps.wipe.clear();
      this.set({ phase: 'signed-out', notice: pending.notice });
      return;
    }
    const { vault } = this.deps;
    const old = vault.unprotected();
    if (old) {
      // The SDK cannot encrypt a store it created in clear, so this installation ends here.
      this.state = { ...this.state, account: { ...old } as Account };
      await this.api.logout().catch(() => {});
      await this.wipe(notices.unprotected);
      return;
    }
    if (vault.state() === 'locked') {
      this.set({ phase: 'locked' });
      return;
    }
    if (vault.state() === 'empty') {
      this.set({ phase: 'signed-out' });
      return;
    }
    await this.load();
  }

  /** Opens the records with the passphrase. False when it is wrong. */
  async unlock(passphrase: string): Promise<boolean> {
    if (!(await this.deps.vault.unlock(passphrase))) return false;
    await this.load();
    return true;
  }

  /**
   * Hides everything at once, then forgets the keys. Only a fresh page is certain to hold none of
   * them, so it reloads. A sync being applied finishes first: a message is decrypted only once, so
   * it has to be stored before the page goes. A stalled connection cannot hold the page open.
   */
  async lock() {
    if (this.state.phase !== 'ready' || this.state.locking) return;
    this.set({ locking: true });
    const session = this.session;
    const settle = async () => {
      await this.applying?.catch(() => {});
      this.stop();
      // Waits for a running encryption. The read then waits for every write made so far.
      await session?.close().catch(() => {});
      await this.deps.kv.get('account');
    };
    await this.within(settle());
    this.stop();
    this.deps.reload();
  }

  /** Without the passphrase nothing here can be read again, so start over. */
  async forgetPassphrase() {
    await this.wipe(notices.forgotten);
  }

  /** Reads the open records, applying deadlines before anything can be rendered. */
  private async load() {
    const { kv } = this.deps;
    const account = await kv.get<Account>('account');
    if (!account) {
      this.set({ phase: 'signed-out' });
      return;
    }
    const [messages, markers, drafts, favorites, contacts, cursor, clock, prefs, generation] =
      await Promise.all([
        kv.entries<LocalMessage>('msg:'),
        kv.entries<Marker>('marker:'),
        kv.entries<string>('draft:'),
        kv.entries<boolean>('fav:'),
        kv.get<Contact[]>('contacts'),
        kv.get<string>('cursor'),
        kv.get<number>('clock'),
        kv.get<{ readIndicators: boolean }>('prefs'),
        kv.get<number>('generation'),
      ]);
    this.cursor = cursor ?? null;
    this.appGeneration = generation ?? 0;
    // Apply deadlines to the loaded records before the first render.
    this.state = {
      ...this.state,
      account,
      messages: Object.fromEntries(messages),
      markers: Object.fromEntries(markers),
      drafts: Object.fromEntries(drafts),
      favorites: Object.fromEntries(favorites),
      contacts: contacts ?? [],
      clock: clock ?? 0,
      readIndicators: prefs?.readIndicators ?? true,
    };
    this.checkClock();
    await this.expire();
    // This browser may have been replaced while it was closed. Its messages show only once the
    // service had the chance to say so.
    this.set({ phase: 'ready', waiting: true });
    this.setTimer(() => this.set({ waiting: false }), answerWaitMs);
    void this.run();
  }

  /** Persists a new enrollment and starts the client. */
  async signedIn(enrollment: Enrollment, passphrase: string) {
    const account: Account = {
      session: enrollment.session,
      accountId: enrollment.accountId,
      username: enrollment.username,
      installation: enrollment.installation,
      cryptoUserId: enrollment.cryptoUserId,
      cryptoDeviceId: enrollment.cryptoDeviceId,
      storeName: 'cryptochat-' + enrollment.installation.installationId,
    };
    await this.deps.vault.create(passphrase, account.storeName);
    this.pins = undefined;
    this.pinsLoaded = false;
    await this.deps.kv.set('account', account);
    this.cursor = null;
    this.appGeneration = 0;
    this.cryptoGeneration = null;
    this.earlierRuns = [];
    this.set({ account, notice: null, phase: 'ready' });
    void this.run();
  }

  /** Removes local data now, then reloads so the crypto store can be removed before use. */
  async wipe(notice: string) {
    const storeName = this.state.account?.storeName ?? this.deps.vault.storeName();
    const session = this.session;
    this.session = null;
    this.stop();
    this.deps.wipe.set({ storeName, notice });
    // Nothing stays on screen or in memory while the rest waits.
    this.set({
      phase: 'signed-out',
      notice,
      account: null,
      messages: {},
      markers: {},
      drafts: {},
      contacts: [],
      verifications: {},
      pinConflicts: {},
    });
    this.pins = undefined;
    this.pinsLoaded = false;
    if (session) await this.within(session.close());
    // The adapter records the store and deletes it on the next load (`reload_required`).
    if (storeName) await this.deps.port.destroy(storeName).catch(() => {});
    await this.deps.kv.clear().catch(() => {});
    this.deps.reload();
  }

  stop() {
    this.running = false;
    this.abort?.abort();
    this.abort = null;
    if (this.ticker !== null) this.clearTimer(this.ticker);
    this.ticker = null;
    if (this.scrubTimer !== null) this.clearTimer(this.scrubTimer);
    this.scrubTimer = null;
    this.wake?.();
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    const session = this.session;
    this.session = null;
    if (session) void session.close().catch(() => {});
  }

  private async failed(error: unknown) {
    if (error instanceof ApiFailure && error.retired && this.running) {
      await this.wipe(error.code === 'state_rolled_back' ? notices.rolledBack : notices.retired);
      return true;
    }
    if ((error as { code?: unknown } | null)?.code === 'rolled_back' && this.running) {
      await this.rolledBack();
      return true;
    }
    return false;
  }

  /**
   * The adapter found the SDK's store older than its own records and refused before anything
   * left the browser. Retire the installation on the service, then remove everything here.
   */
  private async rolledBack() {
    const session = this.session;
    this.session = null;
    if (session) await this.within(session.close());
    await this.within(this.api.logout());
    await this.wipe(notices.rolledBack);
  }

  private async run() {
    if (this.running || !this.state.account) return;
    this.running = true;
    this.schedule();
    await this.openCrypto();
    if (!this.running) return;
    this.set({ waiting: false });
    void this.syncLoop();
  }

  private async openCrypto() {
    const account = this.state.account;
    if (!account) return;
    this.cryptoWaits = false;
    this.set({ crypto: 'opening' });
    try {
      const session = await this.deps.port.open({
        userId: account.cryptoUserId,
        deviceId: account.cryptoDeviceId,
        storeName: account.storeName,
        storeKey: this.deps.vault.storeKey(),
        send: (kind, body, route) => this.api.crypto(kind, body, route),
        // Nothing reads or sends crypto state until the service accepts both counters.
        checkState: async (generation) => {
          await this.recordRun();
          // A tab that waited for another to close reads what that tab committed, not what it
          // loaded at start, so its first report is never lower than the last one.
          this.appGeneration = Math.max(this.appGeneration, await this.storedGeneration());
          // From here on every call reports.
          this.cryptoGeneration = generation;
          await this.api.me();
          this.earlierRuns = [];
        },
      });
      if (!this.running) {
        await session.close().catch(() => {});
        return;
      }
      this.session = session;
      this.unsubscribers.push(session.onVerification((v) => this.track(v)));
      this.set({ crypto: 'ready' });
    } catch (error) {
      if (await this.failed(error)) return;
      if (error instanceof ApiFailure && error.transient) {
        // The browser is fine. Try again once the service answers a sync.
        this.cryptoWaits = true;
        return;
      }
      // CryptoUnavailable or an SDK failure: chat stays off. Never fall back to readable text.
      if (!(error instanceof CryptoUnavailable)) console.warn('Encrypted chat could not start.');
      this.set({ crypto: 'unavailable' });
    }
  }

  // -------------------------------------------------------------------------------------------
  // Sync
  // -------------------------------------------------------------------------------------------

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const handle = this.setTimer(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        this.clearTimer(handle);
        this.wake = null;
        resolve();
      };
    });
  }

  /** Ends a backoff wait early, for example when the browser comes back online. */
  reconnect() {
    this.wake?.();
  }

  private async syncLoop() {
    let failures = 0;
    while (this.running) {
      const query = syncQuery(this.cursor);
      const wait = query.since === null ? 0 : (this.deps.syncWait ?? query.wait);
      this.abort = new AbortController();
      try {
        const response = await this.api.sync(query.since, wait, this.abort.signal);
        if (!this.running) return;
        failures = 0;
        if (this.state.offline) this.set({ offline: false });
        if (this.cryptoWaits) await this.openCrypto();
        if (!this.running) return;
        this.applying = this.applySync(response, query.since === null);
        await this.applying;
        if (this.state.crypto !== 'ready') await this.sleep(20_000);
      } catch (error) {
        if (!this.running) return;
        if (await this.failed(error)) return;
        if (error instanceof ApiFailure && !error.transient && error.status === 400) {
          // An unusable cursor: start again from the full state.
          this.cursor = null;
          await this.deps.kv.delete('cursor');
        }
        failures += 1;
        if (!this.state.offline) this.set({ offline: true });
        await this.sleep(syncBackoffMs(failures));
      }
    }
  }

  /** Applies one sync response. Exposed for tests. */
  async applySync(response: SyncResponse, full: boolean) {
    const { kv } = this.deps;
    this.heard(response.serverTime);
    const clock = Math.max(this.state.clock, response.serverTime);
    if (clock !== this.state.clock) {
      this.state = { ...this.state, clock };
      await kv.set('clock', clock);
    }
    this.checkClock();
    // Keys and to-device events first, so envelopes in the same response can be decrypted.
    if (this.session) {
      try {
        await this.session.receiveSync(response.crypto);
      } catch (error) {
        // Without an answer the SDK never got these events, and the service drops them once the
        // cursor passes. Keep the cursor and take the same response again.
        if (error instanceof ApiFailure && error.transient) throw error;
        // A store that proved older than its records must not look ready until the next message.
        if (await this.failed(error)) return;
        // The SDK reports its own failures. Envelopes it cannot decrypt show a placeholder.
      }
    }
    if (response.me) await this.applyMe(response.me);
    if (this.state.phase !== 'ready') return;
    // The local service returns the full contact list on every sync, so removals show too.
    void full;
    await this.setContacts(mergeContacts(this.state.contacts, response.contacts, true));
    if (this.session) {
      await this.retryAwaitingKeys();
      for (const envelope of response.messages) await this.receive(envelope);
      for (const update of response.updates) await this.applyMessageUpdate(update);
      this.cursor = response.next;
      await kv.set('cursor', response.next);
    } else {
      // Without a crypto session envelopes stay undelivered on the service.
      for (const update of response.updates) await this.applyMessageUpdate(update);
    }
    await this.expire();
    this.markReads();
    this.set({});
  }

  private async applyMe(me: Me) {
    const account = this.state.account;
    if (account && me.installation.installationId !== account.installation.installationId) {
      await this.wipe(notices.retired);
      return;
    }
    if (me.readIndicators !== this.state.readIndicators) {
      this.set({ readIndicators: me.readIndicators });
      await this.deps.kv.set('prefs', { readIndicators: me.readIndicators });
    }
  }

  /** Holds conversations whose identifiers the service changed or reused. See `pins.ts`. */
  private async pinIdentities(contacts: Contact[]): Promise<Contact[]> {
    if (!this.pinsLoaded) {
      this.pins = await this.deps.kv.get<Pins>('pins');
      this.pinsLoaded = true;
    }
    const pinned = pinContacts(this.pins, contacts);
    this.pins = pinned.pins;
    if (pinned.changed) {
      await this.deps.kv.set('pins', pinned.pins);
      await this.advanceApp();
    }
    const pinConflicts = Object.fromEntries([...pinned.conflicts].map((id) => [id, true]));
    this.set({ pinConflicts, held: { ...this.state.held, ...pinConflicts } });
    return pinned.contacts;
  }

  private async setContacts(listed: Contact[]) {
    const contacts = await this.pinIdentities(listed);
    const { messages, drafts } = this.state;
    const clear = conversationsToClear(this.state.contacts, contacts, messages, drafts);
    if (clear.size) await this.clearConversations(clear);
    this.set({ contacts });
    await this.deps.kv.set('contacts', contacts);
    await this.stopUnsendable();
    void this.refreshPeers();
  }

  /**
   * A block, a lost verification or a changed identity stops queued work at once, even while it
   * waits for its next attempt, so lifting the block later never sends it without a person.
   */
  private async stopUnsendable() {
    for (const message of Object.values(this.state.messages)) {
      if (message.from !== 'me' || message.status !== 'queued' || this.inflight.has(message.id))
        continue;
      const contact = this.contactFor(message.conversationId);
      if (!contact || chatReady(contact, this.state.held)) continue;
      const unverified = contact.state !== 'blocked';
      await this.fail(message, unverified ? 'unverified' : 'blocked', message.stale || unverified);
    }
  }

  async refreshContacts() {
    try {
      await this.setContacts(await this.api.contacts());
    } catch (error) {
      await this.failed(error);
    }
  }

  /** Asks the SDK how it sees every accepted contact, holding sends for a changed identity. */
  async refreshPeers() {
    const session = this.session;
    if (!session) return;
    for (const contact of this.state.contacts) {
      if (contact.state !== 'accepted') continue;
      try {
        const peer = await session.peer(contact.cryptoUserId);
        const held = { ...this.state.held };
        if (peer.changed) held[contact.conversationId] = true;
        this.set({ peers: { ...this.state.peers, [contact.cryptoUserId]: peer }, held });
        if (peer.changed) await this.stopUnsendable();
      } catch {
        // Keys are refreshed again on the next contact change.
      }
    }
  }

  /**
   * Removes every local copy, queued send, pending read and draft of these conversations. Each
   * removed message keeps a marker without a pending read, so a repeated envelope is refused and
   * nothing is reported about it.
   */
  private async clearConversations(ids: Set<string>) {
    const now = this.now();
    const messages = { ...this.state.messages };
    const markers = { ...this.state.markers };
    const drafts = { ...this.state.drafts };
    const removed: string[] = [];
    for (const message of Object.values(this.state.messages)) {
      if (!ids.has(message.conversationId)) continue;
      delete messages[message.id];
      removed.push(message.id);
      const marker = markerFor(message, now);
      if (marker) markers[message.id] = { until: marker.until };
      else delete markers[message.id];
    }
    for (const id of ids) delete drafts[id];
    this.state = { ...this.state, messages, markers, drafts };
    for (const id of removed) {
      this.backoff.delete('read:' + id);
      this.backoff.delete('delivered:' + id);
      await this.deps.kv.delete('msg:' + id);
      if (markers[id]) await this.deps.kv.set('marker:' + id, markers[id]);
    }
    for (const id of ids) await this.deps.kv.delete('draft:' + id);
    await this.advanceApp();
    this.scrubSoon();
  }

  private contactFor(conversationId: string) {
    return this.state.contacts.find((c) => c.conversationId === conversationId);
  }

  private async putMessage(message: LocalMessage) {
    this.state = {
      ...this.state,
      messages: { ...this.state.messages, [message.id]: message },
    };
    await this.deps.kv.set('msg:' + message.id, message);
  }

  private async dropMessage(id: string, marker: Marker | null) {
    const messages = { ...this.state.messages };
    delete messages[id];
    const markers = { ...this.state.markers };
    if (marker) markers[id] = marker;
    this.state = { ...this.state, messages, markers };
    await this.deps.kv.delete('msg:' + id);
    if (marker) await this.deps.kv.set('marker:' + id, marker);
    await this.advanceApp();
    this.scrubSoon();
  }

  private async receive(envelope: Envelope) {
    const session = this.session;
    const contact = this.contactFor(envelope.conversationId);
    if (!session || !contact) return;
    const existing = this.state.messages[envelope.messageId];
    const decision = admit(existing, this.state.markers[envelope.messageId], envelope, this.now());
    if (decision === 'refuse') return;
    if (decision === 'repeat') {
      if (!existing?.receipted) void this.receipt(envelope.messageId);
      return;
    }
    const base = existing ?? received(envelope, null);
    await this.decryptInto(base, envelope.ciphertext);
  }

  /**
   * Decrypts into the local copy. The ciphertext is kept for later while the sender's keys are
   * missing or the contact has to be verified again.
   */
  private async decryptInto(message: LocalMessage, ciphertext: unknown) {
    const key = 'decrypt:' + message.id;
    // A message key works once, so a second attempt at the same time would only lose the text.
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      await this.decryptOnce(message, ciphertext);
    } finally {
      this.inflight.delete(key);
    }
  }

  private async decryptOnce(message: LocalMessage, ciphertext: unknown) {
    const session = this.session;
    const contact = this.contactFor(message.conversationId);
    if (!session || !contact || message.acceptedAt === undefined) return;
    if (!pinAllowsMessages(this.pins ?? {}, message.conversationId)) {
      // Never shown as from this contact. The placeholder keeps one copy per message ID.
      await this.putMessage({ ...message, text: null, awaitingKey: undefined });
      return;
    }
    const kept = this.state.messages[message.id] !== undefined;
    let text: string | null = null;
    let awaitingKey: unknown = undefined;
    try {
      text = await session.decrypt({
        roomId: contact.roomId,
        senderUserId: contact.cryptoUserId,
        messageId: message.id,
        acceptedAt: message.acceptedAt,
        ciphertext,
      });
    } catch (error) {
      if (await this.failed(error)) return;
      const code = (error as { code?: string } | null)?.code;
      // A second ciphertext for the same key material is never shown or stored.
      if (code === 'replayed') return;
      if (code === 'missing_key' || code === 'not_verified') awaitingKey = ciphertext;
    }
    // A block, a removal or the deadline can clear the message while it is being decrypted.
    const current = this.contactFor(message.conversationId);
    if (!current || current.state === 'blocked' || current.clearedAt !== contact.clearedAt) return;
    if (kept && !this.state.messages[message.id]) return;
    await this.putMessage({ ...message, text, awaitingKey });
    if (text !== null) {
      await this.advanceApp();
      void this.receipt(message.id);
    }
  }

  private async retryAwaitingKeys() {
    for (const id of Object.keys(this.state.messages)) {
      const message = this.state.messages[id];
      if (message?.from === 'contact' && message.awaitingKey !== undefined)
        await this.decryptInto(message, message.awaitingKey);
    }
  }

  private async receipt(id: string) {
    if (this.inflight.has('delivered:' + id)) return;
    this.inflight.add('delivered:' + id);
    try {
      await this.api.delivered(id);
      if (this.state.offline) this.reconnect();
      const message = this.state.messages[id];
      if (message) await this.putMessage({ ...message, receipted: true });
      this.backoff.delete('delivered:' + id);
    } catch (error) {
      if (await this.failed(error)) return;
      if (error instanceof ApiFailure && !error.transient) {
        const message = this.state.messages[id];
        if (message) await this.putMessage({ ...message, receipted: true });
      } else this.later('delivered:' + id);
    } finally {
      this.inflight.delete('delivered:' + id);
    }
  }

  private later(key: string, retryAfter?: number) {
    const failures = (this.backoff.get(key)?.failures ?? 0) + 1;
    this.backoff.set(key, { failures, at: this.nowMs() + retryDelayMs(failures, retryAfter) });
  }

  private due(key: string) {
    const entry = this.backoff.get(key);
    return !entry || entry.at <= this.nowMs();
  }

  private async applyMessageUpdate(update: MessageUpdate) {
    const message = this.state.messages[update.messageId];
    if (!message || message.conversationId !== update.conversationId) return;
    const now = this.now();
    const next = applyUpdate(message, update, now);
    if (next) await this.putMessage(next);
    else await this.dropMessage(message.id, markerFor(message, now));
  }

  // -------------------------------------------------------------------------------------------
  // Deadlines and reads
  // -------------------------------------------------------------------------------------------

  /** Removes every copy at or past its deadline. Runs on load, on every tick and on resume. */
  async expire() {
    const result = sweep(this.state, this.now());
    if (!result) return false;
    const before = this.state;
    this.state = { ...this.state, messages: result.messages, markers: result.markers };
    for (const id of result.removed) await this.deps.kv.delete('msg:' + id);
    for (const id of Object.keys(before.markers))
      if (!result.markers[id]) await this.deps.kv.delete('marker:' + id);
    for (const [id, marker] of Object.entries(result.markers))
      if (before.markers[id] !== marker) await this.deps.kv.set('marker:' + id, marker);
    if (result.removed.length) {
      await this.advanceApp();
      this.scrubSoon();
    }
    return true;
  }

  /** The browser's files lose deleted messages soon after, at most once a minute. */
  private scrubSoon() {
    if (this.scrubTimer !== null) return;
    const wait = this.scrubbedMs + scrubEveryMs - this.nowMs();
    this.scrubTimer = this.setTimer(
      () => {
        this.scrubTimer = null;
        this.scrubbedMs = this.nowMs();
        // It fails only when the records wait in a copy that the next page load puts back.
        this.deps.kv.scrub().catch(() => this.deps.reload());
      },
      Math.min(Math.max(wait, scrubDelayMs), scrubEveryMs),
    );
  }

  /** The conversation shown in the open thread, or null for the list alone. */
  setViewing(conversationId: string | null) {
    this.viewing = conversationId;
    this.markReads();
  }

  /**
   * The open thread reports which messages are on screen (see `platform/presence.ts`). Opening a
   * conversation alone never counts: messages above or below the visible part stay unread until
   * they are scrolled into view. A thread under a dialog keeps its report, but nothing counts
   * until the dialog closes, because the conversation is not being viewed meanwhile.
   */
  setPresented(conversationId: string, ids: readonly string[]) {
    if (ids.length) this.presented.set(conversationId, new Set(ids));
    else this.presented.delete(conversationId);
    this.markReads();
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    if (visible) {
      this.checkClock();
      void this.expire().then((changed) => {
        if (changed) this.set({});
        this.markReads();
      });
      this.reconnect();
    }
  }

  /**
   * Records the first presentation of each received message: on screen in the open thread of a
   * visible, focused tab with no dialog over it.
   */
  markReads() {
    if (!this.visible || !this.viewing || this.state.phase !== 'ready') return;
    if (this.state.clockBehind) return;
    const presented = this.presented.get(this.viewing);
    if (!presented) return;
    const now = this.now();
    const readNow = Math.floor((this.nowMs() + (this.offsetMs ?? 0)) / 1000);
    const newly: LocalMessage[] = [];
    for (const message of Object.values(this.state.messages)) {
      if (message.conversationId !== this.viewing || !presented.has(message.id)) continue;
      if (!canRecordRead(message, now)) continue;
      newly.push(recordRead(message, readNow));
    }
    if (!newly.length) return;
    void (async () => {
      for (const message of newly) await this.putMessage(message);
      this.set({});
      for (const message of newly) void this.postRead(message.id);
    })();
  }

  private async postRead(id: string) {
    const key = 'read:' + id;
    if (this.inflight.has(key)) return;
    const message = this.state.messages[id];
    const marker = this.state.markers[id];
    const readAt = message?.readPending ? message.readAt : marker?.pendingAt;
    if (readAt === undefined) return;
    this.inflight.add(key);
    try {
      // Read offline with a fast clock, the time can still lie ahead of the service.
      const latest = Math.floor((this.nowMs() + (this.offsetMs ?? 0)) / 1000);
      const result = await this.api.read(id, Math.min(readAt, latest));
      if (this.state.offline) this.reconnect();
      this.backoff.delete(key);
      const current = this.state.messages[id];
      if (current) await this.putMessage(applyReadResult(current, result));
      const currentMarker = this.state.markers[id];
      if (currentMarker?.pendingAt !== undefined) {
        const next = { until: currentMarker.until };
        this.state = { ...this.state, markers: { ...this.state.markers, [id]: next } };
        await this.deps.kv.set('marker:' + id, next);
      }
      await this.expire();
      this.set({});
    } catch (error) {
      if (await this.failed(error)) return;
      // Refused as invalid, the time was ahead of the service: the device clock changed since the
      // last answer. The next answer corrects that, so the read is reported again until it expires.
      const early = error instanceof ApiFailure && error.code === 'invalid_request';
      if (error instanceof ApiFailure && !error.transient && !early && this.offsetMs !== null) {
        // The service answered. Keep the earlier deadline and stop reporting.
        const current = this.state.messages[id];
        if (current) await this.putMessage({ ...current, readPending: false });
        const currentMarker = this.state.markers[id];
        if (currentMarker) {
          const next = { until: currentMarker.until };
          this.state = { ...this.state, markers: { ...this.state.markers, [id]: next } };
          await this.deps.kv.set('marker:' + id, next);
        }
      } else this.later(key, error instanceof ApiFailure ? error.retryAfter : undefined);
    } finally {
      this.inflight.delete(key);
    }
  }

  private schedule() {
    if (!this.running) return;
    this.ticker = this.setTimer(() => {
      void this.tick().finally(() => this.schedule());
    }, tickMs);
  }

  /** One pass of deadlines, retries and pending reports. Exposed for tests. */
  async tick() {
    if (this.state.phase !== 'ready') return;
    this.checkClock();
    const changed = await this.expire();
    if (changed) this.set({});
    this.markReads();
    // The 24 hours end on time even while offline, so the person sees that a retry needs them.
    const windowMs = this.retryNowMs();
    for (const message of Object.values(this.state.messages)) {
      if (
        message.from === 'me' &&
        message.status === 'queued' &&
        !this.inflight.has(message.id) &&
        !retryWindowOpen(message.timeMs, windowMs)
      )
        await this.fail(message, 'window');
    }
    // Each send, receipt and read keeps its own backoff, so they keep trying while the sync loop
    // waits out its own. The first answer wakes the sync loop.
    const nowMs = this.nowMs();
    for (const message of Object.values(this.state.messages)) {
      if (message.from === 'me' && message.status === 'queued') {
        if ((message.nextAttemptMs ?? 0) <= nowMs) void this.deliver(message.id);
      } else if (message.from === 'contact') {
        if (message.readPending && this.due('read:' + message.id)) void this.postRead(message.id);
        if (message.text !== null && !message.receipted && this.due('delivered:' + message.id))
          void this.receipt(message.id);
      }
    }
    for (const [id, marker] of Object.entries(this.state.markers))
      if (marker.pendingAt !== undefined && this.due('read:' + id)) void this.postRead(id);
  }

  // -------------------------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------------------------

  setDraft(conversationId: string, text: string) {
    this.set({ drafts: { ...this.state.drafts, [conversationId]: text } });
    void this.deps.kv.set('draft:' + conversationId, text);
  }

  toggleFavorite(conversationId: string) {
    const value = !this.state.favorites[conversationId];
    this.set({ favorites: { ...this.state.favorites, [conversationId]: value } });
    void this.deps.kv.set('fav:' + conversationId, value);
  }

  canSend(conversationId: string) {
    const contact = this.contactFor(conversationId);
    return !!contact && this.state.crypto === 'ready' && chatReady(contact, this.state.held);
  }

  /** Queues the draft as a new message and starts delivery. */
  async send(conversationId: string, nowMs = this.retryNowMs()) {
    const text = this.state.drafts[conversationId]?.trim();
    if (!text || !this.canSend(conversationId)) return null;
    const message: LocalMessage = {
      id: uuidv7(nowMs),
      conversationId,
      from: 'me',
      text,
      timeMs: nowMs,
      status: 'queued',
      attempts: 0,
    };
    // Clear the composer before any await, so text typed meanwhile is never erased.
    this.set({ drafts: { ...this.state.drafts, [conversationId]: '' }, alert: null });
    try {
      // Stored first, shown second: "Queued" only appears once a reload would keep it.
      await this.deps.kv.set('msg:' + message.id, message);
    } catch {
      // Nothing durable means nothing is sent. The text goes back to the composer unless the
      // person already typed something new.
      const drafts = this.state.drafts[conversationId]
        ? this.state.drafts
        : { ...this.state.drafts, [conversationId]: text };
      this.set({ drafts, alert: outboxAlerts.storage });
      return null;
    }
    this.set({ messages: { ...this.state.messages, [message.id]: message } });
    if (!this.state.drafts[conversationId])
      await this.deps.kv.delete('draft:' + conversationId).catch(() => {});
    await this.deliver(message.id);
    return message.id;
  }

  /** Stores a copy in memory and in the browser. Resolves false when the browser refused it. */
  private async remember(message: LocalMessage) {
    try {
      await this.putMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  /** Marks a message failed for a person to confirm. Memory wins if storage refuses. */
  private async fail(message: LocalMessage, failure: SendFailure, stale = message.stale) {
    // A block or removal may have cleared the conversation meanwhile: never write it back.
    if (!this.state.messages[message.id]) return;
    await this.remember(failedFor(message, failure, stale));
    this.set({});
  }

  /**
   * Device time for attempt times and the 24-hour rule, never behind the highest service time
   * seen. A device clock running slow then still gets new IDs the service accepts.
   */
  private retryNowMs() {
    return retryClockMs(this.nowMs(), this.state.clock);
  }

  /**
   * Delivers one queued message: encrypt once, persist, then submit the same bytes. Automatic
   * attempts stop 24 hours after the original attempt. `confirmed` is one attempt a person asked
   * for; it never restarts the 24 hours.
   */
  async deliver(id: string, confirmed = false) {
    if (this.inflight.has(id)) return;
    this.inflight.add(id);
    try {
      let message = this.state.messages[id];
      const session = this.session;
      if (!message || message.from !== 'me' || message.status !== 'queued') return;
      const contact = this.contactFor(message.conversationId);
      if (!session || !contact || message.text === null) return;
      if (!confirmed && !retryWindowOpen(message.timeMs, this.retryNowMs())) {
        // A browser closed or offline for a day does not send old work on its own.
        await this.fail(message, 'window');
        return;
      }
      if (!chatReady(contact, this.state.held)) {
        // Blocked, unverified or a changed identity: never forward the stored ciphertext. A
        // ciphertext that may have reached the service is kept for reconciliation.
        // Under a changed identity the stored bytes are stale. A confirmed retry reconciles a
        // possible earlier acceptance before it encrypts anything again.
        const unverified = contact.state !== 'blocked';
        await this.fail(
          message,
          unverified ? 'unverified' : 'blocked',
          message.stale || unverified,
        );
        return;
      }
      if (message.ciphertext === undefined) {
        let ciphertext: unknown;
        try {
          ciphertext = await session.encrypt(
            contact.roomId,
            contact.cryptoUserId,
            message.text,
            message.id,
          );
        } catch (error) {
          if (await this.failed(error)) return;
          // A block or removal may have cleared the conversation meanwhile.
          const current = this.state.messages[id];
          if (!current) return;
          if (error instanceof ApiFailure && error.transient) {
            // The connection dropped while the SDK fetched keys. Try again automatically.
            await this.remember(
              afterTransientFailure(current, this.nowMs(), error.retryAfter, this.retryNowMs()),
            );
            this.set({});
            return;
          }
          const code = (error as { code?: string } | null)?.code;
          const unverified =
            code === 'changed' || code === 'unsigned_device' || code === 'not_verified';
          await this.fail(current, unverified ? 'unverified' : 'encryption');
          if (unverified)
            this.set({ held: { ...this.state.held, [message.conversationId]: true } });
          if (unverified) void this.stopUnsendable();
          void this.refreshPeers();
          return;
        }
        // A block or removal may have cleared the conversation meanwhile.
        if (!this.state.messages[id]) return;
        // Persist the ciphertext before the first submission, so every retry, even after a
        // reload, repeats the same bytes under the same ID.
        const sealed: LocalMessage = { ...message, ciphertext, submitted: true };
        if (!(await this.remember(sealed))) {
          // Not durable: drop the ciphertext again and submit nothing.
          await this.fail({ ...message, ciphertext: undefined, submitted: undefined }, 'storage');
          return;
        }
        message = sealed;
      } else if (!message.submitted) {
        message = { ...message, submitted: true };
        if (!(await this.remember(message))) {
          await this.fail(message, 'storage');
          return;
        }
      }
      try {
        const accepted = await this.api.send(message.conversationId, id, message.ciphertext);
        // The service answered, so a sync loop waiting out its backoff can try again now.
        if (this.state.offline) this.reconnect();
        // A removed copy is never written back.
        const current = this.state.messages[id];
        if (current) await this.remember(applyAccepted(current, accepted));
      } catch (error) {
        if (await this.failed(error)) return;
        const current = this.state.messages[id];
        // Removed meanwhile, or a sync reconciled a lost reply while this attempt was out.
        if (!current || current.status !== 'queued') return;
        if (error instanceof ApiFailure && error.transient) {
          await this.remember(
            afterTransientFailure(current, this.nowMs(), error.retryAfter, this.retryNowMs()),
          );
        } else {
          const code = error instanceof ApiFailure ? error.code : 'invalid_request';
          // The service holds no message under this ID (a repeat would have been answered), so
          // it was never accepted. Nothing is retried without a person.
          const { failure, stale } = failureForCode(code);
          await this.remember(failedFor(current, failure, stale));
          if (code === 'not_verified' || code === 'replacement_stale') {
            this.set({ held: { ...this.state.held, [current.conversationId]: true } });
            void this.stopUnsendable();
            void this.refreshContacts();
          }
        }
      }
      this.set({});
    } finally {
      this.inflight.delete(id);
    }
  }

  /**
   * Asks the service which of my messages it holds, without moving the sync cursor, and applies
   * their status. A full sync lists every message I sent that the service still keeps, so an ID
   * missing from it was never accepted. Resolves false when the service did not answer.
   */
  private async reconcile() {
    let response: SyncResponse;
    try {
      response = await this.api.sync(null, 0);
    } catch (error) {
      await this.failed(error);
      return false;
    }
    const clock = Math.max(this.state.clock, response.serverTime);
    if (clock !== this.state.clock) this.state = { ...this.state, clock };
    for (const update of response.updates) {
      if (this.state.messages[update.messageId]?.from === 'me')
        await this.applyMessageUpdate(update);
    }
    this.set({});
    return true;
  }

  /**
   * A person confirmed another attempt for a failed message. A message that may already be on
   * the service is reconciled first, so a lost acknowledgement never becomes a second copy. A
   * message the service never accepted is repeated under its own ID while the service still
   * accepts it, otherwise encrypted again under a new ID as a new message. One confirmation is
   * one attempt: it never restarts the original 24 hours and never extends a deadline.
   */
  async retry(id: string) {
    const message = this.state.messages[id];
    if (!message || message.from !== 'me' || message.status !== 'failed') return;
    if (message.text === null || !this.canSend(message.conversationId)) {
      // Still blocked, unverified or without encryption: explain again, send nothing.
      const contact = this.contactFor(message.conversationId);
      const failure: SendFailure =
        contact?.state === 'blocked'
          ? 'blocked'
          : this.state.crypto === 'ready'
            ? 'unverified'
            : 'encryption';
      await this.fail(message, failure);
      return;
    }
    if (message.submitted) {
      if (!(await this.reconcile())) {
        await this.fail(this.state.messages[id] ?? message, 'offline');
        return;
      }
      const reconciled = this.state.messages[id];
      // Accepted after all, or gone with its deadline: nothing to send.
      if (!reconciled || reconciled.status !== 'failed') return;
    }
    const current = this.state.messages[id] ?? message;
    // Never encrypted, or encrypted bytes the service may still accept: keep the ID.
    const sameId = !current.stale && idStillAcceptable(current.timeMs, this.retryNowMs());
    if (sameId) {
      await this.remember({
        ...current,
        status: 'queued',
        needsConfirmation: false,
        failure: undefined,
        nextAttemptMs: undefined,
      });
      this.set({});
      await this.deliver(id, true);
      const after = this.state.messages[id];
      // The service refused the ID as too old: it never held it, so a new message is safe.
      if (after?.status !== 'failed' || after.failure !== 'expired') return;
    }
    const latest = this.state.messages[id] ?? current;
    if (latest.text === null) return;
    const freshMs = this.retryNowMs();
    const fresh: LocalMessage = {
      id: uuidv7(freshMs),
      conversationId: latest.conversationId,
      from: 'me',
      text: latest.text,
      timeMs: freshMs,
      status: 'queued',
      attempts: 0,
    };
    if (!(await this.remember(fresh))) {
      await this.dropMessage(fresh.id, null).catch(() => {});
      await this.fail(latest, 'storage');
      return;
    }
    // One visible copy: the old entry goes as the new one takes its place.
    await this.dropMessage(id, null);
    this.set({});
    await this.deliver(fresh.id, true);
  }

  // -------------------------------------------------------------------------------------------
  // Contacts and verification
  // -------------------------------------------------------------------------------------------

  /** Sends a request by exact username. Resolves with an error message for the person. */
  async addContact(username: string): Promise<string | null> {
    try {
      const contact = await this.api.requestContact(username.trim().toLowerCase());
      await this.setContacts(mergeContacts(this.state.contacts, [contact], false));
      return null;
    } catch (error) {
      if (await this.failed(error)) return null;
      if (error instanceof ApiFailure) {
        if (error.code === 'not_found') return 'No one has that exact username.';
        if (error.code === 'conflict') return 'You already have a request or chat with them.';
        if (error.code === 'username_invalid') return 'That is not a valid username.';
        if (error.code === 'rate_limited') return 'Too many requests. Try again in a moment.';
        if (error.transient) return `${wording.Service} did not answer. Try again.`;
        return 'That request could not be sent.';
      }
      return 'That request could not be sent.';
    }
  }

  async contactAction(
    conversationId: string,
    action: 'accept' | 'decline' | 'cancel' | 'block' | 'unblock',
  ): Promise<string | null> {
    try {
      await this.api.contactAction(conversationId, action);
      await this.refreshContacts();
      return null;
    } catch (error) {
      if (await this.failed(error)) return null;
      return 'That did not work. Try again.';
    }
  }

  async report(conversationId: string, reason: ReportReason): Promise<string | null> {
    try {
      await this.api.report(conversationId, reason);
      return null;
    } catch (error) {
      if (await this.failed(error)) return null;
      return 'The report could not be sent. Try again.';
    }
  }

  private track(verification: Verification) {
    this.set({
      verifications: { ...this.state.verifications, [verification.peerUserId]: verification },
    });
    let completed = false;
    const unsubscribe = verification.subscribe(() => {
      this.set({});
      if (verification.state === 'done' && !completed) {
        completed = true;
        void this.verified(verification.peerUserId);
      }
      if (verification.state === 'done' || verification.state === 'cancelled') unsubscribe();
    });
    this.unsubscribers.push(unsubscribe);
  }

  async startVerification(conversationId: string): Promise<string | null> {
    const contact = this.contactFor(conversationId);
    if (!contact || !this.session) return 'Encrypted chat is not available in this browser.';
    try {
      this.setNote(conversationId, null);
      this.track(await this.session.requestVerification(contact.cryptoUserId));
      return null;
    } catch {
      return 'Verification could not start. Try again when both of you are online.';
    }
  }

  private setNote(conversationId: string, note: string | null) {
    const verifyNotes = { ...this.state.verifyNotes };
    if (note) verifyNotes[conversationId] = note;
    else delete verifyNotes[conversationId];
    this.set({ verifyNotes });
  }

  private async verified(peerUserId: string) {
    const contact = this.state.contacts.find((c) => c.cryptoUserId === peerUserId);
    if (!contact) return;
    // The adapter has the last word: a key that changed during the comparison verifies nobody.
    const peer = await this.session?.peer(peerUserId).catch(() => null);
    if (!peer?.verified) {
      this.setNote(
        contact.conversationId,
        peer
          ? 'Their installation changed during the check. Verify again.'
          : 'The match could not be saved. Verify again.',
      );
      return;
    }
    if (this.pins) {
      this.pins = pinVerified(this.pins, contact.conversationId, peerUserId);
      await this.deps.kv.set('pins', this.pins);
      await this.advanceApp();
    }
    try {
      const updated = await this.api.verified(contact.conversationId, contact.peerGeneration);
      const held = { ...this.state.held };
      if (!this.state.pinConflicts[contact.conversationId]) delete held[contact.conversationId];
      this.set({ held });
      await this.setContacts(mergeContacts(this.state.contacts, [updated], false));
      // What arrived while this contact was not trusted can be read now.
      await this.retryAwaitingKeys();
      this.set({});
    } catch (error) {
      if (await this.failed(error)) return;
      if (error instanceof ApiFailure && !error.transient) {
        this.setNote(
          contact.conversationId,
          'Their installation changed during the check. Verify again.',
        );
        await this.refreshContacts();
      } else {
        this.setNote(contact.conversationId, 'The match could not be saved. Verify again.');
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------------------------

  async setReadIndicators(value: boolean): Promise<string | null> {
    try {
      const me = await this.api.setPreferences(value);
      await this.applyMe(me);
      return null;
    } catch (error) {
      if (await this.failed(error)) return null;
      return 'The setting could not be saved. Try again.';
    }
  }

  async signOut(): Promise<string | null> {
    try {
      await this.api.logout();
    } catch (error) {
      if (!(error instanceof ApiFailure && error.retired))
        return `Sign-out needs ${wording.service}. Try again.`;
    }
    await this.wipe(notices.signedOut);
    return null;
  }

  async deleteAccount(): Promise<string | null> {
    try {
      await this.api.deleteAccount();
    } catch (error) {
      if (!(error instanceof ApiFailure && error.retired))
        return 'The account could not be deleted. Try again.';
    }
    await this.wipe(notices.deleted);
    return null;
  }
}
