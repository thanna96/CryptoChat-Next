import type { Contact } from '@cryptochat/contracts/live';
import type { LocalMessage } from './model.ts';

/**
 * Conversations whose local history must go now, judged from the full contact list the service
 * just returned:
 *
 * - a blocked contact: blocking clears the blocker's thread and nothing new arrives while it lasts;
 * - a block boundary (`clearedAt`) this installation has not applied yet, for example after a
 *   suspended tab missed both the block and the unblock;
 * - a conversation that is no longer listed: a declined or cancelled request, or a contact who
 *   deleted their account. Their copies are removed here when this installation next syncs.
 *
 * It runs before the envelopes of the same response, so later messages are kept.
 */
export function conversationsToClear(
  previous: Contact[],
  next: Contact[],
  messages: Record<string, LocalMessage>,
  drafts: Record<string, string> = {},
): Set<string> {
  const clear = new Set<string>();
  const before = new Map(previous.map((c) => [c.conversationId, c]));
  const listed = new Set(next.map((c) => c.conversationId));
  for (const contact of next) {
    if (contact.state === 'blocked') clear.add(contact.conversationId);
    if (
      contact.clearedAt !== undefined &&
      before.get(contact.conversationId)?.clearedAt !== contact.clearedAt
    )
      clear.add(contact.conversationId);
  }
  for (const id of before.keys()) if (!listed.has(id)) clear.add(id);
  for (const message of Object.values(messages))
    if (!listed.has(message.conversationId)) clear.add(message.conversationId);
  for (const id of Object.keys(drafts)) if (!listed.has(id)) clear.add(id);
  // Only conversations that still hold something.
  const holding = new Set([
    ...Object.values(messages).map((m) => m.conversationId),
    ...Object.entries(drafts)
      .filter(([, text]) => text !== '')
      .map(([id]) => id),
  ]);
  return new Set([...clear].filter((id) => holding.has(id)));
}
