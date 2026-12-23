// The crypto relay. It stores and forwards what the SDK produces and never signs, verifies or
// decides trust. Semantics follow proofs/verification/relay.mjs, kept in PostgreSQL.
import type { Caller } from './accounts.ts';
import { reachable } from './contacts.ts';
import {
  accountOfUser,
  rateLimited,
  toDeviceQueuePerSender,
  toDeviceQueueTotal,
  requireActive,
  toDeviceTxnSeconds,
  writeAs,
  type Context,
  type Writer,
} from './context.ts';
import type { Tx } from './db.ts';
import { fail, object } from './http.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const entries = (value: unknown): [string, unknown][] =>
  isObject(value) ? Object.entries(value) : [];
const keyIdOf = (key: unknown) =>
  Object.keys(isObject(key) && isObject(key.keys) ? key.keys : {})[0];
const algorithmOf = (keyId: string) => keyId.split(':')[0] ?? keyId;

export function cryptoBody(body: unknown): Json {
  const value = object(body).body;
  if (!isObject(value)) throw fail('invalid_request', 'Expected { body } with a JSON object.');
  return value;
}

/** Tells the account and its accepted contacts that this user's keys changed. */
async function announce(writer: Writer, caller: Caller) {
  const peers = await reachable(writer.tx, caller.accountId);
  for (const account of peers) await writer.change(account, 'keys', caller.userId);
}

/** The current installation of an account, if it is reachable for the caller. */
async function currentDevice(tx: Tx, accountId: string) {
  const { rows } = await tx.query<{ id: string; device_id: string }>(
    "select id, device_id from installations where account_id = $1 and status = 'active'",
    [accountId],
  );
  return rows[0] ?? null;
}

export async function oneTimeKeyCounts(tx: Tx | Context['db'], installationId: string) {
  const { rows } = await tx.query<{ algorithm: string; count: number }>(
    'select algorithm, count(*)::int as count from one_time_keys where installation_id = $1 group by algorithm',
    [installationId],
  );
  const counts: Record<string, number> = { signed_curve25519: 0 };
  for (const row of rows) counts[row.algorithm] = row.count;
  return counts;
}

export async function unusedFallbackKeyTypes(tx: Tx | Context['db'], installationId: string) {
  const { rows } = await tx.query<{ algorithm: string }>(
    'select distinct algorithm from fallback_keys where installation_id = $1 and not used order by algorithm',
    [installationId],
  );
  return rows.map((row) => row.algorithm);
}

export async function keysUpload(context: Context, caller: Caller, input: unknown) {
  const body = cryptoBody(input);
  return writeAs(context, caller, async (writer) => {
    const { tx } = writer;
    if (body.device_keys !== undefined) {
      const keys = body.device_keys;
      if (!isObject(keys) || keys.user_id !== caller.userId || keys.device_id !== caller.deviceId) {
        throw fail('forbidden', 'Device keys must describe the uploading device.');
      }
      await tx.query(
        `insert into device_keys (installation_id, body) values ($1, $2)
         on conflict (installation_id) do update set body = excluded.body`,
        [caller.installationId, keys],
      );
      await announce(writer, caller);
    }
    for (const [keyId, key] of entries(body.one_time_keys)) {
      await tx.query(
        `insert into one_time_keys (installation_id, key_id, algorithm, body) values ($1, $2, $3, $4)
         on conflict do nothing`,
        [caller.installationId, keyId, algorithmOf(keyId), key],
      );
    }
    const fallback = entries(body.fallback_keys);
    for (const [keyId, key] of fallback) {
      // A new fallback key replaces the earlier one of the same algorithm.
      await tx.query('delete from fallback_keys where installation_id = $1 and algorithm = $2', [
        caller.installationId,
        algorithmOf(keyId),
      ]);
      await tx.query(
        'insert into fallback_keys (installation_id, key_id, algorithm, body) values ($1, $2, $3, $4)',
        [caller.installationId, keyId, algorithmOf(keyId), key],
      );
    }
    return { one_time_key_counts: await oneTimeKeyCounts(tx, caller.installationId) };
  });
}

export async function signingKeysUpload(context: Context, caller: Caller, input: unknown) {
  const body = cryptoBody(input);
  return writeAs(context, caller, async (writer) => {
    for (const kind of ['master_key', 'self_signing_key', 'user_signing_key'] as const) {
      const key = body[kind];
      if (key === undefined) continue;
      if (!isObject(key) || key.user_id !== caller.userId) {
        throw fail('forbidden', 'Signing keys must be the uploader’s own.');
      }
      await writer.tx.query(
        `insert into cross_signing_keys (account_id, kind, body) values ($1, $2, $3)
         on conflict (account_id, kind) do update set body = excluded.body`,
        [caller.accountId, kind, key],
      );
    }
    await announce(writer, caller);
    return {};
  });
}

