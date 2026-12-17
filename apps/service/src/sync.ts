import { limits, type Envelope, type SyncResponse } from '@cryptochat/contracts/live';
import { me, type Caller } from './accounts.ts';
import { list, publicContact } from './contacts.ts';
import { write, type Context } from './context.ts';
import { lockReader, transaction } from './db.ts';
import { fail } from './http.ts';
import { clearDue, updateFor, type MessageRow } from './messages.ts';
import { oneTimeKeyCounts, unusedFallbackKeyTypes } from './relay.ts';

function parseCursor(value: string | null) {
  if (value === null || value === '') return null;
  if (!/^\d{1,15}$/.test(value)) throw fail('invalid_request', 'Expected a cursor from sync.');
  return Number(value);
}

async function assertActive(context: Context, caller: Caller) {
  const { rows } = await context.db.query<{ status: string }>(
    'select status from installations where id = $1',
    [caller.installationId],
  );
  if (rows[0]?.status !== 'active') {
    throw fail('installation_retired', 'This installation was replaced or signed out.');
  }
}

async function pending(context: Context, caller: Caller, since: number) {
  const { rows } = await context.db.query(
    'select 1 from changes where account_id = $1 and seq > $2 limit 1',
    [caller.accountId, since],
  );
  return rows.length > 0;
}

export async function sync(
  context: Context,
  caller: Caller,
  query: URLSearchParams,
  signal: AbortSignal,
): Promise<SyncResponse> {
  const since = parseCursor(query.get('since'));
  const wait = Math.max(0, Math.min(Number(query.get('wait') ?? 0) || 0, limits.syncWaitSeconds));
  // Clear what is due first so no expired envelope is returned.
  await write(context, clearDue);
  if (since !== null && wait > 0) {
    const until = Date.now() + wait * 1000;
    let cut = false;
    let wakeNow = () => {};
    const unregister = context.waiters.poll(caller.installationId, () => {
      cut = true;
      wakeNow();
    });
    try {
      for (;;) {
        let wake = () => {};
        const woken = new Promise<void>((resolve) => {
          wake = resolve;
        });
        wakeNow = wake;
        context.waiters.on(caller.accountId, wake);
        try {
          await assertActive(context, caller);
          if (await pending(context, caller, since)) break;
          const left = until - Date.now();
          if (left <= 0 || signal.aborted || cut) break;
          let timer: NodeJS.Timeout | undefined;
          const onAbort = () => wake();
          signal.addEventListener('abort', onAbort, { once: true });
          await Promise.race([
            woken,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, left);
            }),
          ]);
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        } finally {
          context.waiters.off(caller.accountId, wake);
        }
      }
    } finally {
      unregister();
    }
    await write(context, clearDue);
  }
  await assertActive(context, caller);
  return build(context, caller, since);
}

async function build(context: Context, caller: Caller, since: number | null) {
  return transaction(context.db, async (tx) => {
    await lockReader(tx);
    const now = context.clock.now();
    const last = await tx.query<{ last_value: number; is_called: boolean }>(
      'select last_value, is_called from change_seq',
    );
    const next = last.rows[0]!.is_called ? last.rows[0]!.last_value : 0;
    const status = await tx.query<{ status: string }>(
      'select status from installations where id = $1',
      [caller.installationId],
    );
    if (status.rows[0]?.status !== 'active') {
      throw fail('installation_retired', 'This installation was replaced or signed out.');
    }

    const changes =
      since === null
        ? []
        : (
            await tx.query<{ kind: string; ref: string | null }>(
              'select kind, ref from changes where account_id = $1 and seq > $2 and seq <= $3 order by seq',
              [caller.accountId, since, next],
            )
          ).rows;

    // To-device events repeat until a cursor at or past them is presented.
    if (since !== null) {
      await tx.query('delete from to_device where installation_id = $1 and seq <= $2', [
        caller.installationId,
        since,
      ]);
    }
    const toDevice = await tx.query<{ event: unknown }>(
      'select event from to_device where installation_id = $1 and seq <= $2 order by seq',
      [caller.installationId, next],
    );

    const contacts = await list(tx, caller.accountId);
    let deviceListsChanged: string[];
    if (since === null) {
      deviceListsChanged = [
        caller.userId,
        ...contacts
          .filter((c) => c.state === 'accepted' || c.state === 'blocked')
          .map((c) => c.cryptoUserId),
      ];
    } else {
      deviceListsChanged = [
        ...new Set(changes.filter((c) => c.kind === 'keys' && c.ref).map((c) => c.ref!)),
      ];
    }

    const envelopes =
      since === null
        ? await tx.query<MessageRow>(
            `select * from messages where recipient_installation = $1 and not cleared
               and deadline > $2 and delivered_at is null and seq <= $3 order by seq`,
            [caller.installationId, now, next],
          )
        : await tx.query<MessageRow>(
            `select * from messages where recipient_installation = $1 and not cleared
               and deadline > $2 and seq > $3 and seq <= $4 order by seq`,
            [caller.installationId, now, since, next],
          );
    if (envelopes.rows.length) {
      await tx.query(
        'update messages set fetched_at = $2 where id = any($1::uuid[]) and fetched_at is null',
        [envelopes.rows.map((row) => row.id), now],
      );
    }
    const messages: Envelope[] = envelopes.rows.map((row) => ({
      messageId: row.id,
      conversationId: row.conversation_id,
      ciphertext: row.ciphertext,
      acceptedAt: row.accepted_at,
      deadline: row.deadline,
    }));

    const updated =
      since === null
        ? await tx.query<MessageRow>(
            `select * from messages where sender_account = $1
               or (recipient_installation = $2 and fetched_at is not null)`,
            [caller.accountId, caller.installationId],
          )
        : await tx.query<MessageRow>(
            `select * from messages where id = any($3::uuid[])
               and (sender_account = $1 or recipient_installation = $2)`,
            [
              caller.accountId,
              caller.installationId,
              [...new Set(changes.filter((c) => c.kind === 'message' && c.ref).map((c) => c.ref!))],
            ],
          );

    const response: SyncResponse = {
      next: String(next),
      serverTime: now,
      crypto: {
        toDevice: toDevice.rows.map((row) => row.event),
        deviceListsChanged,
        oneTimeKeyCounts: await oneTimeKeyCounts(tx, caller.installationId),
        unusedFallbackKeyTypes: await unusedFallbackKeyTypes(tx, caller.installationId),
      },
      contacts: contacts.map(publicContact),
      messages,
      updates: updated.rows.map((row) => updateFor(row, caller.accountId)),
    };
    if (since === null || changes.some((c) => c.kind === 'me')) {
      response.me = await me(context, caller);
    }
    return response;
  });
}
