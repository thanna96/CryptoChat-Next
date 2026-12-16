// Pure helpers for the web crypto adapter. No SDK, browser or network access, so they run
// under `npm test`. Nothing here decides trust: the SDK does.

export type RequestKind =
  | 'keys_upload'
  | 'keys_query'
  | 'keys_claim'
  | 'signatures_upload'
  | 'signing_keys_upload'
  | 'to_device';

const kinds: Record<string, RequestKind> = {
  KeysUpload: 'keys_upload',
  KeysQuery: 'keys_query',
  KeysClaim: 'keys_claim',
  SignatureUpload: 'signatures_upload',
  ToDevice: 'to_device',
};

/**
 * Maps an SDK `RequestType` name to the service route. Room messages and key backup are not
 * part of the local build, so they are refused rather than sent somewhere unexpected.
 */
export function requestKind(typeName: string | undefined): RequestKind {
  const kind = typeName === undefined ? undefined : kinds[typeName];
  if (!kind) throw new Error('Unsupported crypto request type ' + String(typeName));
  return kind;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A stable Matrix event ID for a service message ID, so a repeat is the same event. */
export function eventIdFor(messageId: string): string {
  if (!uuid.test(messageId)) throw new Error('Message ID is not a lowercase UUID');
  return '$' + messageId;
}

/** Decodes unpadded or padded standard base64, as Matrix uses for Megolm ciphertext. */
export function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error('Not base64');
  const bare = text.replace(/=+$/, '');
  const padded = bare + '='.repeat((4 - (bare.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/**
 * The message index of a Megolm version 3 message: version byte, then field 1 (tag 0x08) as a
 * varint. See the Megolm section of the Olm specification.
 */
export function megolmIndex(ciphertext: string): number {
  const bytes = fromBase64(ciphertext);
  if (bytes[0] !== 3) throw new Error('Not a Megolm version 3 message');
  if (bytes[1] !== 0x08) throw new Error('Message index field missing');
  let index = 0;
  for (let at = 2, shift = 0; at < bytes.length && at < 8; at += 1, shift += 7) {
    const byte = bytes[at] as number;
    index += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return index;
  }
  throw new Error('Message index truncated');
}

export type MegolmContent = {
  algorithm: 'm.megolm.v1.aes-sha2';
  ciphertext: string;
  session_id: string;
  sender_key?: string;
  device_id?: string;
};

/** Checks the shape of room event content before it reaches the SDK. */
export function megolmContent(value: unknown): MegolmContent {
  const content = value as Partial<MegolmContent> | null;
  if (
    typeof content !== 'object' ||
    content === null ||
    Array.isArray(content) ||
    content.algorithm !== 'm.megolm.v1.aes-sha2' ||
    typeof content.ciphertext !== 'string' ||
    typeof content.session_id !== 'string' ||
    content.session_id.length === 0
  ) {
    throw new Error('Not Megolm event content');
  }
  return content as MegolmContent;
}

/** The key under which the replay record remembers one sender's session and message index. */
export function materialKey(sender: string, content: MegolmContent): string {
  return [sender, content.session_id, megolmIndex(content.ciphertext)].join('|');
}

export type SeenRecord = { key: string; messageId: string; digest: string };

/**
 * The adapter's replay rule. The SDK decrypts a replayed Megolm event without error, so the
 * adapter remembers each sender, session and message index it accepted. The same envelope again
 * (same message ID and bytes) is allowed. Anything else at that index is refused.
 */
export function replayDecision(
  prior: SeenRecord | undefined,
  next: { messageId: string; digest: string },
): 'new' | 'repeat' | 'replayed' {
  if (!prior) return 'new';
  if (prior.messageId === next.messageId && prior.digest === next.digest) return 'repeat';
  return 'replayed';
}

/** A canonical serialization so the same content always hashes to the same digest. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}'
    );
  }
  return JSON.stringify(value);
}

export type VerificationState =
  'requested' | 'ready' | 'comparing' | 'waiting' | 'done' | 'cancelled';

export type VerificationSnapshot = {
  requestCancelled: boolean;
  requestReady: boolean;
  requestDone: boolean;
  sas?: { cancelled: boolean; done: boolean; presentable: boolean; weConfirmed: boolean };
};

/** The port state for what the SDK reports about one request and its SAS flow. */
export function verificationState(s: VerificationSnapshot): VerificationState {
  if (s.requestCancelled || s.sas?.cancelled) return 'cancelled';
  if (s.sas?.done || s.requestDone) return 'done';
  if (s.sas?.presentable) return s.sas.weConfirmed ? 'waiting' : 'comparing';
  if (s.sas?.weConfirmed) return 'waiting';
  if (s.requestReady || s.sas) return 'ready';
  return 'requested';
}

/** The IndexedDB databases that hold one installation's crypto state. */
export function storeDatabases(storeName: string): string[] {
  return [
    storeName + '::matrix-sdk-crypto',
    storeName + '::matrix-sdk-crypto-meta',
    storeName + '::cryptochat-replay',
  ];
}

/** Adds or removes a name from the list of stores waiting for deletion. */
export function pendingList(raw: string | null, add?: string, remove?: string): string[] {
  let list: string[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter((item) => typeof item === 'string');
  } catch {
    list = [];
  }
  if (add && !list.includes(add)) list.push(add);
  if (remove) list = list.filter((item) => item !== remove);
  return list;
}
