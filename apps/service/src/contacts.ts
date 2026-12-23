import { usernamePattern, type Contact, type ReportReason } from '@cryptochat/contracts/live';
import type { Caller } from './accounts.ts';
import {
  cryptoUserId,
  declineHoldSeconds,
  newId,
  roomId,
  writeAs,
  type Context,
  type Writer,
} from './context.ts';
import type { Tx } from './db.ts';
import { fail, object, uuid } from './http.ts';

type Row = {
  id: string;
  low: string;
  high: string;
  status: 'pending' | 'accepted';
  requester: string;
  low_blocked: boolean;
  high_blocked: boolean;
  low_verified_peer: number;
  low_verified_own: number;
  high_verified_peer: number;
  high_verified_own: number;
  updated_at: number;
  low_cleared_at: number | null;
  high_cleared_at: number | null;
  low_reported_at: number | null;
  high_reported_at: number | null;
  peer_id: string;
  peer_username: string;
  peer_generation: number;
  my_generation: number;
};

const select = `
  select c.*, p.id as peer_id, p.username as peer_username,
    coalesce(pi.generation, 0) as peer_generation,
    coalesce(mi.generation, 0) as my_generation
  from conversations c
  join accounts p on p.id = case when c.low = $1 then c.high else c.low end
  left join installations pi on pi.account_id = p.id and pi.status = 'active'
  left join installations mi on mi.account_id = $1 and mi.status = 'active'
  where (c.low = $1 or c.high = $1) and p.username is not null`;

export type ContactView = Contact & { peerId: string; myBlocked: boolean; peerBlocked: boolean };

export function view(row: Row, me: string): ContactView {
  const low = row.low === me;
  const myBlocked = low ? row.low_blocked : row.high_blocked;
  const peerBlocked = low ? row.high_blocked : row.low_blocked;
  const myPeer = low ? row.low_verified_peer : row.high_verified_peer;
  const myOwn = low ? row.low_verified_own : row.high_verified_own;
  const theirPeer = low ? row.high_verified_peer : row.low_verified_peer;
  const theirOwn = low ? row.high_verified_own : row.low_verified_own;
  const clearedAt = low ? row.low_cleared_at : row.high_cleared_at;
  const peerGeneration = row.peer_generation;
  const myGeneration = row.my_generation;
  const present = peerGeneration > 0 && myGeneration > 0;
  const iVerified = present && myPeer === peerGeneration && myOwn === myGeneration;
  const theyVerified = present && theirPeer === myGeneration && theirOwn === peerGeneration;
  const state = myBlocked
    ? 'blocked'
    : row.status === 'accepted'
      ? 'accepted'
      : row.requester === me
        ? 'outgoing'
        : 'incoming';
  const contact: ContactView = {
    conversationId: row.id,
    roomId: roomId(row.id),
    username: row.peer_username,
    cryptoUserId: cryptoUserId(row.peer_id),
    state,
    peerGeneration,
    iVerified,
    theyVerified,
    canMessage:
      row.status === 'accepted' && !myBlocked && !peerBlocked && iVerified && theyVerified,
    updatedAt: row.updated_at,
    peerId: row.peer_id,
    myBlocked,
    peerBlocked,
  };
  // Only my own boundary. Whether and when the other person blocked me is never shown.
  if (clearedAt !== null) contact.clearedAt = clearedAt;
  return contact;
}

/** Neither side keeps anything attempted before its latest block. */
export function boundary(row: { low_cleared_at: number | null; high_cleared_at: number | null }) {
  return Math.max(row.low_cleared_at ?? 0, row.high_cleared_at ?? 0);
}

export const publicContact = (contact: ContactView): Contact => {
  const { peerId, myBlocked, peerBlocked, ...rest } = contact;
  void peerId;
  void myBlocked;
  void peerBlocked;
  return rest;
};

export async function list(tx: Tx | Context['db'], me: string): Promise<ContactView[]> {
  const { rows } = await tx.query<Row>(select + ' order by c.updated_at desc, c.id', [me]);
  return rows.map((row) => view(row, me));
}

export async function one(tx: Tx, me: string, conversationId: string, lock = false) {
  const { rows } = await tx.query<Row>(select + ` and c.id = $2 ${lock ? 'for update of c' : ''}`, [
    me,
    conversationId,
  ]);
  if (!rows[0]) throw fail('not_found', 'No such contact.');
  return { row: rows[0], contact: view(rows[0], me) };
}

/** Accepted contacts and the caller's own account: the only accounts crypto calls may reach. */
export async function reachable(tx: Tx, me: string): Promise<Set<string>> {
  const { rows } = await tx.query<{ peer: string }>(
    `select case when low = $1 then high else low end as peer from conversations
     where (low = $1 or high = $1) and status = 'accepted'`,
    [me],
  );
  return new Set([me, ...rows.map((row) => row.peer)]);
}