export async function signaturesUpload(context: Context, caller: Caller, input: unknown) {
  const body = cryptoBody(input);
  return writeAs(context, caller, async (writer) => {
    const { tx } = writer;
    const allowed = await reachable(tx, caller.accountId);
    const failures: Json = {};
    for (const [target, keys] of entries(body)) {
      const targetAccount = accountOfUser(target);
      if (!targetAccount || !allowed.has(targetAccount)) {
        failures[target] = { errcode: 'M_FORBIDDEN' };
        continue;
      }
      for (const [keyId, signed] of entries(keys)) {
        const signatures = isObject(signed) && isObject(signed.signatures) ? signed.signatures : {};
        const mine = isObject(signatures[caller.userId]) ? signatures[caller.userId] : {};
        if (targetAccount === caller.accountId) {
          // A signature on one's own device or cross-signing key is merged into it.
          const device = await tx.query(
            `update device_keys set body = jsonb_set(body, array['signatures', $2::text],
               coalesce(body->'signatures'->$2, '{}'::jsonb) || $3::jsonb, true)
             where installation_id = $1 and body->>'device_id' = $4`,
            [caller.installationId, caller.userId, mine, keyId],
          );
          if (!device.rowCount) {
            await tx.query(
              `update cross_signing_keys set body = jsonb_set(
                 jsonb_set(body, '{signatures}', coalesce(body->'signatures', '{}'::jsonb), true),
                 array['signatures', $2::text],
                 coalesce(body->'signatures'->$2, '{}'::jsonb) || $3::jsonb, true)
               where account_id = $1 and kind in ('master_key', 'self_signing_key')
                 and body->'keys' ? ('ed25519:' || $4)`,
              [caller.accountId, caller.userId, mine, keyId],
            );
          }
        } else {
          // Another user's endorsement of a master key is only returned to the signer.
          const master = await tx.query<{ body: Json }>(
            "select body from cross_signing_keys where account_id = $1 and kind = 'master_key'",
            [targetAccount],
          );
          if (keyIdOf(master.rows[0]?.body) !== 'ed25519:' + keyId) continue;
          await tx.query(
            `insert into endorsements (signer, target, key_id, signatures) values ($1, $2, $3, $4)
             on conflict (signer, target, key_id) do update set signatures = excluded.signatures`,
            [caller.accountId, targetAccount, keyId, mine],
          );
        }
        await writer.change(caller.accountId, 'keys', target);
        if (targetAccount === caller.accountId) await announce(writer, caller);
      }
    }
    return { failures };
  });
}

export async function keysQuery(context: Context, caller: Caller, input: unknown) {
  const body = cryptoBody(input);
  const tx = await context.db.connect();
  try {
    await requireActive(tx, caller);
    const allowed = await reachable(tx, caller.accountId);
    const response = {
      device_keys: {} as Json,
      master_keys: {} as Json,
      self_signing_keys: {} as Json,
      user_signing_keys: {} as Json,
      failures: {} as Json,
    };
    for (const [user] of entries(body.device_keys)) {
      const account = accountOfUser(user);
      if (!account) continue;
      // The SDK asks again and again for a person the answer leaves out. A deleted account, a
      // stranger and an ID nobody has all look like a person without devices.
      response.device_keys[user] = {};
      if (!allowed.has(account)) continue;
      // Only the current installation is ever listed.
      const devices = await tx.query<{ body: Json }>(
        `select d.body from device_keys d join installations i on i.id = d.installation_id
         where i.account_id = $1 and i.status = 'active'`,
        [account],
      );
      response.device_keys[user] = Object.fromEntries(
        devices.rows.map((row) => [String(row.body.device_id), row.body]),
      );
      const cross = await tx.query<{ kind: string; body: Json }>(
        'select kind, body from cross_signing_keys where account_id = $1',
        [account],
      );
      const keys = new Map(cross.rows.map((row) => [row.kind, row.body]));
      const master = keys.get('master_key');
      if (!master) continue;
      const keyId = (keyIdOf(master) ?? '').slice('ed25519:'.length);
      const endorsed = await tx.query<{ signatures: Json }>(
        'select signatures from endorsements where signer = $1 and target = $2 and key_id = $3',
        [caller.accountId, account, keyId],
      );
      if (endorsed.rows[0] && account !== caller.accountId) {
        const signatures = isObject(master.signatures) ? { ...master.signatures } : {};
        const existing = isObject(signatures[caller.userId]) ? signatures[caller.userId] : {};
        signatures[caller.userId] = { ...(existing as Json), ...endorsed.rows[0].signatures };
        master.signatures = signatures;
      }
      response.master_keys[user] = master;
      const selfSigning = keys.get('self_signing_key');
      if (selfSigning) response.self_signing_keys[user] = selfSigning;
      const userSigning = keys.get('user_signing_key');
      if (userSigning && account === caller.accountId)
        response.user_signing_keys[user] = userSigning;
    }
    return response;
  } finally {
    tx.release();
  }
}

