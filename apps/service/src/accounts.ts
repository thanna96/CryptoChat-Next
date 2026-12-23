import { randomInt, timingSafeEqual } from 'node:crypto';
import {
  limits,
  stateHeaderPattern,
  usernamePattern,
  type Enrollment,
  type InstallationKind,
  type InstallationSummary,
  type Me,
  type SignInGrant,
} from '@cryptochat/contracts/live';
import {
  cryptoDeviceId,
  cryptoUserId,
  keyed,
  mayReceiveCode,
  newId,
  rateLimited,
  sha256,
  token,
  write,
  writeAs,
  usernameHoldSeconds,
  type Context,
  type Writer,
} from './context.ts';
import type { Db, Tx } from './db.ts';
import { ApiFailure, fail, object, text, uuid } from './http.ts';

export type Caller = {
  accountId: string;
  installationId: string;
  generation: number;
  userId: string;
  deviceId: string;
};

type InstallationRow = {
  id: string;
  account_id: string;
  kind: InstallationKind;
  generation: number;
  status: 'active' | 'retired';
  enrolled_at: number;
  device_id: string;
};

export const summary = (row: InstallationRow): InstallationSummary => ({
  installationId: row.id,
  kind: row.kind,
  generation: row.generation,
  enrolledAt: row.enrolled_at,
});

// One mailbox, spelled one way: the string accepted and counted here is, letter for letter, the one
// the mail library puts on the wire. The library reads an address as a list and rewrites a domain,
// so `1,bea@example.invalid`, a domain with an invisible or full-width character and `bea@127.1`
// would each be one account here and a different mailbox there. Only ASCII passes: a local part of
// atoms joined by single dots, and a domain of letter, digit and hyphen labels whose last label
// starts with a letter, so no quoted part, comment, list, literal or number-like host. A domain
// outside ASCII is entered in its `xn--` form. Spellings a mail provider itself treats as one
// mailbox, such as a `+tag`, stay distinct here.
const emailAtom = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const emailLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const emailPattern = new RegExp(
  `^(?=[^@]{1,64}@)${emailAtom}(?:\\.${emailAtom})*@(?:${emailLabel}\\.)+(?![0-9])${emailLabel}$`,
);

export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') throw fail('invalid_request', 'Expected an email address.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !emailPattern.test(email)) {
    throw fail('invalid_request', 'Expected an email address.');
  }
  return email;
}

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

// --- Sign-in -----------------------------------------------------------------------------------

const codeLock = 7_262_002;

/** Twenty random digits. Too many to guess, so attempts are limited by client only. */
const newBackupCode = () =>
  Array.from({ length: 5 }, () => String(randomInt(0, 10_000)).padStart(4, '0')).join(' ');

const backupHash = (secret: Buffer, emailHash: string, code: string) =>
  keyed(secret, 'backup:' + emailHash + ':' + code.replaceAll(' ', ''));

