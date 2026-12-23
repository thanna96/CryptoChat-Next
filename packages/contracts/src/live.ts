/**
 * Wire contract between the live client and the local service.
 *
 * Every path is relative to `/api`. Bodies are JSON. Times are whole Unix seconds on the
 * service clock unless a field says otherwise. The service is the single authority for
 * accounts, the active installation, contacts, delivery and deadlines. It never sees
 * readable message text: `ciphertext` and every `/crypto` body are opaque to it.
 */

export const apiVersion = 1;

export const limits = {
  /** Characters accepted by the composer. */
  text: 2000,
  /** Serialized ciphertext bytes the service accepts for one message. */
  ciphertextBytes: 65_536,
  /** A sign-in code and the grant it yields stay valid for this long. */
  codeSeconds: 600,
  /** A backup code outlasts the day in which an address's codes can be used up. */
  backupCodeSeconds: 86_400,
  /** Unread lifetime from service acceptance. */
  unreadSeconds: 7 * 24 * 3600,
  /** Lifetime after the earliest valid read. No copy outlives 14 days after acceptance. */
  readSeconds: 7 * 24 * 3600,
  /** Automatic retries stop this long after the original attempt. */
  retrySeconds: 24 * 3600,
  /**
   * The service accepts a new message ID from five minutes before its attempt time until this
   * long after: the full retry window plus the tolerated clock skew, so no automatic retry inside
   * the 24 hours is refused for being late. A repeat of an ID it already holds is answered with
   * the original acceptance at any time before the record is cleared.
   */
  acceptSeconds: 24 * 3600 + 300,
  /** Device clocks up to this far ahead are clamped to service time. Further ahead is rejected. */
  skewSeconds: 300,
  /** Longest long-poll the client may ask for. */
  syncWaitSeconds: 25,
} as const;

/** Lowercase letters, digits and underscores, 3 to 20 characters, starting with a letter. */
export const usernamePattern = /^[a-z][a-z0-9_]{2,19}$/;

export type Seconds = number;
/** UUID. */
export type AccountId = string;
/** UUID. A new one is issued for every enrollment, including each replacement. */
export type InstallationId = string;
/** UUID. One per pair of accounts. */
export type ConversationId = string;
/** UUID version 7 chosen by the sender. Its timestamp is the original attempt time. */
export type MessageId = string;

export type ErrorCode =
  | 'invalid_request'
  | 'unauthenticated'
  /** The session belongs to an installation that was replaced, signed out or deleted. */
  | 'installation_retired'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'code_invalid'
  | 'grant_expired'
  | 'username_invalid'
  | 'username_taken'
  /** Enrollment needs an explicit replacement. `installation` describes the current one. */
  | 'installation_active'
  /** The named installation or generation is no longer the current one. */
  | 'replacement_stale'
  /** The conversation is not accepted and mutually verified for the current identities. */
  | 'not_verified'
  | 'blocked'
  /** The message is outside its acceptance window or past its deadline. */
  | 'expired'
  | 'too_large'
  /**
   * The installation reported local state older than it reported before, so its browser storage
   * was restored from an earlier copy. The service retired it. Sign in again for a fresh identity.
   */
  | 'state_rolled_back';

export type ApiError = {
  error: {
    code: ErrorCode;
    message: string;
    retryAfter?: Seconds;
    installation?: InstallationSummary;
  };
};

// ---------------------------------------------------------------------------------------------
// Sign-in, account and installation. No session is needed for these four calls.
// ---------------------------------------------------------------------------------------------

/** What the person set out to do. It words the mail and changes nothing else. */
export type CodePurpose = 'sign-in' | 'sign-up';

/**
 * `POST /auth/code` → 202 `{}` whether or not the address has an account. `purpose` is `sign-in`
 * when absent. Either kind of code signs in an existing account or starts a new one.
 */
export type CodeRequest = { email: string; purpose?: CodePurpose };

/**
 * `POST /auth/verify` → 200 `SignInGrant`. The code is single use. It is the six-digit one, or the
 * 20-digit backup code that is mailed once an address has used up its codes. Spaces are ignored.
 */
export type VerifyRequest = { email: string; code: string };

/**
 * Proof of control of the email address. It can create the account and enroll or replace an
 * installation. It cannot read anything and it never changes the active installation by itself.
 */
export type SignInGrant = {
  grant: string;
  expiresAt: Seconds;
  /** Null until the person picks a username. */
  account: { username: string } | null;
  /** The currently active installation, if any. */
  installation: InstallationSummary | null;
};

/** `POST /account` → 201 `{ username }`. Creates the account for a grant that has none. */
export type CreateAccountRequest = { grant: string; username: string };

export type InstallationKind = 'browser' | 'iphone';

export type InstallationSummary = {
  installationId: InstallationId;
  kind: InstallationKind;
  /** Starts at 1 and advances by one on every enrollment for the account. */
  generation: number;
  enrolledAt: Seconds;
};