export function normalizeUsername(value: unknown) {
  const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!usernamePattern.test(username)) throw fail('username_invalid', 'That is not a username.');
  return username;
}

export async function lookup(context: Context, caller: Caller, username: string) {
  await context.limiter.take('lookup', caller.accountId);
  const name = normalizeUsername(username);
  const { rows } = await context.db.query<{ username: string }>(
    'select username from accounts where username = $1',
    [name],
  );
  if (!rows[0]) throw fail('not_found', 'No one has that username.');
  return { username: rows[0].username };
}

async function touch(writer: Writer, row: { id: string; low: string; high: string }) {
  await writer.tx.query('update conversations set updated_at = $2 where id = $1', [
    row.id,
    writer.now,
  ]);
  await writer.change(row.low, 'contacts', row.id);
  await writer.change(row.high, 'contacts', row.id);
}

/** After acceptance each side's crypto client needs the other's keys. */
async function introduce(writer: Writer, row: { low: string; high: string }) {
  await writer.change(row.low, 'keys', cryptoUserId(row.high));
  await writer.change(row.high, 'keys', cryptoUserId(row.low));
}

export async function request(context: Context, caller: Caller, body: unknown) {
  const name = normalizeUsername(object(body).username);
  await context.limiter.take('request', caller.accountId);
  // The answer tells whether the username exists, so it counts as a lookup too.
  await context.limiter.take('lookup', caller.accountId);
  return writeAs(context, caller, async (writer) => {
    const { tx, now } = writer;
    const peer = await tx.query<{ id: string }>('select id from accounts where username = $1', [
      name,
    ]);
    const peerId = peer.rows[0]?.id;
    if (!peerId) throw fail('not_found', 'No one has that username.');
    if (peerId === caller.accountId) throw fail('invalid_request', 'That is your own username.');
    await context.limiter.take('requestPair', caller.accountId + '>' + peerId);
    const [low, high] = [caller.accountId, peerId].sort() as [string, string];
    const before = await tx.query('select 1 from conversations where low = $1 and high = $2', [
      low,
      high,
    ]);
    if (!before.rowCount) {
      // After a decline, only the other person can start again. A decline of a blocked request
      // holds without end. One answer for both, so neither reason shows.
      const held = await tx.query(
        'select 1 from request_holds where requester = $1 and target = $2 and (until is null or until > $3)',
        [caller.accountId, peerId, now],
      );
      if (held.rowCount) {
        throw fail('forbidden', 'You cannot send this person a request now.');
      }
      // Asking someone who was held from asking you lifts that hold.
      await tx.query('delete from request_holds where requester = $1 and target = $2', [
        peerId,
        caller.accountId,
      ]);
    }
    const inserted = await tx.query<{ id: string }>(
      `insert into conversations (id, low, high, status, requester, updated_at)
       values ($1, $2, $3, 'pending', $4, $5) on conflict (low, high) do nothing returning id`,
      [newId(), low, high, caller.accountId, now],
    );
    const existing = await tx.query<{ id: string }>(
      'select id from conversations where low = $1 and high = $2',
      [low, high],
    );
    const id = existing.rows[0]!.id;
    const { row, contact } = await one(tx, caller.accountId, id, true);
    if (inserted.rowCount) {
      await touch(writer, row);
    } else if (row.status === 'pending' && row.requester === peerId && !contact.peerBlocked) {
      // A request crossing one from the other person accepts it.
      await tx.query("update conversations set status = 'accepted' where id = $1", [id]);
      await touch(writer, row);
      await introduce(writer, row);
    }
    return publicContact((await one(tx, caller.accountId, id)).contact);
  });
}

export type Action = 'accept' | 'decline' | 'cancel' | 'block' | 'unblock';