export async function requestCode(context: Context, body: unknown, client: string) {
  const { email: address, purpose = 'sign-in' } = object(body);
  const email = normalizeEmail(address);
  // The purpose only words the mail. It is the caller's own, never looked up, so neither the
  // answer nor the mail says whether an account exists.
  if (purpose !== 'sign-in' && purpose !== 'sign-up') {
    throw fail('invalid_request', 'Expected a known purpose.');
  }
  const emailHash = keyed(context.secret, 'email:' + email);
  // The client limit comes first so that a flood of invented addresses from one client stops
  // before it creates a window for each address.
  await context.limiter.take('codeClient', client);
  await context.limiter.take('codeClientDay', client);
  // An address that may not sign in goes through every step below, limits included, with a code
  // nobody holds, and nothing is sent. The answer and the work are the same as for any address.
  const allowed = mayReceiveCode(context.signIn, email);
  const { code: perAddress, codeDay } = context.limiter.rules;
  const keepSeconds = Math.max(86_400, perAddress.seconds, codeDay.seconds);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const now = context.clock.now();
  const backup = await write(context, async ({ tx }) => {
    // Serializes requests for one address so two at once cannot both pass the count.
    await tx.query('select pg_advisory_xact_lock($1, hashtext($2))', [codeLock, emailHash]);
    // Issued codes are the record, so these limits hold across restarts and expire with the rows.
    let last = false;
    for (const rule of [perAddress, codeDay]) {
      const recent = await tx.query<{ created_at: number }>(
        `select created_at from sign_in_codes where email_hash = $1 and created_at > $2
         order by created_at desc limit $3`,
        [emailHash, now - rule.seconds, rule.count],
      );
      if (recent.rows.length >= rule.count) {
        throw rateLimited(recent.rows[rule.count - 1]!.created_at + rule.seconds - now);
      }
      last ||= recent.rows.length + 1 === rule.count;
    }
    // Anyone can ask for an address's codes and guess them until none is left. The mail that goes
    // out then also has a code that others can neither use up nor replace.
    const guessed = await tx.query(
      'select 1 from sign_in_codes where email_hash = $1 and created_at > $2 and attempts >= $3 limit 1',
      [emailHash, now - codeDay.seconds, maxCodeAttempts],
    );
    const spare = last || guessed.rowCount ? newBackupCode() : null;
    if (spare) {
      await tx.query(
        'insert into backup_codes (code_hash, email_hash, expires_at) values ($1, $2, $3)',
        [
          backupHash(context.secret, emailHash, allowed ? spare : token()),
          emailHash,
          now + limits.backupCodeSeconds,
        ],
      );
    }
    // A new code replaces every earlier one for the address.
    await tx.query('update sign_in_codes set used = true where email_hash = $1 and not used', [
      emailHash,
    ]);
    await tx.query(
      'insert into sign_in_codes (email_hash, code_hash, expires_at, created_at) values ($1, $2, $3, $4)',
      [
        emailHash,
        keyed(context.secret, emailHash + ':' + (allowed ? code : 'unusable:' + token())),
        now + limits.codeSeconds,
        now,
      ],
    );
    await tx.query('delete from sign_in_codes where created_at < $1', [now - keepSeconds]);
    await tx.query('delete from backup_codes where expires_at <= $1', [now]);
    return spare;
  });
  // The same answer whether or not an account exists. Codes never reach the log. Delivery happens
  // after the answer, so a slow or failing mail server changes neither the answer nor its timing.
  if (allowed) {
    context.mailer?.post({ to: email, code, at: now, purpose, ...(backup && { backup }) });
  }
  return {};
}

function forgetMail(context: Context, drop: (message: { to: string; at: number }) => boolean) {
  if (!context.mail) return;
  const kept = context.mail.messages.filter((message) => !drop(message));
  context.mail.messages.splice(0, context.mail.messages.length, ...kept);
}

const usernameKey = (secret: Buffer, username: string) => keyed(secret, 'username:' + username);

/** Removes username holds that have ended. Reads ignore them already, so a late sweep is harmless. */
export async function purgeUsernameHolds(context: Context) {
  await context.db.query('delete from username_holds where until <= $1', [context.clock.now()]);
}

const maxCodeAttempts = 5;