/**
 * `POST /installations` → 201 `Enrollment`.
 *
 * With no active installation this enrolls the caller. With one, the service answers 409
 * `installation_active` and changes nothing unless `replace` names the exact current
 * installation and generation and acknowledges the reset. A replacement retires the old
 * installation first, then enrolls the caller with a fresh identity, no history and no
 * contact trust. Repeating a call with the same `requestId` returns the original outcome.
 */
export type EnrollRequest = {
  grant: string;
  /** Client-chosen UUID. Makes a retry after a lost reply safe. */
  requestId: string;
  kind: InstallationKind;
  replace?: { installationId: InstallationId; generation: number; acknowledgeReset: true };
};

export type Enrollment = {
  /** Bearer token for every other call. Bound to this installation only. */
  session: string;
  accountId: AccountId;
  username: string;
  installation: InstallationSummary;
  /** Matrix-format identifiers for the crypto SDK. The client never derives them. */
  cryptoUserId: string;
  cryptoDeviceId: string;
  replaced: boolean;
};

// ---------------------------------------------------------------------------------------------
// Rollback check.
// ---------------------------------------------------------------------------------------------

/**
 * Sent on every authenticated call once the client has read its crypto store's counter, as
 * `<run>:<crypto>:<app>`. `run` is a random UUID for one page load. `crypto` and `app` are
 * counters the client advances, and commits durably, in its crypto store and its app store after
 * every change that a restored older copy must not repeat: an encryption, a decryption, a stored
 * or removed message. A value is sent only after it is committed.
 *
 * The service keeps the highest `crypto` and `app` per installation and the runs it has seen. A
 * run it has not seen yet that reports less than either is a restored older copy: the service
 * retires the installation, exactly as a replacement would, and answers 401 `state_rolled_back`.
 * A lower value from a run it has seen is an earlier request arriving late and changes nothing.
 * Calls without the header are not checked.
 *
 * A page load writes its run into the profile before its first call and adds the earlier runs it
 * finds there, as `<run>:<crypto>:<app>:<earlier>,<earlier>`, until a call is accepted. The service
 * remembers those as seen, so the first call of a tab that closed cannot be mistaken for a restored
 * copy when it arrives late. It takes them only from a run that passed the check. A restored copy
 * starts a run that nobody named, so it is still caught.
 */
export const stateHeader = 'x-cryptochat-state';
export const stateHeaderPattern =
  /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(\d{1,15}):(\d{1,15})(?::((?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12},){0,7}[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))?$/;
/** Earlier runs a page load names at most. The pattern above allows no more. */
export const stateEarlierRuns = 8;

// ---------------------------------------------------------------------------------------------
// Everything below needs `Authorization: Bearer <session>`. A retired installation gets 401
// `installation_retired` on every call, including an open long-poll.
// ---------------------------------------------------------------------------------------------

/** `GET /me` → `Me`. `PUT /me/preferences` with `Preferences` → `Me`. */
export type Me = {
  accountId: AccountId;
  username: string;
  readIndicators: boolean;
  installation: InstallationSummary;
  cryptoUserId: string;
  cryptoDeviceId: string;
  serverTime: Seconds;
};

export type Preferences = { readIndicators: boolean };

/** `POST /logout` → 204. Retires this installation. `DELETE /account` → 204. */

/**
 * `GET /users/:username` → 200 `{ username }` or 404. Exact match only. There is no search,
 * directory or email lookup.
 */
export type UserLookup = { username: string };

export type ContactState =
  /** They asked. I can accept or decline. */
  | 'incoming'
  /** I asked. I can cancel. */
  | 'outgoing'
  | 'accepted'
  /** I blocked them. They are not told. */
  | 'blocked';

export type Contact = {
  conversationId: ConversationId;
  /** Matrix-format room identifier for the crypto SDK. */
  roomId: string;
  username: string;
  cryptoUserId: string;
  state: ContactState;
  /** The peer's current installation generation, or 0 when they have none. */
  peerGeneration: number;
  /** I confirmed the peer's identity at `peerGeneration` and my current generation. */
  iVerified: boolean;
  /** The peer confirmed my current identity. */
  theyVerified: boolean;
  /** Accepted, verified both ways for the current identities, and not blocked by either side. */
  canMessage: boolean;
  updatedAt: Seconds;
  /**
   * When I last blocked this person, on the service clock. Absent if I never did. Every copy in
   * the conversation from before it is gone from my side: when it changes, remove every local
   * message, queued send and draft of the conversation. The other person is never told it.
   */
  clearedAt?: Seconds;
};

/**
 * `GET /contacts` → `Contact[]`.
 * `POST /contacts` with `ContactRequest` → 201 `Contact`. A request crossing one from the other
 * person accepts it.
 * `POST /contacts/:conversationId/accept | decline | cancel | block | unblock` → `Contact`
 * (204 for decline and cancel).
 * `POST /contacts/:conversationId/verified` with `VerifiedRequest` → `Contact`. Records that the
 * caller compared identities with the peer. It is refused if `peerGeneration` is not current.
 * `POST /contacts/:conversationId/report` with `ReportRequest` → 204. The service stores only the
 * reported account, the reason and the time, never the reporter or any message. A repeat by the
 * same person within the retention period adds nothing.
 */
