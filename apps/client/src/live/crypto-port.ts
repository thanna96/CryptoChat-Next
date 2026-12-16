import type { CryptoRequestKind, SyncCrypto } from '@cryptochat/contracts/live';

/**
 * The boundary between the live client and the crypto SDK. The session store depends only on
 * these types. A platform adapter in `src/platform` implements them. Nothing here may fall back
 * to readable text or invent a protocol: an unsupported platform throws `CryptoUnavailable`.
 */

export class CryptoUnavailable extends Error {}

export type CryptoRefusal =
  /** The contact's identity is unknown or not verified by this installation. */
  | 'not_verified'
  /** The contact's identity changed after it was verified. A fresh verification is needed. */
  | 'changed'
  /** The verified contact has a device their identity did not sign. Sends stay held. */
  | 'unsigned_device'
  /** Verification needs exactly one device for the contact. */
  | 'device_count'
  /** The room key has not arrived yet. Keep the envelope and retry after the next sync. */
  | 'missing_key'
  /** The envelope is malformed, altered, from the wrong sender or from an unverified device. */
  | 'undecryptable'
  /** The same key material arrived under a different message ID or with different bytes. */
  | 'replayed'
  /** The store is already open in this page, or the session was closed. */
  | 'store_busy'
  /** The store was opened in this page and can only be deleted after a reload. */
  | 'reload_required';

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
  send: CryptoSend;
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
   * Encrypts text for a verified contact and returns the opaque ciphertext for the service.
   * Rejects when the contact is unverified or changed.
   */
  encrypt(roomId: string, peerUserId: string, text: string): Promise<unknown>;
  /**
   * Decrypts an envelope from a contact. Rejects on tampering, replay or an unknown session.
   * `messageId` and `acceptedAt` must be the service values so a repeat of the same envelope
   * is recognized as the same event.
   */
  decrypt(envelope: {
    roomId: string;
    senderUserId: string;
    messageId: string;
    acceptedAt: number;
    ciphertext: unknown;
  }): Promise<string>;
  close(): Promise<void>;
};
