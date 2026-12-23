// Messages, receipts and expiry. Rules follow proofs/postgres/expiry.md (seven-day read rule):
// every access path clears what is due in the same transaction, so access never depends on the
// periodic sweep having run.
import {
  limits,
  type Accepted,
  type MessageStatus,
  type MessageUpdate,
  type ReadResult,
} from '@cryptochat/contracts/live';
import type { Caller } from './accounts.ts';
import { boundary, one } from './contacts.ts';
import { sha256, write, writeAs, type Context, type Writer } from './context.ts';
import type { Db } from './db.ts';
import { fail, object, uuid } from './http.ts';

export type MessageRow = {
  id: string;
  seq: number;
  conversation_id: string;
  sender_account: string;
  recipient_account: string;
  recipient_installation: string | null;
  ciphertext: unknown;
  ciphertext_hash: string;
  accepted_at: number;
  deadline: number;
  fetched_at: number | null;
  delivered_at: number | null;
  read_at: number | null;
  show_read: boolean;
  cleared: boolean;
  dropped: boolean;
};

/** Records are deleted once no copy may outlive them. */
const horizon = limits.unreadSeconds + limits.readSeconds;

/**
 * A record keeps its message ID from being accepted again. So the database's clock has to agree
 * before a record goes or an old ID counts as new. On a hosted service it runs on another machine,
 * and a wrong clock on one of the two then changes neither.
 */
const databaseTime = 'floor(extract(epoch from now()))';

/** Clears every row at or past its deadline and deletes records past the horizon. */
export async function clearDue(writer: Writer) {
  const { tx, now, offset } = writer;
  const due = await tx.query<{ id: string; sender_account: string; recipient_account: string }>(
    `update messages set ciphertext = null, cleared = true
     where not cleared and deadline <= $1
     returning id, sender_account, recipient_account`,
    [now],
  );
  for (const row of due.rows) {
    await writer.change(row.sender_account, 'message', row.id);
    await writer.change(row.recipient_account, 'message', row.id);
  }
  const gone = await tx.query<{ id: string }>(
    `delete from messages where accepted_at + $2 <= least($1::bigint, ${databaseTime} + $3::int) returning id`,
    [now, horizon, offset],
  );
  // The sync log names messages by ID, and an ID holds its send time. It goes with the record.
  if (gone.rowCount) {
    await tx.query(
      "delete from changes where kind in ('message', 'envelope') and ref = any($1::text[])",
      [gone.rows.map((row) => row.id)],
    );
  }
  if (due.rowCount || gone.rowCount) writer.purged();
}

export async function sweep(context: Context) {
  await write(context, clearDue);
}

/** The shortest time between two rewrites, in seconds. */
export const rewriteSeconds = 600;
/** How long a rewrite may wait for its lock. Every request that comes after it waits as well. */
export const rewriteLockMs = 1_000;

/**
 * PostgreSQL leaves deleted rows in the table files. Autovacuum may never reach a small table, on
 * a database that suspends when idle it loses the counts it goes by, and a plain vacuum frees the
 * space without overwriting it. So a sweep after a purge rewrites the tables that hold content,
 * message IDs or addresses. A rewrite locks its table. That takes milliseconds at the size of an
 * invited beta. Measure it again before registration opens.
 *
 * Another session, such as a dump or an open console, can get in the way. If it holds a table, the
 * rewrite gives up quickly and the next sweep tries again. If it could still see the deleted rows,
 * PostgreSQL keeps them and says so, and a later sweep rewrites once more.
 */
export async function rewritePurged(context: Context) {
  const now = context.clock.now();
  const { purged } = context;
  if (!purged.pending || Math.abs(now - purged.rewrittenAt) < rewriteSeconds) return;
  purged.pending = false;
  try {
    const kept = await rewrite(context.db);
    purged.rewrittenAt = now;
    if (kept) purged.pending = true;
  } catch (error) {
    purged.pending = true;
    throw error;
  }
}

/** Rewrites the tables and returns whether PostgreSQL may have kept deleted rows in them. */
async function rewrite(db: Db): Promise<boolean> {
  const client = await db.connect();
  const details: string[] = [];
  const heard = (notice: { detail?: string | undefined }) => {
    if (notice.detail) details.push(notice.detail);
  };
  client.on('notice', heard);
  let failure: Error | undefined;
  try {
    await client.query(`set lock_timeout = ${rewriteLockMs}`);
    // One report a table. Its detail starts with the number of deleted rows it could not remove.
    await client.query('vacuum (full, verbose) messages, changes, accounts');
    await client.query('reset lock_timeout');
    return details.length < 3 || details.some((detail) => !/^0\D/.test(detail));
  } catch (error) {
    failure = error as Error;
    throw error;
  } finally {
    client.off('notice', heard);
    // After a failure the session may keep the short timeout, so the pool drops it.
    client.release(failure);
  }
}