export async function verifyCode(
  context: Context,
  body: unknown,
  client: string,
): Promise<SignInGrant> {
  const input = object(body);
  const email = normalizeEmail(input.email);
  const code = typeof input.code === 'string' ? input.code.replace(/\s/g, '') : '';
  const emailHash = keyed(context.secret, 'email:' + email);
  await context.limiter.take('verifyClient', client);
  /** The code itself, so a wrong or repeated one changes nothing. */
  const usesBackup = async (tx: Tx, now: number) => {
    const used = await tx.query(
      'delete from backup_codes where code_hash = $1 and expires_at > $2 returning 1',
      [backupHash(context.secret, emailHash, code), now],
    );
    return used.rowCount === 1 && mayReceiveCode(context.signIn, email);
  };
  const usesCode = async (tx: Tx, now: number) => {
    const { rows } = await tx.query<{
      id: number;
      code_hash: string;
      attempts: number;
    }>(
      `select id, code_hash, attempts from sign_in_codes
       where email_hash = $1 and not used and expires_at > $2
       order by id desc limit 1 for update`,
      [emailHash, now],
    );
    const row = rows[0];
    if (!row) return false;
    // A code issued while the address was allowed stops working once it is not.
    const matches =
      mayReceiveCode(context.signIn, email) &&
      /^\d{6}$/.test(code) &&
      sameText(row.code_hash, keyed(context.secret, emailHash + ':' + code));
    if (!matches) {
      await tx.query(
        'update sign_in_codes set attempts = attempts + 1, used = attempts + 1 >= $2 where id = $1',
        [row.id, maxCodeAttempts],
      );
    }
    return matches;
  };
  const outcome = await write(context, async ({ tx, now }) => {
    if (!(await (/^\d{20}$/.test(code) ? usesBackup : usesCode)(tx, now))) return null;
    // Whoever reads the mailbox is here, so every other code ends and the count starts again.
    await tx.query('delete from sign_in_codes where email_hash = $1', [emailHash]);
    await tx.query('delete from backup_codes where email_hash = $1', [emailHash]);
    // The account row holds the address. It has no username until the person picks one.
    await tx.query(
      `insert into accounts (id, email, email_hash, created_at) values ($1, $2, $3, $4)
       on conflict (email_hash) do nothing`,
      [newId(), email, emailHash, now],
    );
    const account = await tx.query<{ id: string; username: string | null }>(
      'select id, username from accounts where email_hash = $1',
      [emailHash],
    );
    const { id, username } = account.rows[0]!;
    const grant = token();
    const expiresAt = now + limits.codeSeconds;
    await tx.query('insert into grants (token_hash, account_id, expires_at) values ($1, $2, $3)', [
      sha256(grant),
      id,
      expiresAt,
    ]);
    await tx.query('delete from grants where expires_at < $1', [now]);
    const installation = await activeInstallation(tx, id);
    return {
      grant,
      expiresAt,
      account: username ? { username } : null,
      installation: installation ? summary(installation) : null,
    } satisfies SignInGrant;
  });
  if (!outcome) throw fail('code_invalid', 'That code is not valid. Request a new one if needed.');
  return outcome;
}

/**
 * The account a grant signs in to. A grant enrolls once: `requestId` names the enrollment, and a
 * grant already used for another one is refused. Its own retry still works after a lost reply.
 */
async function grantAccount(
  tx: Tx,
  grant: unknown,
  now: number,
  lock = false,
  requestId: string | null = null,
) {
  const value = text(grant, 'a grant');
  const { rows } = await tx.query<{
    account_id: string;
    expires_at: number;
    request_id: string | null;
  }>('select account_id, expires_at, request_id from grants where token_hash = $1', [
    sha256(value),
  ]);
  const row = rows[0];
  if (!row || row.expires_at <= now || (row.request_id !== null && row.request_id !== requestId)) {
    throw fail('grant_expired', 'Sign in again.');
  }
  const account = await tx.query<{ id: string; username: string | null; generation: number }>(
    `select id, username, generation from accounts where id = $1 ${lock ? 'for update' : ''}`,
    [row.account_id],
  );
  if (!account.rows[0]) throw fail('grant_expired', 'Sign in again.');
  return account.rows[0];
}

async function activeInstallation(tx: Tx, accountId: string) {
  const { rows } = await tx.query<InstallationRow>(
    "select * from installations where account_id = $1 and status = 'active'",
    [accountId],
  );
  return rows[0] ?? null;
}

export async function createAccount(context: Context, body: unknown) {
  const input = object(body);
  const username = typeof input.username === 'string' ? input.username.trim().toLowerCase() : '';
  if (!usernamePattern.test(username)) {
    throw fail('username_invalid', 'Use 3 to 20 lowercase letters, digits or underscores.');
  }
  return write(context, async ({ tx, now }) => {
    const account = await grantAccount(tx, input.grant, now, true);
    if (account.username) throw fail('conflict', 'This account already has a username.');
    // A taken answer reveals that a username exists, as a lookup does, so it counts as one.
    await context.limiter.take('lookup', account.id);
    const taken = await tx.query('select 1 from accounts where username = $1', [username]);
    // A held name answers exactly as a live one, so nobody learns that an account was deleted.
    const held = await tx.query(
      'select 1 from username_holds where name_hash = $1 and until > $2',
      [usernameKey(context.secret, username), now],
    );
    if (taken.rowCount || held.rowCount) throw fail('username_taken', 'That username is taken.');
    await tx.query('update accounts set username = $2 where id = $1', [account.id, username]);
    return { username };
  });
}

