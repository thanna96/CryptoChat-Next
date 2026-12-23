import type { Conversation, Delivery, SampleMessage } from '@cryptochat/contracts';
import {
  limits,
  type Accepted,
  type Contact,
  type Envelope,
  type MessageUpdate,
  type ReadResult,
} from '@cryptochat/contracts/live';
import { wording } from './deployment.ts';
import { uuidv7Time } from './uuid.ts';

/**
 * Pure rules for the live client. Times named `…At`, `deadline` and `until` are whole Unix
 * seconds. Times named `…Ms` are milliseconds. Nothing here performs I/O.
 */

/**
 * `dropped`: the service dropped its copy undelivered because the recipient's installation was
 * replaced or signed out. Final. The sender's copy stays until its deadline and is never resent.
 */
export type OwnStatus = 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'dropped';

/** Why a message of mine stopped. Each has its own next step for the person. */
export type SendFailure =
  /** Automatic retries ran for 24 hours from the original attempt. */
  | 'window'
  /** The browser could not store the message or its ciphertext, so nothing was submitted. */
  | 'storage'
  /** Encryption failed for a reason other than a lost connection. */
  | 'encryption'
  /** I blocked the contact. */
  | 'blocked'
  /** The conversation is not verified both ways for the current identities. */
  | 'unverified'
  /** The service no longer accepts this message ID. */
  | 'expired'
  /** The service refused the message for another reason. */
  | 'refused'
  /** A confirmed retry could not reach the service to check what it holds. */
  | 'offline';

export type LocalMessage = {
  id: string;
  conversationId: string;
  from: 'me' | 'contact';
  /** Readable text. Null when a received message could not be decrypted. */
  text: string | null;
  /** Display time in milliseconds: the attempt time for mine, acceptance for theirs. */
  timeMs: number;
  acceptedAt?: number;
  /**
   * When this copy must be gone. Unread, it is the unread limit. The first read replaces it with
   * the read time plus the read lifetime, which can be later. After that it only moves earlier.
   */
  deadline?: number;
  /** The later deadline of the first read has been adopted. No later value is accepted again. */
  extended?: boolean;

  // Sent messages
  status?: OwnStatus;
  /** Opaque ciphertext kept for identical retries. Never re-encrypted for the same ID. */
  ciphertext?: unknown;
  attempts?: number;
  nextAttemptMs?: number;
  /** Automatic retries stopped. A person has to confirm another attempt. */
  needsConfirmation?: boolean;
  /** The stored ciphertext can no longer be accepted. A confirmed retry encrypts again. */
  stale?: boolean;
  /**
   * The ciphertext was handed to the service at least once, so the service may hold this ID even
   * if no reply arrived. It is reconciled under the same ID before anything is sent again.
   */
  submitted?: boolean;
  /** Why it failed, for the person. Unset while it is queued or after it was accepted. */
  failure?: SendFailure;

  // Received messages
  /** Device time of the first display in the active, visible thread. */
  readAt?: number;
  /** `readAt` has not been answered by the service yet. */
  readPending?: boolean;
  /** The delivery receipt was answered by the service. */
  receipted?: boolean;
  /**
   * The sender's keys had not arrived, or the contact has to be verified again first. The
   * envelope's ciphertext is kept so decryption can be retried. Hidden until it decrypts.
   */
  awaitingKey?: unknown;
};

/** Left behind when a copy is removed so a repeated envelope is never restored. */
export type Marker = { until: number; pendingAt?: number };

export const day = 86_400;

