import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Clock } from './clock.ts';
import { lockWriter, nextSeq, transaction, type Db, type Tx } from './db.ts';
import { ApiFailure } from './http.ts';

export type RateRule = { count: number; seconds: number };
export type RateLimits = {
  /** Code issuance per address and per client address. */
  code: RateRule;
  /** Verification attempts per address. */
  verify: RateRule;
  /** Username lookups per account. */
  lookup: RateRule;
  /** Contact requests per account. */
  request: RateRule;
};

export const defaultRateLimits: RateLimits = {
  code: { count: 5, seconds: 600 },
  verify: { count: 20, seconds: 600 },
  lookup: { count: 60, seconds: 60 },
  request: { count: 30, seconds: 3600 },
};

/**
 * Reads `CRYPTOCHAT_RATE_LIMITS` for local tests: `relaxed` lifts every limit, or a JSON object
 * such as `{"code":{"count":50,"seconds":60}}` overrides the named rules. Unset keeps the defaults.
 */
export function rateLimitsFromEnv(value: string | undefined): Partial<RateLimits> {
  if (value === undefined || value.trim() === '') return {};
  const relaxed = { count: 100_000, seconds: 60 };
  if (value.trim() === 'relaxed') {
    return { code: relaxed, verify: relaxed, lookup: relaxed, request: relaxed };
  }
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

export type MailMessage = { to: string; code: string; at: number };

export class MailSink {
  messages: MailMessage[] = [];
  deliver(message: MailMessage) {
    this.messages.unshift(message);
    this.messages.length = Math.min(this.messages.length, 100);
  }
}

/** Fixed-window counters in memory. Enough for one local process. */
export class Limiter {
  rules: RateLimits;
  clock: Clock;
  windows = new Map<string, { start: number; count: number }>();
  constructor(rules: RateLimits, clock: Clock) {
    this.rules = rules;
    this.clock = clock;
  }
  take(rule: keyof RateLimits, key: string) {
    const { count, seconds } = this.rules[rule];
    const now = this.clock.now();
    const id = rule + '|' + key;
    let window = this.windows.get(id);
    if (!window || now >= window.start + seconds) {
      window = { start: now, count: 0 };
      this.windows.set(id, window);
    }
    if (window.count >= count) {
      throw new ApiFailure('rate_limited', 'Too many attempts. Try again later.', {
        retryAfter: Math.max(1, window.start + seconds - now),
      });
    }
    window.count += 1;
    if (this.windows.size > 10_000) {
      for (const [name, entry] of this.windows) {
        if (now >= entry.start + 3600) this.windows.delete(name);
      }
    }
  }
}

/** Wakes long-polls in this process. Keyed by account ID. */
export class Waiters extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
  }
  wake(accounts: Iterable<string>) {
    for (const account of accounts) this.emit(account);
  }
}

export type Context = {
  db: Db;
  clock: Clock;
  secret: Buffer;
  mail: MailSink | null;
  limiter: Limiter;
  waiters: Waiters;
};

/** A write transaction that records sync changes and wakes their accounts after commit. */
export type Writer = {
  tx: Tx;
  now: number;
  /** Records a change for an account. Takes the writer lock on first use. */
  change(account: string, kind: ChangeKind, ref?: string | null): Promise<number>;
  /** Draws a sequence number for a row that sync reports by itself. */
  seq(): Promise<number>;
  wake(account: string): void;
};

export type ChangeKind = 'contacts' | 'keys' | 'message' | 'me' | 'to_device' | 'envelope' | 'otk';

export async function write<T>(context: Context, work: (writer: Writer) => Promise<T>) {
  const woken = new Set<string>();
  const result = await transaction(context.db, async (tx) => {
    let locked = false;
    const seq = async () => {
      if (!locked) {
        await lockWriter(tx);
        locked = true;
      }
      return nextSeq(tx);
    };
    const writer: Writer = {
      tx,
      now: context.clock.now(),
      seq,
      wake: (account) => woken.add(account),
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
  context.waiters.wake(woken);
  return result;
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