/** Whole seconds encoded in a version 7 UUID. */
export function uuid7Seconds(id: string): number | null {
  if (id[14] !== '7' || !/[89ab]/.test(id[19] ?? '')) return null;
  const ms = parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return Math.floor(ms / 1000);
}

export function statusOf(row: MessageRow): MessageStatus {
  if (row.dropped) return 'dropped';
  if (row.read_at !== null && row.show_read) return 'read';
  if (row.delivered_at !== null) return 'delivered';
  return 'sent';
}

export function updateFor(row: MessageRow, me: string): MessageUpdate {
  const update: MessageUpdate = {
    messageId: row.id,
    conversationId: row.conversation_id,
    deadline: row.deadline,
    cleared: row.cleared,
  };
  if (row.sender_account === me) update.status = statusOf(row);
  return update;
}

export async function send(
  context: Context,
  caller: Caller,
  conversationParam: string,
  messageParam: string,
  body: unknown,
): Promise<Accepted> {
  const conversationId = uuid(conversationParam, 'conversation');
  const messageId = uuid(messageParam, 'message ID');
  const attempt = uuid7Seconds(messageId);
  if (attempt === null) throw fail('invalid_request', 'The message ID must be a version 7 UUID.');
  const input = object(body);
  if (input.ciphertext === undefined || input.ciphertext === null) {
    throw fail('invalid_request', 'Expected ciphertext.');
  }
  const serialized = JSON.stringify(input.ciphertext);
  if (Buffer.byteLength(serialized) > limits.ciphertextBytes) {
    throw fail('too_large', 'The message is too large.');
  }
  const hash = sha256(serialized);
  return writeAs(context, caller, async (writer) => {
    const { tx, now } = writer;
    await clearDue(writer);
    const existing = async () => {
      const { rows } = await tx.query<MessageRow>(
        'select * from messages where id = $1 for update',
        [messageId],
      );
      return rows[0];
    };
    const repeat = (row: MessageRow): Accepted => {
      if (
        row.sender_account !== caller.accountId ||
        row.conversation_id !== conversationId ||
        row.ciphertext_hash !== hash
      ) {
        throw fail('conflict', 'A different message already uses this ID.');
      }
      if (row.cleared || row.deadline <= now) throw fail('expired', 'The message has expired.');
      return { messageId, acceptedAt: row.accepted_at, deadline: row.deadline };
    };
    const found = await existing();
    if (found) return repeat(found);
    // From five minutes before the attempt time until 24 hours 5 minutes after it, so automatic
    // retries during the client's full 24 hours are never refused for being late.
    const { rows } = await tx.query<{ gone: boolean }>(
      `select $1::bigint + $2::int <= ${databaseTime} + $3::int as gone`,
      [attempt, horizon, writer.offset],
    );
    if (
      now < attempt - limits.skewSeconds ||
      now > attempt + limits.acceptSeconds ||
      rows[0]!.gone
    ) {
      throw fail('expired', 'The message is outside its acceptance window.');
    }
    const { row, contact } = await one(tx, caller.accountId, conversationId, true);
    if (contact.myBlocked) throw fail('blocked', 'Unblock the contact first.');
    // A send queued before either side's latest block never arrives after an unblock.
    if (attempt < boundary(row))
      throw fail('expired', 'The message is outside its acceptance window.');
    if (!contact.canMessage) {
      throw fail('not_verified', 'Accept and verify each other before messaging.');
    }
    const recipient = await tx.query<{ id: string }>(
      "select id from installations where account_id = $1 and status = 'active'",
      [row.peer_id],
    );
    const recipientInstallation = recipient.rows[0]?.id;
    if (!recipientInstallation) throw fail('not_verified', 'The contact has no installation.');
    const seq = await writer.seq();
    const deadline = now + limits.unreadSeconds;
    const inserted = await tx.query(
      `insert into messages (id, seq, conversation_id, sender_account, recipient_account,
         recipient_installation, ciphertext, ciphertext_hash, accepted_at, deadline)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (id) do nothing`,
      [
        messageId,
        seq,
        conversationId,
        caller.accountId,
        row.peer_id,
        recipientInstallation,
        serialized,
        hash,
        now,
        deadline,
      ],
    );
    if (!inserted.rowCount) return repeat((await existing())!);
    await writer.change(row.peer_id, 'envelope', messageId);
    // The sender's installations learn the acceptance through sync too, so a lost reply is
    // reconciled without depending on a resubmission.
    await writer.change(caller.accountId, 'message', messageId);
    return { messageId, acceptedAt: now, deadline };
  });
}

