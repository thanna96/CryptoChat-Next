import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { CodePurpose } from '@cryptochat/contracts/live';
import type { Caller } from './accounts.ts';
import type { Clock } from './clock.ts';
import { lockWriter, nextSeq, transaction, type Db, type Tx } from './db.ts';
import { ApiFailure, fail } from './http.ts';
import type { Mailer } from './mail.ts';

export type RateRule = { count: number; seconds: number };
export type RateLimits = {
  /** Codes per email address. Counted in the database, so it holds across restarts. */
  code: RateRule;
  /** Codes per email address over a longer window, also in the database. Bounds mail and guessing. */
  codeDay: RateRule;
  /** Codes per client network address. On the local build every client is 127.0.0.1. */
  codeClient: RateRule;
  /** The same over a day, so one client cannot use up the mail everyone shares. */
  codeClientDay: RateRule;
  /** Verification attempts per client network address. */
  verifyClient: RateRule;
  /** Username checks per account: exact lookups, contact requests and taken usernames. */
  lookup: RateRule;
  /** Contact requests per account. */
  request: RateRule;
  /** Contact requests from one account to one other account. */
  requestPair: RateRule;
  /**
   * One-time key claims from one account for one other account. A session needs one claim per
   * new installation of the contact, so this only stops someone draining the contact's keys.
   */
  claimPair: RateRule;
  /** To-device sends per account. Verification and key sharing need a handful at a time. */
  toDevice: RateRule;
};

export const defaultRateLimits: RateLimits = {
  code: { count: 5, seconds: 600 },
  codeDay: { count: 20, seconds: 86_400 },
  codeClient: { count: 30, seconds: 600 },
  codeClientDay: { count: 60, seconds: 86_400 },
  verifyClient: { count: 100, seconds: 600 },
  lookup: { count: 30, seconds: 600 },
  request: { count: 30, seconds: 3600 },
  requestPair: { count: 3, seconds: 86_400 },
  claimPair: { count: 10, seconds: 86_400 },
  toDevice: { count: 300, seconds: 3600 },
};

/** To-device events one sender may have waiting for one installation. */
export const toDeviceQueuePerSender = 100;

/** To-device events one installation may have waiting from everyone. */
export const toDeviceQueueTotal = 500;

/** A repeated to-device transaction ID is ignored for this long, then forgotten. */
export const toDeviceTxnSeconds = 7 * 86_400;

/** Lifts every limit. For tests and checks only. */
export const relaxedRateLimits = Object.fromEntries(
  Object.keys(defaultRateLimits).map((name) => [name, { count: 100_000, seconds: 60 }]),
) as RateLimits;

/** A declined request holds further requests from the same person for this long. */
export const declineHoldSeconds = 30 * 86_400;

/** A deleted account's username stays unavailable to everyone for this long. */
export const usernameHoldSeconds = 30 * 86_400;

/**
 * Reads `CRYPTOCHAT_RATE_LIMITS` for local tests: `relaxed` lifts every limit, or a JSON object
 * such as `{"code":{"count":50,"seconds":60}}` overrides the named rules. Unset keeps the defaults.
 */
export function rateLimitsFromEnv(value: string | undefined): Partial<RateLimits> {
  if (value === undefined || value.trim() === '') return {};
  if (value.trim() === 'relaxed') return { ...relaxedRateLimits };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('CRYPTOCHAT_RATE_LIMITS must be `relaxed` or a JSON object.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('CRYPTOCHAT_RATE_LIMITS must be `relaxed` or a JSON object.');
  }
  const limits: Partial<RateLimits> = {};
  for (const [name, rule] of Object.entries(parsed)) {
    if (!(name in defaultRateLimits)) throw new Error(`Unknown rate limit ${name}.`);
    const { count, seconds } = (rule ?? {}) as Partial<RateRule>;
    if (
      !Number.isSafeInteger(count) ||
      !Number.isSafeInteger(seconds) ||
      count! < 1 ||
      seconds! < 1
    ) {
      throw new Error(`Rate limit ${name} needs whole positive count and seconds.`);
    }
    limits[name as keyof RateLimits] = { count: count!, seconds: seconds! };
  }
  return limits;
}

export type MailMessage = {
  to: string;
  code: string;
  at: number;
  purpose: CodePurpose;
  /** Goes along once the address has used up its codes. */
  backup?: string;
};

export class MailSink {
  messages: MailMessage[] = [];
  deliver(message: MailMessage) {
    this.messages.unshift(message);
    this.messages.length = Math.min(this.messages.length, 100);
  }
}

export const rateLimited = (retryAfter: number) =>
  new ApiFailure('rate_limited', 'Too many attempts. Try again later.', {
    retryAfter: Math.max(1, retryAfter),
  });