export async function act(
  context: Context,
  caller: Caller,
  conversationId: string,
  action: Action,
) {
  const id = uuid(conversationId, 'conversation');
  return writeAs(context, caller, async (writer) => {
    const { tx } = writer;
    const { row, contact } = await one(tx, caller.accountId, id, true);
    const side = row.low === caller.accountId ? 'low' : 'high';
    switch (action) {
      case 'accept':
        if (row.status !== 'pending' || row.requester === caller.accountId || contact.myBlocked) {
          throw fail('conflict', 'There is no request to accept.');
        }
        await tx.query("update conversations set status = 'accepted' where id = $1", [id]);
        await touch(writer, row);
        await introduce(writer, row);
        break;
      case 'decline':
      case 'cancel': {
        const mine = row.requester === caller.accountId;
        if (row.status !== 'pending' || (action === 'cancel') !== mine) {
          throw fail('conflict', `There is no request to ${action}.`);
        }
        // The block lives on this row. Cancelling must not clear it, or the blocked person
        // could cancel and ask again. They are not told: the request simply stays pending.
        if (action === 'cancel' && contact.peerBlocked) return null;
        // A decline holds repeat requests for a while. Declining a request one has blocked turns
        // the block into a hold without end, so deleting the request keeps it.
        const blocked = !mine && contact.myBlocked;
        if (action === 'decline' || blocked) {
          await tx.query(
            `insert into request_holds (requester, target, until) values ($1, $2, $3)
             on conflict (requester, target) do update set until =
               case when request_holds.until is null then null else excluded.until end`,
            [
              row.requester,
              mine ? contact.peerId : caller.accountId,
              blocked ? null : writer.now + declineHoldSeconds,
            ],
          );
        }
        await tx.query('delete from request_holds where until is not null and until <= $1', [
          writer.now,
        ]);
        await tx.query('delete from conversations where id = $1', [id]);
        await writer.change(row.low, 'contacts', id);
        await writer.change(row.high, 'contacts', id);
        return null;
      }
      case 'block':
        await tx.query(
          `update conversations set ${side}_blocked = true, ${side}_cleared_at = $2 where id = $1`,
          [id, writer.now],
        );
        await stopQueued(writer, id, caller.accountId);
        await touch(writer, row);
        break;
      case 'unblock':
        // Unblocking restores the contact as it was, including verification for unchanged
        // identities, but never history: the boundary set by the block stays.
        await tx.query(`update conversations set ${side}_blocked = false where id = $1`, [id]);
        await touch(writer, row);
        break;
    }
    return publicContact((await one(tx, caller.accountId, id)).contact);
  });
}

/**
 * A block stops queued delivery in both directions. Undelivered envelopes lose their payload and
 * are never delivered. Only the blocker is told about its own sends: the other person's copies
 * keep their known deadline, so nothing reveals the block.
 */
async function stopQueued(writer: Writer, conversationId: string, blocker: string) {
  const { rows } = await writer.tx.query<{ id: string; sender_account: string }>(
    `update messages set ciphertext = null, cleared = true
     where conversation_id = $1 and delivered_at is null and not cleared
     returning id, sender_account`,
    [conversationId],
  );
  if (rows.length) writer.purged();
  for (const message of rows) {
    if (message.sender_account === blocker) await writer.change(blocker, 'message', message.id);
  }
}

export async function verified(
  context: Context,
  caller: Caller,
  conversationId: string,
  body: unknown,
) {
  const id = uuid(conversationId, 'conversation');
  const peerGeneration = object(body).peerGeneration;
  if (typeof peerGeneration !== 'number' || !Number.isSafeInteger(peerGeneration)) {
    throw fail('invalid_request', 'Expected peerGeneration.');
  }
  return writeAs(context, caller, async (writer) => {
    const { tx } = writer;
    const { row, contact } = await one(tx, caller.accountId, id, true);
    if (row.status !== 'accepted') throw fail('conflict', 'Accept the contact first.');
    if (contact.myBlocked) throw fail('blocked', 'Unblock the contact first.');
    if (peerGeneration < 1 || peerGeneration !== row.peer_generation) {
      throw fail('replacement_stale', 'The contact’s installation changed. Compare again.');
    }
    const side = row.low === caller.accountId ? 'low' : 'high';
    await tx.query(
      `update conversations set ${side}_verified_peer = $2, ${side}_verified_own = $3 where id = $1`,
      [id, peerGeneration, caller.generation],
    );
    await touch(writer, row);
    return publicContact((await one(tx, caller.accountId, id)).contact);
  });
}

const reasons = new Set<ReportReason>(['spam', 'harassment', 'impersonation', 'other']);

/** Reports are deleted this long after they were made. */
export const reportRetentionSeconds = 30 * 86_400;

/** Deletes reports past the retention period. Runs with the periodic sweep. */
export async function purgeReports(context: Context) {
  await context.db.query('delete from reports where created_at <= $1', [
    context.clock.now() - reportRetentionSeconds,
  ]);
}

export async function report(
  context: Context,
  caller: Caller,
  conversationId: string,
  body: unknown,
) {
  const id = uuid(conversationId, 'conversation');
  const reason = object(body).reason;
  if (typeof reason !== 'string' || !reasons.has(reason as ReportReason)) {
    throw fail('invalid_request', 'Expected a report reason.');
  }
  await writeAs(context, caller, async ({ tx, now }) => {
    const { row } = await one(tx, caller.accountId, id, true);
    const side = row.low === caller.accountId ? 'low' : 'high';
    const last = side === 'low' ? row.low_reported_at : row.high_reported_at;
    // One report per person and contact within the retention period. The report row itself
    // never names the reporter.
    if (last !== null && last > now - reportRetentionSeconds) return;
    await tx.query(`update conversations set ${side}_reported_at = $2 where id = $1`, [id, now]);
    await tx.query(
      'insert into reports (reported_account, reason, created_at) values ($1, $2, $3)',
      [row.peer_id, reason, now],
    );
  });
}