export async function keysClaim(context: Context, caller: Caller, input: unknown) {
  const body = cryptoBody(input);
  return writeAs(context, caller, async (writer) => {
    const { tx } = writer;
    const allowed = await reachable(tx, caller.accountId);
    const claimed: Record<string, Json> = {};
    for (const [user, wanted] of entries(body.one_time_keys)) {
      const account = accountOfUser(user);
      if (!account || !allowed.has(account)) continue;
      // The same for every contact, blocked or not, so the answer never shows a block.
      if (account !== caller.accountId) {
        await context.limiter.take('claimPair', caller.accountId + '>' + account);
      }
      const current = await currentDevice(tx, account);
      for (const [device, algorithm] of entries(wanted)) {
        if (!current || device !== current.device_id) continue;
        const kind = typeof algorithm === 'string' ? algorithm : 'signed_curve25519';
        // Exactly once: the row is deleted under a lock that concurrent claims skip.
        const one = await tx.query<{ key_id: string; body: unknown }>(
          `delete from one_time_keys where (installation_id, key_id) = (
             select installation_id, key_id from one_time_keys
             where installation_id = $1 and algorithm = $2
             order by key_id limit 1 for update skip locked)
           returning key_id, body`,
          [current.id, kind],
        );
        let entry = one.rows[0];
        if (entry) {
          await writer.change(account, 'otk');
        } else {
          const fallback = await tx.query<{ key_id: string; body: unknown }>(
            `update fallback_keys set used = true
             where installation_id = $1 and algorithm = $2 returning key_id, body`,
            [current.id, kind],
          );
          entry = fallback.rows[0];
          if (entry) await writer.change(account, 'otk');
        }
        if (!entry) continue;
        claimed[user] ??= {};
        claimed[user][device] = { [entry.key_id]: entry.body };
      }
    }
    return { one_time_keys: claimed, failures: {} };
  });
}

export async function sendToDevice(
  context: Context,
  caller: Caller,
  eventType: string,
  txnId: string,
  input: unknown,
) {
  const body = cryptoBody(input);
  if (!eventType || eventType.length > 255 || !txnId || txnId.length > 255) {
    throw fail('invalid_request', 'Expected an event type and transaction ID.');
  }
  await context.limiter.take('toDevice', caller.accountId);
  await writeAs(context, caller, async (writer) => {
    const { tx, now } = writer;
    await tx.query('delete from to_device_txns where installation_id = $1 and created_at < $2', [
      caller.installationId,
      now - toDeviceTxnSeconds,
    ]);
    const fresh = await tx.query(
      `insert into to_device_txns (installation_id, txn_id, created_at) values ($1, $2, $3)
       on conflict do nothing`,
      [caller.installationId, eventType + '|' + txnId, now],
    );
    if (!fresh.rowCount) return;
    const allowed = await reachable(tx, caller.accountId);
    // A person who blocked the caller gets nothing from them, such as verification prompts.
    // The caller's answer stays the same, so the block does not show.
    const blockers = await tx.query<{ peer: string }>(
      `select case when low = $1 then high else low end as peer from conversations
       where (low = $1 and high_blocked) or (high = $1 and low_blocked)`,
      [caller.accountId],
    );
    for (const { peer } of blockers.rows) allowed.delete(peer);
    for (const [user, targets] of entries(body.messages)) {
      const account = accountOfUser(user);
      if (!account || !allowed.has(account)) continue;
      const current = await currentDevice(tx, account);
      if (!current) continue;
      for (const [device, content] of entries(targets)) {
        if (device !== '*' && device !== current.device_id) continue;
        // A full queue refuses the whole request, so nothing is lost: the sender's client keeps
        // the request and sends it again after the recipient has caught up.
        const queued = await tx.query<{ mine: number; total: number }>(
          `select count(*) filter (where event ->> 'sender' = $2)::int as mine, count(*)::int as total
           from to_device where installation_id = $1`,
          [current.id, caller.userId],
        );
        const { mine, total } = queued.rows[0]!;
        if (mine >= toDeviceQueuePerSender || total >= toDeviceQueueTotal) throw rateLimited(60);
        const seq = await writer.seq();
        await tx.query('insert into to_device (seq, installation_id, event) values ($1, $2, $3)', [
          seq,
          current.id,
          { sender: caller.userId, type: eventType, content },
        ]);
        await writer.change(account, 'to_device');
      }
    }
  });
  return {};
}