async function recipientRow(writer: Writer, caller: Caller, messageParam: string) {
  const messageId = uuid(messageParam, 'message ID');
  await clearDue(writer);
  // Only the installation the envelope was addressed to. A later installation never counts.
  const { rows } = await writer.tx.query<MessageRow>(
    'select * from messages where id = $1 and recipient_installation = $2 for update',
    [messageId, caller.installationId],
  );
  if (!rows[0]) throw fail('not_found', 'No such message.');
  return rows[0];
}

export async function delivered(context: Context, caller: Caller, messageParam: string) {
  await writeAs(context, caller, async (writer) => {
    const row = await recipientRow(writer, caller, messageParam);
    if (row.cleared || row.delivered_at !== null) return;
    await writer.tx.query(
      'update messages set delivered_at = $2, fetched_at = coalesce(fetched_at, $2) where id = $1',
      [row.id, writer.now],
    );
    await writer.change(row.sender_account, 'message', row.id);
  });
}

export async function read(
  context: Context,
  caller: Caller,
  messageParam: string,
  body: unknown,
): Promise<ReadResult> {
  const value = object(body).readAt;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw fail('invalid_request', 'Expected readAt in seconds.');
  }
  return writeAs(context, caller, async (writer) => {
    const { tx, now } = writer;
    const row = await recipientRow(writer, caller, messageParam);
    if (value > now + limits.skewSeconds) {
      throw fail('invalid_request', 'readAt is too far ahead of the service clock.');
    }
    if (row.fetched_at === null) throw fail('conflict', 'The message was not fetched yet.');
    // Clamp a slightly fast device clock to now, and a read before the fetch to the fetch.
    const readAt = Math.max(Math.min(Math.floor(value), now), row.fetched_at);
    const unreadLimit = row.accepted_at + limits.unreadSeconds;
    const notify = async () => {
      await writer.change(row.sender_account, 'message', row.id);
      await writer.change(row.recipient_account, 'message', row.id);
    };

    if (row.cleared) {
      // A late report of a read from before the unread limit can still move the shared
      // deadline, but it never restores access, copies or an indicator.
      if (row.read_at === null && readAt < unreadLimit && row.deadline === unreadLimit) {
        const deadline = readAt + limits.readSeconds;
        await tx.query('update messages set read_at = $2, deadline = $3 where id = $1', [
          row.id,
          readAt,
          deadline,
        ]);
        await notify();
        return { outcome: 'expired', deadline };
      }
      return { outcome: 'expired', deadline: row.deadline };
    }
    if (row.read_at !== null && readAt >= row.read_at) {
      return { outcome: 'kept', deadline: row.deadline };
    }
    // The earliest read sets the deadline to read time plus the read lifetime.
    const deadline = readAt + limits.readSeconds;
    const account = await tx.query<{
      read_indicators: boolean;
      read_indicators_changed_at: number | null;
    }>('select read_indicators, read_indicators_changed_at from accounts where id = $1', [
      caller.accountId,
    ]);
    const prefs = account.rows[0]!;
    // Indicators must have stayed on from more than the skew margin before the read.
    const showing =
      prefs.read_indicators &&
      (prefs.read_indicators_changed_at === null ||
        prefs.read_indicators_changed_at < readAt - limits.skewSeconds);
    const show = row.read_at === null ? showing : row.show_read && showing;
    const expired = deadline <= now;
    // A read implies delivery, so a read that overtakes a lost or delayed delivery receipt still
    // shows the sender "Delivered" when the read itself is hidden.
    await tx.query(
      `update messages set read_at = $2, deadline = $3, show_read = $4,
         delivered_at = coalesce(delivered_at, $6),
         cleared = cleared or $5, ciphertext = case when $5 then null else ciphertext end
       where id = $1`,
      [row.id, readAt, deadline, show, expired, now],
    );
    await notify();
    return { outcome: expired ? 'expired' : 'recorded', deadline };
  });
}