export type ContactRequest = { username: string };
export type VerifiedRequest = { peerGeneration: number };
export type ReportReason = 'spam' | 'harassment' | 'impersonation' | 'other';
/** The whole report. Never add messages, message IDs, screenshots, excerpts or free text. */
export type ReportRequest = { reason: ReportReason };

// ---------------------------------------------------------------------------------------------
// Crypto relay. The service stores and forwards what the SDK produces. It never signs, verifies
// or decides trust. Recipients are limited to the caller's own account and accepted contacts.
// ---------------------------------------------------------------------------------------------

/**
 * `POST /crypto/keys/upload`, `/crypto/keys/query`, `/crypto/keys/claim`,
 * `/crypto/keys/signatures/upload` and `/crypto/keys/device_signing/upload` take
 * `{ body }` holding the Matrix request body and answer with the Matrix response body.
 * `PUT /crypto/sendToDevice/:eventType/:txnId` takes `{ body }` and answers `{}`.
 */
export type CryptoEnvelope = { body: unknown };

export type CryptoRequestKind =
  | 'keys_upload'
  | 'keys_query'
  | 'keys_claim'
  | 'signatures_upload'
  | 'signing_keys_upload'
  | 'to_device';

export type SyncCrypto = {
  /** Matrix to-device events for this installation, oldest first. */
  toDevice: unknown[];
  /** Crypto user IDs whose device or identity keys changed. */
  deviceListsChanged: string[];
  oneTimeKeyCounts: Record<string, number>;
  unusedFallbackKeyTypes: string[];
};

// ---------------------------------------------------------------------------------------------
// Messages. The sender keeps its own copy. The service delivers each envelope to the
// recipient's current installation only and never re-addresses it to a later one.
// ---------------------------------------------------------------------------------------------

/**
 * `PUT /conversations/:conversationId/messages/:messageId` with `SendRequest` → `Accepted`.
 * A retry with identical ciphertext returns the original acceptance. Different bytes for the
 * same ID are a 409 `conflict`.
 */
export type SendRequest = { ciphertext: unknown };

export type Accepted = { messageId: MessageId; acceptedAt: Seconds; deadline: Seconds };

export type Envelope = {
  messageId: MessageId;
  conversationId: ConversationId;
  ciphertext: unknown;
  acceptedAt: Seconds;
  /**
   * The copy must be gone at this time. Unread, it is `acceptedAt + limits.unreadSeconds`. The
   * first read replaces it with `readAt + limits.readSeconds`, which can be later. After that it
   * only moves earlier.
   */
  deadline: Seconds;
};

/** `POST /messages/:messageId/delivered` → 204. Sent by the recipient after decrypting. */

/**
 * `POST /messages/:messageId/read` with `ReadRequest` → `ReadResult`. `readAt` is the device
 * time of the first display in the active conversation. The first read sets the shared deadline
 * to `readAt + limits.readSeconds`. An earlier read reported later moves it earlier. A later
 * read never extends it. `expired` means the other copies are already gone: the reading device
 * keeps its own copy until the returned deadline and nothing is restored elsewhere.
 */
export type ReadRequest = { readAt: Seconds };
export type ReadResult = {
  outcome: 'recorded' | 'kept' | 'expired';
  deadline: Seconds;
};

/**
 * `dropped`: the recipient's installation was replaced or signed out before delivery, so the
 * service dropped its copy (`cleared` is true). The sender's copy keeps `deadline`, which is never
 * moved for this. A message a block stopped is reported dropped only after such a replacement or
 * sign-out, as any other undelivered message is, so the status never reveals the block. Account
 * deletion reports nothing: the conversation goes.
 */
export type MessageStatus = 'sent' | 'delivered' | 'read' | 'dropped';

/** A change to a message the caller sent or received. */
export type MessageUpdate = {
  messageId: MessageId;
  conversationId: ConversationId;
  /** Only for messages the caller sent. `read` appears only while the reader shows indicators. */
  status?: MessageStatus;
  deadline: Seconds;
  /**
   * The service copy is gone and will not be delivered again. Remove the local copy at
   * `deadline`. A device that displayed the message itself before the unread limit keeps it
   * until its own read time plus `limits.readSeconds` if that is later.
   */
  cleared: boolean;
};

/**
 * `GET /sync?since=<cursor>&wait=<seconds>` → `SyncResponse`.
 *
 * Every response holds the full contact list: replace the local list with it, so declined and
 * cancelled requests disappear. Without `since` the response also holds every undelivered
 * envelope. With it the call waits up to `wait` seconds for something new. To-device events and
 * envelopes are repeated until a later call presents a cursor at or past them.
 */
export type SyncResponse = {
  next: string;
  serverTime: Seconds;
  crypto: SyncCrypto;
  contacts: Contact[];
  messages: Envelope[];
  updates: MessageUpdate[];
  /** Present when preferences or the installation changed. */
  me?: Me;
};