// --- Enrollment and replacement ----------------------------------------------------------------

export async function enroll(context: Context, body: unknown): Promise<Enrollment> {
  const input = object(body);
  const requestId = uuid(input.requestId, 'requestId');
  const kind = input.kind;
  if (kind !== 'browser' && kind !== 'iphone') {
    throw fail('invalid_request', 'Expected kind browser or iphone.');
  }
  let replace: { installationId: string; generation: number } | null = null;
  if (input.replace !== undefined && input.replace !== null) {
    const named = object(input.replace);
    if (named.acknowledgeReset !== true) {
      throw fail('invalid_request', 'A replacement must acknowledge the reset.');
    }
    if (typeof named.generation !== 'number' || !Number.isSafeInteger(named.generation)) {
      throw fail('invalid_request', 'Expected the current generation.');
    }
    replace = {
      installationId: uuid(named.installationId, 'installationId'),
      generation: named.generation,
    };
  }
  return write(context, async (writer) => {
    const { tx, now } = writer;
    // The account row lock orders every enrollment and replacement for the account.
    const account = await grantAccount(tx, input.grant, now, true, requestId);
    if (!account.username) throw fail('invalid_request', 'Pick a username first.');
    const session = token();
    const repeat = await tx.query<InstallationRow>(
      'select * from installations where account_id = $1 and request_id = $2',
      [account.id, requestId],
    );
    if (repeat.rows[0]) {
      const original = repeat.rows[0];
      if (original.status !== 'active') {
        const current = await activeInstallation(tx, account.id);
        throw new ApiFailure('replacement_stale', 'That installation was replaced.', {
          installation: current ? summary(current) : undefined,
        });
      }
      await tx.query(
        'insert into sessions (token_hash, installation_id, created_at) values ($1, $2, $3)',
        [sha256(session), original.id, now],
      );
      await bindGrant(tx, input.grant, requestId);
      return enrollment(account, original, session, original.generation > 1);
    }
    const current = await activeInstallation(tx, account.id);
    if (current) {
      if (!replace) {
        throw new ApiFailure('installation_active', 'Another installation is active.', {
          installation: summary(current),
        });
      }
      if (replace.installationId !== current.id || replace.generation !== current.generation) {
        throw new ApiFailure('replacement_stale', 'The named installation is not current.', {
          installation: summary(current),
        });
      }
      // Retire first. The partial unique index refuses a second active installation.
      await retire(writer, current.id);
    } else if (replace) {
      throw fail('replacement_stale', 'The named installation is not current.');
    }
    const id = newId();
    const generation = account.generation + 1;
    await tx.query('update accounts set generation = $2 where id = $1', [account.id, generation]);
    const { rows } = await tx.query<InstallationRow>(
      `insert into installations (id, account_id, kind, generation, status, request_id, device_id, enrolled_at)
       values ($1, $2, $3, $4, 'active', $5, $6, $7) returning *`,
      [id, account.id, kind, generation, requestId, cryptoDeviceId(id), now],
    );
    await tx.query(
      'insert into sessions (token_hash, installation_id, created_at) values ($1, $2, $3)',
      [sha256(session), id, now],
    );
    // This grant now belongs to this enrollment, and every other one ends. A code someone else read
    // minutes ago cannot displace the installation that was just set up.
    await bindGrant(tx, input.grant, requestId);
    await dropUnusedGrants(tx, account.id);
    await announceInstallation(writer, account.id);
    return enrollment(account, rows[0]!, session, Boolean(current));
  });
}

/** Ties a sign-in to the one enrollment it was used for. It can only repeat that one. */
async function bindGrant(tx: Tx, grant: unknown, requestId: string) {
  await tx.query('update grants set request_id = $2 where token_hash = $1', [
    sha256(String(grant)),
    requestId,
  ]);
}

/** Ends every sign-in that has not enrolled yet. */
async function dropUnusedGrants(tx: Tx, accountId: string) {
  await tx.query('delete from grants where account_id = $1 and request_id is null', [accountId]);
}

