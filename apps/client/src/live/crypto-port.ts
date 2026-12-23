import type { CryptoRequestKind, SyncCrypto } from '@cryptochat/contracts/live';

/**
 * The boundary between the live client and the crypto SDK. The session store depends only on
 * these types. A platform adapter in `src/platform` implements them. Nothing here may fall back
 * to readable text or invent a protocol: an unsupported platform throws `CryptoUnavailable`.
 */

export class CryptoUnavailable extends Error {}

export type CryptoRefusal =
  /**
   * The contact's identity is unknown or not verified by this installation. A received envelope is
   * untouched: keep it and retry after the contact was verified.
   */
  | 'not_verified'
  /** The contact's identity changed after it was verified. A fresh verification is needed. */
  | 'changed'
  /** The verified contact has a device their identity did not sign. Sends stay held. */
  | 'unsigned_device'
  /** Verification needs exactly one device for the contact. */
  | 'device_count'
  /**
   * The sender's verified installation keys are not known yet, so the SDK was not asked to
   * decrypt. Keep the envelope and retry after the next sync.
   */
  | 'missing_key'
  /** The envelope is malformed, altered, from the wrong sender or from an unverified device. */
  | 'undecryptable'
  /** This Olm message was already decrypted under a different message ID. */
  | 'replayed'
  /** The store is already open in this page, or the session was closed. */
  | 'store_busy'
  /** The store was opened in this page and can only be deleted after a reload. */
  | 'reload_required'
  /**
   * The SDK's store is older than the adapter's own records: it was about to repeat a message key
   * or decrypt a message again. Nothing left the browser. The session is closed for good and the
   * installation must be replaced.
   */
  | 'rolled_back';

/** A refusal by the adapter. `message` never contains readable message text. */
export class CryptoRefused extends Error {
  readonly code: CryptoRefusal;
  constructor(code: CryptoRefusal, message: string) {
    super(message);
    this.name = 'CryptoRefused';
    this.code = code;
  }
}

/** Sends one SDK request to the service and resolves with the Matrix response body. */
export type CryptoSend = (
  kind: CryptoRequestKind,
  body: unknown,
  route?: { eventType: string; txnId: string },
) => Promise<unknown>;

export type OpenOptions = {
  userId: string;
  deviceId: string;
  /** One persistent store per installation. A replacement uses a new name. */
  storeName: string;
  /** 32 bytes under which the SDK encrypts that store. It never leaves the browser. */
  storeKey: Uint8Array;
  send: CryptoSend;
  /**
   * Called with the store's crypto state counter before the SDK opens the store or sends
   * anything. Reject to keep the store closed, for example when the service says the counter is
   * older than one it saw before.
   */
  checkState?: (generation: number) => Promise<void>;
};

export type CryptoPort = {
  open(options: OpenOptions): Promise<CryptoSession>;
  /** Removes the persistent store of a retired installation. */
  destroy(storeName: string): Promise<void>;
};

export type PeerIdentity = {
  /** The SDK has identity keys for this person. */
  known: boolean;
  /** This installation verified the person's current identity. */
  verified: boolean;
  /** The identity changed after it was verified. Sends stay held until a fresh verification. */
  changed: boolean;
};

export type VerificationState =
  | 'requested'
  | 'ready'
  /** Both sides show `emoji` and `decimals`. Waiting for this person's answer. */
  | 'comparing'
  /** This person confirmed. Waiting for the other. */
  | 'waiting'
  | 'done'
  | 'cancelled';

export type Verification = {
  readonly id: string;
  readonly peerUserId: string;
  /** The other person started it. */
  readonly incoming: boolean;
  readonly state: VerificationState;
  readonly emoji?: { symbol: string; description: string }[];
  readonly decimals?: [number, number, number];
  /** SDK cancel code once cancelled, for example `m.mismatched_sas` or `m.user`. */
  readonly cancelCode?: string;
  /** Accepts an incoming request and starts the comparison. */
  accept(): Promise<void>;
  confirmMatch(): Promise<void>;
  reportMismatch(): Promise<void>;
  cancel(): Promise<void>;
  /** Calls back after every state change. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
};

export type CryptoSession = {
  /** Applies one sync response, then sends every request the SDK has queued. */
  receiveSync(crypto: SyncCrypto): Promise<void>;
  /** Refreshes keys for these people and reports how the SDK sees one of them. */
  peer(userId: string): Promise<PeerIdentity>;
  /** Starts a verification with a contact. */
  requestVerification(userId: string): Promise<Verification>;
  /** Calls back for each incoming verification request. Returns an unsubscribe function. */
  onVerification(listener: (verification: Verification) => void): () => void;
  /**
   * Encrypts text for a verified contact's single installation and returns the opaque ciphertext
   * for the service. The ciphertext is bound to `roomId` and `messageId`. Each call advances the
   * SDK's ratchet, so encrypt a message once and keep the result for every retry. Rejects when the
   * contact is unverified or changed. `messageId` is required: the adapter refuses a call without
   * it at run time. The type leaves it optional only so test doubles may wrap `encrypt`.
   */
  encrypt(roomId: string, peerUserId: string, text: string, messageId?: string): Promise<unknown>;
  /**
   * Decrypts an envelope from a contact, once. The SDK deletes the message key as it decrypts, so
   * a second call for the same ciphertext is refused: store the text before anything else.
   * Rejects on tampering, a replay or a message bound to another conversation or message ID.
   */
  decrypt(envelope: {
    roomId: string;
    senderUserId: string;
    messageId: string;
    acceptedAt: number;
    ciphertext: unknown;
  }): Promise<string>;
  /**
   * The crypto state counter, advanced and committed after every encryption and decryption.
   * Report it to the service on every call.
   */
  generation(): number;
  close(): Promise<void>;
};