/**
 * Fixed-window counters. The local build keeps them in memory for one process, so they reset when
 * the process restarts. Expired windows are dropped once the map passes `maxEntries`; if it is
 * still full, the oldest windows go first, so memory stays bounded whatever callers send.
 *
 * Given a database, the counters live in `rate_windows` instead and hold across restarts and
 * deploys. Keys are stored as a keyed hash, so the table holds no client address or account ID.
 */
export class Limiter {
  static maxEntries = 50_000;
  rules: RateLimits;
  clock: Clock;
  windows = new Map<string, { end: number; count: number }>();
  store: { db: Db; secret: Buffer } | null;
  constructor(rules: RateLimits, clock: Clock, store: { db: Db; secret: Buffer } | null = null) {
    this.rules = rules;
    this.clock = clock;
    this.store = store;
  }
  /** Counts one use, or throws `rate_limited`. Awaits only when the counters are in the database. */
  take(rule: keyof RateLimits, key: string): void | Promise<void> {
    if (this.store) return this.takeStored(rule, key, this.store);
    const { count, seconds } = this.rules[rule];
    const now = this.clock.now();
    const id = rule + '|' + key;
    let window = this.windows.get(id);
    if (!window || now >= window.end) {
      // Delete first so the new window moves to the end of the insertion order.
      this.windows.delete(id);
      window = { end: now + seconds, count: 0 };
      this.windows.set(id, window);
      if (this.windows.size > Limiter.maxEntries) this.prune(now);
    }
    if (window.count >= count) throw rateLimited(window.end - now);
    window.count += 1;
  }
  private async takeStored(
    rule: keyof RateLimits,
    key: string,
    store: { db: Db; secret: Buffer },
  ): Promise<void> {
    const { count, seconds } = this.rules[rule];
    const now = this.clock.now();
    const id = keyed(store.secret, 'rate:' + rule + '|' + key);
    // One statement, so two requests at once cannot both take the last use. A refused call
    // changes nothing, as in memory.
    const { rows } = await store.db.query<{ window_end: number }>(
      `insert into rate_windows as w (key, window_end, count) values ($1, $2::bigint + $3::bigint, 1)
       on conflict (key) do update set
         count = case when w.window_end <= $2::bigint then 1 else w.count + 1 end,
         window_end = case when w.window_end <= $2::bigint then $2::bigint + $3::bigint
                           else w.window_end end
       where w.window_end <= $2::bigint or w.count < $4::integer
       returning window_end`,
      [id, now, seconds, count],
    );
    if (rows.length) return;
    const held = await store.db.query<{ window_end: number }>(
      'select window_end from rate_windows where key = $1',
      [id],
    );
    throw rateLimited((held.rows[0]?.window_end ?? now + 1) - now);
  }
  /** Deletes ended windows from the database. Memory windows are pruned as they are used. */
  async purge() {
    if (this.store) {
      await this.store.db.query('delete from rate_windows where window_end <= $1', [
        this.clock.now(),
      ]);
    }
  }
  prune(now: number) {
    for (const [name, entry] of this.windows) {
      if (now >= entry.end) this.windows.delete(name);
    }
    const keep = Math.floor(Limiter.maxEntries * 0.9);
    for (const name of this.windows.keys()) {
      if (this.windows.size <= keep) break;
      this.windows.delete(name);
    }
  }
}

/**
 * Long polls one installation may hold open at once. The app holds one; a reload can briefly
 * overlap the old page's poll with the new one.
 */
export const maxPollsPerInstallation = 2;

/** Wakes long-polls in this process. Keyed by account ID. */
export class Waiters extends EventEmitter {
  /** Waiting polls per installation, oldest first, each with a way to answer it now. */
  private polls = new Map<string, (() => void)[]>();
  constructor() {
    super();
    this.setMaxListeners(0);
  }
  wake(accounts: Iterable<string>) {
    for (const account of accounts) this.emit(account);
  }
  /**
   * Registers a waiting poll. Past the limit the oldest poll of the installation is answered at
   * once, so the newest page always gets to wait and one session cannot hold every connection.
   * Returns the function that unregisters it.
   */
  poll(installationId: string, answerNow: () => void): () => void {
    const list = this.polls.get(installationId) ?? [];
    list.push(answerNow);
    this.polls.set(installationId, list);
    while (list.length > maxPollsPerInstallation) list.shift()!();
    return () => {
      const index = list.indexOf(answerNow);
      if (index >= 0) list.splice(index, 1);
      if (list.length === 0 && this.polls.get(installationId) === list) {
        this.polls.delete(installationId);
      }
    };
  }
  /** Waiting polls of an installation. For tests. */
  waiting(installationId: string) {
    return this.polls.get(installationId)?.length ?? 0;
  }
}