function enrollment(
  account: { id: string; username: string | null },
  row: InstallationRow,
  session: string,
  replaced: boolean,
): Enrollment {
  return {
    session,
    accountId: account.id,
    username: account.username!,
    installation: summary(row),
    cryptoUserId: cryptoUserId(account.id),
    cryptoDeviceId: row.device_id,
    replaced,
  };
}

/** Tells the account and every contact that the installation or identity changed. */
async function announceInstallation(writer: Writer, accountId: string) {
  const userId = cryptoUserId(accountId);
  await writer.change(accountId, 'me');
  await writer.change(accountId, 'keys', userId);
  const peers = await writer.tx.query<{ peer: string }>(
    `select case when low = $1 then high else low end as peer from conversations
     where low = $1 or high = $1`,
    [accountId],
  );
  for (const { peer } of peers.rows) {
    await writer.change(peer, 'contacts');
    await writer.change(peer, 'keys', userId);
  }
}

/**
 * Retires an installation. Everything addressed to it is deleted and never re-addressed: its
 * undelivered envelopes (cleared), queued to-device events, device and one-time keys and the account's
 * cross-signing keys. Every verification involving the account is cleared in both directions.
 *
 * On a replacement or sign-out (`deleting` false) each undelivered message is marked dropped and
 * its sender is told, keeping the deadline it had. That includes one a block already stopped, so a
 * blocked sender sees exactly what anyone else sees. Account deletion removes the conversations
 * instead, so it keeps the earlier clearing.
 */
export async function retire(writer: Writer, installationId: string, deleting = false) {
  const { tx, now } = writer;
  const { rows } = await tx.query<{ account_id: string }>(
    `update installations set status = 'retired', retired_at = $2
     where id = $1 and status = 'active' returning account_id`,
    [installationId, now],
  );
  const accountId = rows[0]?.account_id;
  if (!accountId) return;
  // The payload is dropped and the row cleared so the sender learns the copy is gone.
  const undelivered = deleting
    ? await tx.query<{ id: string; sender_account: string }>(
        `update messages set ciphertext = null, cleared = true, deadline = least(deadline, $2)
         where recipient_installation = $1 and delivered_at is null and not cleared
         returning id, sender_account`,
        [installationId, now],
      )
    : await tx.query<{ id: string; sender_account: string }>(
        `update messages set ciphertext = null, cleared = true, dropped = true
         where recipient_installation = $1 and delivered_at is null and deadline > $2
         returning id, sender_account`,
        [installationId, now],
      );
  for (const message of undelivered.rows) {
    await writer.change(message.sender_account, 'message', message.id);
  }
  writer.purged();
  // Delivered envelopes are never sent again, so the service drops their payload too.
  await tx.query(
    'update messages set ciphertext = null where recipient_installation = $1 and ciphertext is not null',
    [installationId],
  );
  await tx.query('delete from to_device where installation_id = $1', [installationId]);
  await tx.query('delete from to_device_txns where installation_id = $1', [installationId]);
  await tx.query('delete from device_keys where installation_id = $1', [installationId]);
  await tx.query('delete from one_time_keys where installation_id = $1', [installationId]);
  await tx.query('delete from fallback_keys where installation_id = $1', [installationId]);
  await tx.query('delete from cross_signing_keys where account_id = $1', [accountId]);
  await tx.query('delete from endorsements where signer = $1 or target = $1', [accountId]);
  await tx.query(
    `update conversations set low_verified_peer = 0, low_verified_own = 0,
       high_verified_peer = 0, high_verified_own = 0, updated_at = $2
     where low = $1 or high = $1`,
    [accountId, now],
  );
  await announceInstallation(writer, accountId);
}

// --- Sessions ----------------------------------------------------------------------------------

export async function authenticate(context: Context, header: string | undefined): Promise<Caller> {
  const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header ?? '');
  if (!match) throw fail('unauthenticated', 'Sign in first.');
  const { rows } = await context.db.query<{
    installation_id: string;
    account_id: string | null;
    generation: number | null;
    status: string | null;
  }>(
    `select s.installation_id, i.account_id, i.generation, i.status
     from sessions s left join installations i on i.id = s.installation_id
     where s.token_hash = $1`,
    [sha256(match[1]!)],
  );
  const row = rows[0];
  if (!row) throw fail('unauthenticated', 'Sign in first.');
  if (row.status !== 'active' || !row.account_id) {
    throw fail('installation_retired', 'This installation was replaced or signed out.');
  }
  return {
    accountId: row.account_id,
    installationId: row.installation_id,
    generation: row.generation!,
    userId: cryptoUserId(row.account_id),
    deviceId: cryptoDeviceId(row.installation_id),
  };
}