export function earlier(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** Device seconds, never behind the highest time already observed. */
export function clockNow(nowMs: number, highWater: number): number {
  return Math.max(Math.floor(nowMs / 1000), highWater);
}

/**
 * The latest time any copy may exist, whatever deadline the service gives: 14 days after its
 * acceptance. The acceptance itself is bounded by the attempt time in the message ID, which the
 * encrypted payload repeats.
 */
export function lastDeadline(message: LocalMessage): number {
  const attemptMs = uuidv7Time(message.id) ?? (message.from === 'me' ? message.timeMs : null);
  const latest =
    attemptMs === null ? Infinity : Math.floor(attemptMs / 1000) + limits.acceptSeconds;
  return Math.min(message.acceptedAt ?? latest, latest) + limits.unreadSeconds + limits.readSeconds;
}

/** The time this copy must be gone. */
export function deadlineOf(message: LocalMessage): number | undefined {
  if (message.deadline !== undefined) return Math.min(message.deadline, lastDeadline(message));
  if (message.from === 'contact' && message.acceptedAt !== undefined)
    return Math.min(message.acceptedAt + limits.unreadSeconds, lastDeadline(message));
  // The service may hold it although no answer arrived, so it gets the same limit.
  if (message.from === 'me' && message.submitted) return lastDeadline(message);
  return undefined;
}

/**
 * Applies a deadline from the service. A later value is accepted exactly once, for the first
 * read. Every other change only moves the deadline earlier.
 */
export function moveDeadline(message: LocalMessage, deadline: number): LocalMessage {
  const current = deadlineOf(message);
  if (current === undefined) return { ...message, deadline };
  if (deadline > current && !message.extended) return { ...message, deadline, extended: true };
  return { ...message, deadline: Math.min(current, deadline) };
}

export function isExpired(message: LocalMessage, now: number): boolean {
  const deadline = deadlineOf(message);
  return deadline !== undefined && now >= deadline;
}

/**
 * A marker outlives every possible copy of the message: the latest deadline the service can
 * set is the last valid read plus the read lifetime. One extra day covers clock differences.
 * It is the replay guard, because the SDK does not reject a repeated envelope by itself.
 */
export function markerFor(message: LocalMessage, now: number): Marker | null {
  const accepted = message.acceptedAt ?? Math.floor(message.timeMs / 1000);
  const until = accepted + limits.unreadSeconds + limits.readSeconds + day;
  if (until <= now) return null;
  const marker: Marker = { until };
  if (message.readPending && message.readAt !== undefined) marker.pendingAt = message.readAt;
  return marker;
}

export type Records = { messages: Record<string, LocalMessage>; markers: Record<string, Marker> };

/**
 * Removes every copy at or past its deadline, keeping a marker with any unsent read time, and
 * drops markers that are no longer needed. Returns null when nothing changed.
 */
export function sweep(records: Records, now: number): (Records & { removed: string[] }) | null {
  const removed: string[] = [];
  const messages = { ...records.messages };
  const markers = { ...records.markers };
  let changed = false;
  for (const message of Object.values(records.messages)) {
    if (!isExpired(message, now)) continue;
    delete messages[message.id];
    removed.push(message.id);
    const marker = markerFor(message, now);
    if (marker) markers[message.id] = marker;
    changed = true;
  }
  for (const [id, marker] of Object.entries(records.markers)) {
    if (now >= marker.until) {
      delete markers[id];
      changed = true;
    }
  }
  return changed ? { messages, markers, removed } : null;
}

export type Admission = 'new' | 'decrypt-again' | 'repeat' | 'refuse';

/** One copy per message ID. Retired, expired and foreign envelopes are refused. */
export function admit(
  existing: LocalMessage | undefined,
  marker: Marker | undefined,
  envelope: Envelope,
  now: number,
): Admission {
  if (marker) return 'refuse';
  if (existing) {
    if (existing.from !== 'contact' || existing.conversationId !== envelope.conversationId)
      return 'refuse';
    return existing.text === null ? 'decrypt-again' : 'repeat';
  }
  if (!Number.isSafeInteger(envelope.acceptedAt) || !Number.isSafeInteger(envelope.deadline))
    return 'refuse';
  if (now >= envelope.deadline || now >= envelope.acceptedAt + limits.unreadSeconds)
    return 'refuse';
  return 'new';
}

export function received(envelope: Envelope, text: string | null): LocalMessage {
  return {
    id: envelope.messageId,
    conversationId: envelope.conversationId,
    from: 'contact',
    text,
    timeMs: envelope.acceptedAt * 1000,
    acceptedAt: envelope.acceptedAt,
    deadline: Math.min(envelope.deadline, envelope.acceptedAt + limits.unreadSeconds),
  };
}

const rank: Record<OwnStatus, number> = {
  failed: 0,
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  dropped: 4,
};

/** Applies a later status without ever moving backwards. */
export function advanceStatus(current: OwnStatus | undefined, next: OwnStatus): OwnStatus {
  if (!current) return next;
  return rank[next] > rank[current] ? next : current;
}

export function applyAccepted(message: LocalMessage, accepted: Accepted): LocalMessage {
  return {
    ...message,
    status: advanceStatus(message.status === 'failed' ? 'queued' : message.status, 'sent'),
    acceptedAt: accepted.acceptedAt,
    deadline: message.extended ? earlier(message.deadline, accepted.deadline) : accepted.deadline,
    needsConfirmation: false,
    nextAttemptMs: undefined,
    failure: undefined,
    stale: undefined,
  };
}

/** Returns the updated copy, or null when it must be removed now. */
export function applyUpdate(
  message: LocalMessage,
  update: MessageUpdate,
  now: number,
): LocalMessage | null {
  let next: LocalMessage;
  if (update.cleared) {
    // The service copy is gone. A copy this device displayed before the unread limit keeps its
    // own read lifetime if that is later. Nothing is ever extended past the current deadline.
    const own =
      message.from === 'contact' &&
      message.readAt !== undefined &&
      message.acceptedAt !== undefined &&
      message.readAt < message.acceptedAt + limits.unreadSeconds
        ? message.readAt + limits.readSeconds
        : undefined;
    const target = Math.max(update.deadline, own ?? update.deadline);
    next = { ...message, deadline: Math.min(deadlineOf(message) ?? target, target) };
  } else {
    next = moveDeadline(message, update.deadline);
  }
  if (message.from === 'me' && update.status) {
    // The service holds this ID: a lost acknowledgement is reconciled here, before any retry.
    next.status = advanceStatus(
      message.status === 'failed' ? 'queued' : message.status,
      update.status,
    );
    next.needsConfirmation = false;
    next.nextAttemptMs = undefined;
    next.failure = undefined;
    next.stale = undefined;
    // Encrypted for an installation that is gone: nothing is ever sent again under this ID.
    if (next.status === 'dropped') next.ciphertext = undefined;
  }
  return isExpired(next, now) ? null : next;
}

/** A read only counts for a received copy, once, inside its unread window. */
export function canRecordRead(message: LocalMessage, now: number): boolean {
  if (message.from !== 'contact' || message.readAt !== undefined || message.text === null)
    return false;
  if (message.acceptedAt === undefined) return false;
  if (now < message.acceptedAt || now >= message.acceptedAt + limits.unreadSeconds) return false;
  return !isExpired(message, now);
}

export function recordRead(message: LocalMessage, deviceNow: number): LocalMessage {
  // A device clock behind the acceptance time still records a valid read at acceptance.
  const readAt = Math.max(deviceNow, message.acceptedAt ?? deviceNow);
  // The first read replaces the unread limit, even when that is later.
  return moveDeadline({ ...message, readAt, readPending: true }, readAt + limits.readSeconds);
}

/** `expired` means other copies are gone. This copy keeps the returned deadline. */
export function applyReadResult(message: LocalMessage, result: ReadResult): LocalMessage {
  return { ...moveDeadline(message, result.deadline), readPending: false };
}

// ---------------------------------------------------------------------------------------------
// Outbox timing
// ---------------------------------------------------------------------------------------------

/** Backoff between automatic attempts: 1, 2, 4 … seconds, at most one minute. */
export function retryDelayMs(attempts: number, retryAfter?: number): number {
  const backoff = Math.min(60_000, 1000 * 2 ** Math.max(0, attempts - 1));
  return retryAfter ? Math.max(backoff, retryAfter * 1000) : backoff;
}

/**
 * The time automatic retries are measured with: the device clock, never behind the highest
 * service time seen, so a clock set back cannot lengthen the 24 hours.
 */
export function retryClockMs(nowMs: number, highWater: number): number {
  return Math.max(nowMs, highWater * 1000);
}

/** Automatic retries stop `limits.retrySeconds` after the original attempt. */
export function retryWindowOpen(firstAttemptMs: number, nowMs: number): boolean {
  return nowMs - firstAttemptMs < limits.retrySeconds * 1000;
}

/**
 * The service accepts an ID only inside its window from the attempt time. A confirmed retry
 * outside it needs a new ID and fresh encryption.
 */
export function idStillAcceptable(firstAttemptMs: number, nowMs: number): boolean {
  return nowMs - firstAttemptMs < limits.acceptSeconds * 1000;
}

/**
 * Schedules the next automatic attempt, or marks the message for confirmation. `nowMs` is the
 * device clock for scheduling. `windowNowMs` is the clock for the 24-hour rule, never behind the
 * highest service time seen.
 */
export function afterTransientFailure(
  message: LocalMessage,
  nowMs: number,
  retryAfter?: number,
  windowNowMs = nowMs,
): LocalMessage {
  const attempts = (message.attempts ?? 0) + 1;
  const first = message.timeMs;
  const delay = retryDelayMs(attempts, retryAfter);
  if (!retryWindowOpen(first, windowNowMs) || !retryWindowOpen(first, windowNowMs + delay)) {
    return {
      ...message,
      attempts,
      status: 'failed',
      needsConfirmation: true,
      nextAttemptMs: undefined,
      failure: 'window',
    };
  }
  return { ...message, attempts, status: 'queued', nextAttemptMs: nowMs + delay };
}

/** A failed message that only a person can restart. Nothing is retried automatically. */
export function failedFor(
  message: LocalMessage,
  failure: SendFailure,
  stale = message.stale,
): LocalMessage {
  return {
    ...message,
    status: 'failed',
    needsConfirmation: true,
    nextAttemptMs: undefined,
    failure,
    stale,
  };
}

/** The failure reason for a refusal by the service. */
export function failureForCode(code: string): { failure: SendFailure; stale: boolean } {
  if (code === 'blocked') return { failure: 'blocked', stale: false };
  if (code === 'not_verified' || code === 'replacement_stale')
    return { failure: 'unverified', stale: true };
  if (code === 'expired') return { failure: 'expired', stale: true };
  return { failure: 'refused', stale: true };
}

/**
 * Shown under a dropped message of mine. True for a replacement and a sign-out alike, and says
 * nothing a reset verification does not already show. The transcript only shows once both people
 * verified again, so the next step is a new message.
 */
export const droppedText =
  'Their installation was replaced or signed out before this was delivered, so it was dropped. To send it, write it again as a new message.';

/** Shown while the chat is locked, when some of my messages in it were dropped. */
export function droppedSummary(count: number): string {
  const what = count === 1 ? '1 message you sent was' : `${count} messages you sent were`;
  return `${what} not delivered: their installation was replaced or signed out first.`;
}

/** My dropped messages in a conversation that are still before their deadline. */
export function droppedCount(
  messages: Record<string, LocalMessage>,
  conversationId: string,
  now: number,
): number {
  return Object.values(messages).filter(
    (m) =>
      m.conversationId === conversationId &&
      m.from === 'me' &&
      m.status === 'dropped' &&
      !isExpired(m, now),
  ).length;
}

/** What a person can do about a failed message. Never contains message text. */
export function failureText(failure: SendFailure | undefined): string {
  switch (failure) {
    case 'window':
      return 'Not sent within 24 hours. Retry to send it now.';
    case 'storage':
      return 'This browser could not save it, so it was not sent. Retry to try again.';
    case 'encryption':
      return 'It could not be encrypted, so it was not sent. Retry to try again.';
    case 'blocked':
      return 'Not sent because you blocked this contact. Unblock them, then retry.';
    case 'unverified':
      return 'Not sent. Verify each other again, then retry.';
    case 'expired':
      return 'The service no longer accepts this attempt. Retry sends it as a new message.';
    case 'refused':
      return `${wording.Service} refused it. Retry sends it as a new message.`;
    case 'offline':
      return `${wording.Service} did not answer, so nothing was sent. Retry when it is back.`;
    default:
      return 'Not sent. Retry to try again.';
  }
}

// ---------------------------------------------------------------------------------------------
// Sync cursor
// ---------------------------------------------------------------------------------------------

/** Backoff for the sync loop after consecutive failures: 1, 2, 4 … seconds, at most 30. */
export function syncBackoffMs(failures: number): number {
  return failures <= 0 ? 0 : Math.min(30_000, 1000 * 2 ** (failures - 1));
}

/** The query for the next long-poll. A missing cursor asks for the full state. */
export function syncQuery(cursor: string | null): { since: string | null; wait: number } {
  return cursor ? { since: cursor, wait: limits.syncWaitSeconds } : { since: null, wait: 0 };
}

/** A full response replaces the contact list; an incremental one merges by conversation. */
export function mergeContacts(current: Contact[], incoming: Contact[], full: boolean): Contact[] {
  if (full) return [...incoming];
  const byId = new Map(current.map((c) => [c.conversationId, c]));
  for (const contact of incoming) {
    const known = byId.get(contact.conversationId);
    if (!known || contact.updatedAt >= known.updatedAt) byId.set(contact.conversationId, contact);
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------------------------------------
// View model: the shape the existing messenger components already render.
// ---------------------------------------------------------------------------------------------

export type ViewInput = {
  contacts: Contact[];
  messages: Record<string, LocalMessage>;
  drafts: Record<string, string>;
  favorites: Record<string, boolean>;
  /** Conversations whose sends are held until a fresh verification. */
  held: Record<string, boolean>;
  offline: boolean;
  readIndicators: boolean;
  /** The device clock was set back and no answer has said what time it is. Show no text. */
  clockBehind?: boolean;
  now: number;
};

export type LiveView = {
  conversations: Conversation[];
  drafts: Record<string, string>;
  offline: boolean;
  readIndicators: boolean;
  nextId: number;
};

export const undecryptable = 'This message could not be decrypted.';
/** Shown in place of text while the device clock cannot say whether a deadline passed. */
export const clockBehindText = `Hidden until ${wording.service} answers, because this device’s clock is behind.`;

/** A stable, neutral placeholder index: the live build shows no portraits. */
export const noPortrait = -1;

function delivery(message: LocalMessage): Delivery | undefined {
  if (message.from !== 'me') return undefined;
  return message.status;
}

function note(message: LocalMessage): string | undefined {
  if (message.from !== 'me') return undefined;
  if (message.status === 'failed') return failureText(message.failure);
  if (message.status === 'dropped') return droppedText;
  if (message.status === 'queued' && (message.attempts ?? 0) > 0)
    return `Waiting for ${wording.service}. It retries automatically.`;
  return undefined;
}

/**
 * Both people order a conversation by the sender's original attempt time, carried in the message
 * ID, so the two transcripts match and a retried or late delivery does not reorder either one.
 */
export function orderOf(message: LocalMessage): number {
  return uuidv7Time(message.id) ?? message.timeMs;
}

export function chatReady(contact: Contact, held: Record<string, boolean>): boolean {
  return contact.state === 'accepted' && contact.canMessage && !held[contact.conversationId];
}

export function toView(input: ViewInput): LiveView {
  const byConversation = new Map<string, LocalMessage[]>();
  for (const message of Object.values(input.messages)) {
    if (isExpired(message, input.now) || message.awaitingKey !== undefined) continue;
    const list = byConversation.get(message.conversationId) ?? [];
    list.push(message);
    byConversation.set(message.conversationId, list);
  }
  const conversations = input.contacts
    .filter((c) => c.state === 'accepted' || c.state === 'blocked')
    .map((contact): Conversation => {
      const list = (byConversation.get(contact.conversationId) ?? []).sort(
        (a, b) => orderOf(a) - orderOf(b) || a.id.localeCompare(b.id),
      );
      return {
        id: contact.conversationId,
        name: contact.username,
        username: contact.username,
        portrait: noPortrait,
        checked: chatReady(contact, input.held),
        favorite: !!input.favorites[contact.conversationId],
        unread: list.filter((m) => m.from === 'contact' && m.readAt === undefined).length,
        messages: list.map((m): SampleMessage => ({
          id: m.id,
          text: input.clockBehind ? clockBehindText : (m.text ?? undecryptable),
          time: m.timeMs,
          from: m.from,
          delivery: delivery(m),
          note: note(m),
        })),
      };
    })
    .sort((a, b) => (b.messages.at(-1)?.time ?? 0) - (a.messages.at(-1)?.time ?? 0));
  return {
    conversations,
    drafts: input.drafts,
    offline: input.offline,
    readIndicators: input.readIndicators,
    nextId: 0,
  };
}