export type Context = {
  db: Db;
  clock: Clock;
  secret: Buffer;
  /** The development mail page's store. Null in hosted mode. */
  mail: MailSink | null;
  /** Where sign-in codes go: the sink, SMTP or nowhere. */
  mailer: Mailer | null;
  /** Whether an address may receive a sign-in code and sign in. */
  signIn: SignInPolicy;
  limiter: Limiter;
  waiters: Waiters;
  /** Whether deleted content may still be in the table files. See `rewritePurged`. */
  purged: { pending: boolean; rewrittenAt: number };
  /** Logs a failure without personal data. Hosted mode drops error messages. */
  logFailure(what: string, error: unknown): void;
};

/** Who may sign in. Open lets anyone; otherwise only listed addresses. */
export type SignInPolicy = { open: boolean; allowlist: ReadonlySet<string> };

export const openSignIn: SignInPolicy = { open: true, allowlist: new Set() };

export const mayReceiveCode = (policy: SignInPolicy, email: string) =>
  policy.open || policy.allowlist.has(email);

/** A write transaction that records sync changes and wakes their accounts after commit. */
export type Writer = {
  tx: Tx;
  now: number;
  /** Seconds that tests and local development added to the time. */
  offset: number;
  /** Records a change for an account. */
  change(account: string, kind: ChangeKind, ref?: string | null): Promise<number>;
  /** Draws a sequence number for a row that sync reports by itself. */
  seq(): Promise<number>;
  wake(account: string): void;
  /** Notes that this write removed content, so the next sweep clears it from the table files. */
  purged(): void;
};

export type ChangeKind = 'contacts' | 'keys' | 'message' | 'me' | 'to_device' | 'envelope' | 'otk';

export async function write<T>(context: Context, work: (writer: Writer) => Promise<T>) {
  const woken = new Set<string>();
  let purged = false;
  const result = await transaction(context.db, async (tx) => {
    // The writer lock comes before any row lock. Taken later, a writer holding a row lock could
    // wait for it while the holder waits for that row: a send racing a replacement deadlocked.
    await lockWriter(tx);
    const seq = () => nextSeq(tx);
    const writer: Writer = {
      tx,
      now: context.clock.now(),
      offset: context.clock.offset,
      seq,
      wake: (account) => woken.add(account),
      purged: () => {
        purged = true;
      },
      async change(account, kind, ref = null) {
        const number = await seq();
        await tx.query('insert into changes (seq, account_id, kind, ref) values ($1, $2, $3, $4)', [
          number,
          account,
          kind,
          ref,
        ]);
        woken.add(account);
        return number;
      },
    };
    return work(writer);
  });
  if (purged) context.purged.pending = true;
  context.waiters.wake(woken);
  return result;
}

/**
 * A write by a signed-in installation. The caller was authenticated before the request body
 * arrived, and a slow body can take a minute. A replacement, sign-out or deletion that committed
 * in between must win, so the installation is checked again under the writer lock, which every
 * retirement also holds.
 */
export async function writeAs<T>(
  context: Context,
  caller: Pick<Caller, 'installationId'>,
  work: (writer: Writer) => Promise<T>,
) {
  return write(context, async (writer) => {
    await requireActive(writer.tx, caller);
    return work(writer);
  });
}

/** Refuses a caller whose installation is no longer the active one. */
export async function requireActive(
  db: Pick<Db | Tx, 'query'>,
  caller: Pick<Caller, 'installationId'>,
) {
  const { rows } = await db.query<{ status: string }>(
    'select status from installations where id = $1',
    [caller.installationId],
  );
  // Deleting the account removes the row and its sessions, so the caller is simply unknown.
  if (!rows[0]) throw fail('unauthenticated', 'Sign in first.');
  if (rows[0].status !== 'active') {
    throw fail('installation_retired', 'This installation was replaced or signed out.');
  }
}

// --- Identifiers and secrets -------------------------------------------------------------------

export const token = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
export const keyed = (secret: Buffer, value: string) =>
  createHmac('sha256', secret).update(value).digest('base64url');
export const newId = () => randomUUID();

export const cryptoUserId = (accountId: string) =>
  '@u' + accountId.replaceAll('-', '').toLowerCase() + ':cryptochat.invalid';
export const cryptoDeviceId = (installationId: string) =>
  installationId.replaceAll('-', '').toUpperCase();
export const roomId = (conversationId: string) => '!' + conversationId + ':cryptochat.invalid';

/** Maps a crypto user ID back to an account ID, or null. */
export function accountOfUser(userId: string): string | null {
  const match = /^@u([0-9a-f]{32}):cryptochat\.invalid$/.exec(userId);
  if (!match) return null;
  const hex = match[1]!;
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export async function loadSecret(db: Db): Promise<Buffer> {
  await db.query(
    'insert into service_secret (id, hmac_key) values (true, $1) on conflict (id) do nothing',
    [randomBytes(32)],
  );
  const { rows } = await db.query<{ hmac_key: Buffer }>('select hmac_key from service_secret');
  return rows[0]!.hmac_key;
}