// --- Rollback check ----------------------------------------------------------------------------

/** Runs remembered per installation. Older runs are forgotten first. */
const keptRuns = 32;

/**
 * Applies the `stateHeader` of one authenticated call. A run the service has not seen that reports
 * a counter below the installation's highest is a restored older copy of the browser storage. The
 * installation is retired as a replacement would retire it, so the account needs a fresh identity,
 * keeps no history and its contacts must verify again. A run already seen may report lower values
 * when an earlier request arrives late, so those only raise the marks. A run that passes also names
 * the earlier page loads of its profile. They count as seen from then on.
 */
export async function checkState(
  context: Context,
  caller: Caller,
  header: string | string[] | undefined,
) {
  if (header === undefined) return;
  const match = typeof header === 'string' ? stateHeaderPattern.exec(header) : null;
  if (!match)
    throw fail('invalid_request', 'Expected the state header as run:crypto:app[:earlier].');
  const [run, crypto, app] = [match[1]!, match[2]!, match[3]!];
  const earlier = match[4]?.split(',') ?? [];
  const { rows } = await context.db.query<{ settled: boolean }>(
    `select (r.run_id is not null and i.state_crypto >= $3::bigint and i.state_app >= $4::bigint)
       as settled
     from installations i
     left join installation_runs r on r.installation_id = i.id and r.run_id = $2
     where i.id = $1`,
    [caller.installationId, run, crypto, app],
  );
  if (rows[0]?.settled) return;
  const outcome = await write(context, async (writer) => {
    const { tx } = writer;
    // The same lock as sign-out and replacement, so a retirement never races either.
    await tx.query('select 1 from accounts where id = $1 for update', [caller.accountId]);
    const current = await tx.query<{ status: string; lower: boolean; known: boolean }>(
      `select i.status,
         (i.state_crypto > $3::bigint or i.state_app > $4::bigint) as lower,
         exists (select 1 from installation_runs r where r.installation_id = i.id and r.run_id = $2)
           as known
       from installations i where i.id = $1 for update`,
      [caller.installationId, run, crypto, app],
    );
    const row = current.rows[0];
    if (!row || row.status !== 'active') return 'retired' as const;
    if (!row.known && row.lower) {
      await retire(writer, caller.installationId);
      await dropUnusedGrants(tx, caller.accountId);
      return 'rolled_back' as const;
    }
    await tx.query(
      `update installations set state_crypto = greatest(state_crypto, $2::bigint),
         state_app = greatest(state_app, $3::bigint) where id = $1`,
      [caller.installationId, crypto, app],
    );
    if (!row.known) {
      // Oldest first, so this run is forgotten last.
      await tx.query(
        `insert into installation_runs (installation_id, run_id)
         select $1, named.run from unnest($2::uuid[]) with ordinality as named (run, place)
         order by named.place
         on conflict (installation_id, run_id) do nothing`,
        [caller.installationId, [...earlier, run]],
      );
      await tx.query(
        `delete from installation_runs where installation_id = $1 and id not in (
           select id from installation_runs where installation_id = $1 order by id desc limit $2)`,
        [caller.installationId, keptRuns],
      );
    }
    return 'ok' as const;
  });
  if (outcome === 'rolled_back') {
    throw fail(
      'state_rolled_back',
      'This browser’s storage is older than what it reported before. The installation was retired.',
    );
  }
  if (outcome === 'retired') {
    throw fail('installation_retired', 'This installation was replaced or signed out.');
  }
}

/** Inside a transaction pass its `tx`: a second pool connection there can stall every request. */
export async function me(
  context: Context,
  caller: Caller,
  db: Pick<Db | Tx, 'query'> = context.db,
): Promise<Me> {
  const { rows } = await db.query<InstallationRow & { username: string; read_indicators: boolean }>(
    `select i.*, a.username, a.read_indicators from installations i
     join accounts a on a.id = i.account_id where i.id = $1`,
    [caller.installationId],
  );
  const row = rows[0];
  if (!row || row.status !== 'active') {
    throw fail('installation_retired', 'This installation was replaced or signed out.');
  }
  return {
    accountId: caller.accountId,
    username: row.username,
    readIndicators: row.read_indicators,
    installation: summary(row),
    cryptoUserId: caller.userId,
    cryptoDeviceId: caller.deviceId,
    serverTime: context.clock.now(),
  };
}

export async function setPreferences(context: Context, caller: Caller, body: unknown) {
  const value = object(body).readIndicators;
  if (typeof value !== 'boolean') throw fail('invalid_request', 'Expected readIndicators.');
  await writeAs(context, caller, async (writer) => {
    const { rowCount } = await writer.tx.query(
      `update accounts set read_indicators = $2, read_indicators_changed_at = $3
       where id = $1 and read_indicators <> $2`,
      [caller.accountId, value, writer.now],
    );
    if (rowCount) await writer.change(caller.accountId, 'me');
  });
  return me(context, caller);
}

export async function logout(context: Context, caller: Caller) {
  await writeAs(context, caller, async (writer) => {
    await writer.tx.query('select 1 from accounts where id = $1 for update', [caller.accountId]);
    await retire(writer, caller.installationId);
    await dropUnusedGrants(writer.tx, caller.accountId);
  });
}

/**
 * Deletes the account and everything the service holds about it: installations, sessions,
 * grants, keys, queued to-device events it sent, contacts with their verification flags, every
 * message to or from it, its sign-in codes, its sync log and reports about it. Reports it made
 * name no reporter and stay until the retention period ends.
 */
export async function deleteAccount(context: Context, caller: Caller) {
  const email = await writeAs(context, caller, async (writer) => {
    const { tx } = writer;
    const account = await tx.query<{ email: string; email_hash: string; username: string | null }>(
      'select email, email_hash, username from accounts where id = $1 for update',
      [caller.accountId],
    );
    // Held for everyone, the person deleting included. Only a keyed hash and the end are kept.
    const username = account.rows[0]?.username;
    if (username) {
      await tx.query(
        `insert into username_holds (name_hash, until) values ($1, $2)
         on conflict (name_hash) do update set until = greatest(username_holds.until, excluded.until)`,
        [usernameKey(context.secret, username), writer.now + usernameHoldSeconds],
      );
    }
    // Earlier key notices about the account in anyone's sync log. Retiring below adds one fresh
    // notice per contact so their crypto clients forget its devices.
    await tx.query("delete from changes where kind = 'keys' and ref = $1", [caller.userId]);
    await retire(writer, caller.installationId, true);
    const peers = await tx.query<{ peer: string }>(
      `select case when low = $1 then high else low end as peer from conversations
       where low = $1 or high = $1`,
      [caller.accountId],
    );
    // Each contact learns that the conversation is gone. Their app removes it on the next sync.
    for (const { peer } of peers.rows) await writer.change(peer, 'contacts');
    // Sessions have no foreign key. Without them a deleted session is simply unknown.
    await tx.query(
      'delete from sessions where installation_id in (select id from installations where account_id = $1)',
      [caller.accountId],
    );
    await tx.query('delete from to_device where event ->> $1 = $2', ['sender', caller.userId]);
    for (const table of ['sign_in_codes', 'backup_codes'])
      await tx.query(`delete from ${table} where email_hash = $1`, [account.rows[0]?.email_hash]);
    await tx.query('delete from reports where reported_account = $1', [caller.accountId]);
    // No sync log keeps a reference to the deleted conversations or messages.
    await tx.query(
      `delete from changes where ref in (
         select id::text from conversations where low = $1 or high = $1
         union all
         select id::text from messages where sender_account = $1 or recipient_account = $1)`,
      [caller.accountId],
    );
    // Cascades remove installations, grants, conversations, messages and keys.
    await tx.query('delete from accounts where id = $1', [caller.accountId]);
    // Last, because the changes above add rows for the account.
    await tx.query('delete from changes where account_id = $1', [caller.accountId]);
    return account.rows[0]?.email ?? null;
  });
  if (email) forgetMail(context, (message) => message.to === email);
}
