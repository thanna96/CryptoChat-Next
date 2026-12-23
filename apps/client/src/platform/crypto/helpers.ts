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

/** Decodes unpadded or padded standard base64, as Matrix uses for Olm ciphertext. */
export function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error('Not base64');
  const bare = text.replace(/=+$/, '');
  const padded = bare + '='.repeat((4 - (bare.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, '');
}

/**
 * The one Ed25519 key of a published master or self-signing key, or undefined when the object does
 * not hold exactly one key under its own name. With a second key in it, the key two people compared
 * and the key that signs could differ.
 */
export function onlySigningKey(json: string): string | undefined {
  try {
    const entries = Object.entries((JSON.parse(json) as { keys: Record<string, unknown> }).keys);
    const [name, value] = entries[0] ?? [];
    if (entries.length !== 1 || typeof value !== 'string' || !value) return undefined;
    return name === 'ed25519:' + value ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The key names one side of an emoji comparison vouched for in its closing `mac` event, or
 * undefined for any other event. The SDK checks the list but ignores a name it does not know.
 */
export function vouchedKeys(event: unknown): { flowId: string; names: string[] } | undefined {
  const { type, content } = (event ?? {}) as {
    type?: unknown;
    content?: { transaction_id?: unknown; mac?: unknown } | null;
  };
  if (type !== 'm.key.verification.mac' || typeof content?.transaction_id !== 'string') {
    return undefined;
  }
  const mac = typeof content.mac === 'object' && content.mac !== null ? content.mac : {};
  return { flowId: content.transaction_id, names: Object.keys(mac) };
}

/**
 * Whether every closing event seen for a comparison vouched for both the installation and this
 * identity key. The service picks installation IDs, so one that equals the key proves nothing.
 */
export function vouchesFor(
  seen: readonly (readonly string[])[],
  deviceId: string | undefined,
  key: string,
): boolean {
  if (!deviceId || deviceId === key || seen.length === 0) return false;
  return seen.every(
    (names) => names.includes('ed25519:' + deviceId) && names.includes('ed25519:' + key),
  );
}

/** The SDK's Olm algorithm name for to-device encryption. */
export const olmAlgorithm = 'm.olm.v1.curve25519-aes-sha2';
/** The event type of a chat message inside an Olm-encrypted payload. */
export const messageEventType = 'cryptochat.message';

export type OlmMessage = { type: 0 | 1; body: string };
export type OlmContent = {
  algorithm: typeof olmAlgorithm;
  sender_key: string;
  ciphertext: Record<string, OlmMessage>;
};

/** Checks the shape of Olm event content before it reaches the SDK. */
export function olmContent(value: unknown): OlmContent {
  const content = value as Partial<OlmContent> | null;
  if (
    typeof content !== 'object' ||
    content === null ||
    Array.isArray(content) ||
    content.algorithm !== olmAlgorithm ||
    typeof content.sender_key !== 'string' ||
    content.sender_key.length === 0 ||
    typeof content.ciphertext !== 'object' ||
    content.ciphertext === null ||
    Array.isArray(content.ciphertext)
  ) {
    throw new Error('Not Olm event content');
  }
  for (const message of Object.values(content.ciphertext)) {
    const item = message as Partial<OlmMessage> | null;
    if (!item || (item.type !== 0 && item.type !== 1) || typeof item.body !== 'string') {
      throw new Error('Not an Olm message');
    }
  }
  return content as OlmContent;
}

/** The single Olm message addressed to this installation's identity key. */
export function olmMessageFor(content: OlmContent, recipientKey: string): OlmMessage {
  const keys = Object.keys(content.ciphertext);
  const message = content.ciphertext[recipientKey];
  if (keys.length !== 1 || !message) throw new Error('Not addressed to this installation');
  return message;
}

type Field = number | Uint8Array;

/** Reads the protobuf-style fields of an Olm message: varints (wire type 0) and bytes (2). */
function fields(bytes: Uint8Array, start: number, end: number): Map<number, Field> {
  const found = new Map<number, Field>();
  let at = start;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      if (at >= end) throw new Error('Olm message truncated');
      const byte = bytes[at++] as number;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        if (!Number.isSafeInteger(value)) throw new Error('Olm varint too large');
        return value;
      }
    }
    throw new Error('Olm varint too long');
  };
  while (at < end) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) found.set(field, varint());
    else if (wire === 2) {
      const length = varint();
      if (at + length > end) throw new Error('Olm message truncated');
      found.set(field, bytes.slice(at, at + length));
      at += length;
    } else throw new Error('Unexpected Olm wire type');
  }
  return found;
}

/** Where one Olm message sits in its sender's ratchet: the sender's ratchet key and chain index. */
export type OlmPosition = { ratchetKey: string; index: number };

/**
 * Reads the ratchet key and chain index of an Olm message, as laid out in the Olm specification.
 * A normal message (type 1) is version byte 3, then field 1 the ratchet key, field 2 the chain
 * index and field 4 the ciphertext, then an 8-byte MAC. A pre-key message (type 0) is version byte
 * 3 with the normal message in field 4. This reads positions only. The SDK does all cryptography.
 */
export function olmPosition(message: OlmMessage): OlmPosition {
  let bytes = fromBase64(message.body);
  if (bytes[0] !== 3) throw new Error('Not an Olm version 3 message');
  if (message.type === 0) {
    const inner = fields(bytes, 1, bytes.length).get(4);
    if (!(inner instanceof Uint8Array)) throw new Error('Pre-key message without a message');
    bytes = inner;
    if (bytes[0] !== 3) throw new Error('Not an Olm version 3 message');
  }
  if (bytes.length < 9) throw new Error('Olm message truncated');
  const found = fields(bytes, 1, bytes.length - 8);
  const ratchet = found.get(1);
  const index = found.get(2) ?? 0;
  if (!(ratchet instanceof Uint8Array) || ratchet.length !== 32 || typeof index !== 'number') {
    throw new Error('Olm message without a ratchet position');
  }
  return { ratchetKey: toBase64(ratchet), index };
}

/** Every Olm position in a to-device request body the SDK wants to send. */
export function outgoingPositions(body: unknown): OlmPosition[] {
  const positions: OlmPosition[] = [];
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!messages || typeof messages !== 'object') return positions;
  for (const devices of Object.values(messages as Record<string, unknown>)) {
    if (!devices || typeof devices !== 'object') continue;
    for (const content of Object.values(devices as Record<string, unknown>)) {
      if ((content as { algorithm?: unknown } | null)?.algorithm !== olmAlgorithm) continue;
      for (const message of Object.values(olmContent(content).ciphertext)) {
        positions.push(olmPosition(message));
      }
    }
  }
  return positions;
}

/** What the guard remembers about one ratchet key: the last index and the bytes sent at each. */
export type SentRecord = { last?: number; digest?: string };

/**
 * The sender rule. The SDK repeats an unacknowledged request with identical bytes, which is
 * allowed. Any other ciphertext at or below the last chain index this installation produced
 * under the same ratchet key means the SDK's store went back and a message key was used twice.
 */
export function sentDecision(
  prior: SentRecord,
  index: number,
  digest: string,
): 'new' | 'repeat' | 'reused' {
  if (prior.digest !== undefined) return prior.digest === digest ? 'repeat' : 'reused';
  return prior.last !== undefined && index <= prior.last ? 'reused' : 'new';
}

/** The guard's key for one received Olm message. */
export function receivedKey(senderKey: string, position: OlmPosition): string {
  return [senderKey, position.ratchetKey, position.index].join('|');
}

/**
 * The receiver rule. The SDK refuses an Olm message it already decrypted. The guard repeats that
 * rule in its own database, so it holds when only the SDK's store goes back. The same message ID
 * again means this installation decrypted it before and lost the text: it cannot be read again.
 */
export function receivedDecision(
  priorMessageId: string | undefined,
  messageId: string,
): 'new' | 'consumed' | 'replayed' {
  if (priorMessageId === undefined) return 'new';
  return priorMessageId === messageId ? 'consumed' : 'replayed';
}

export type MessagePayload = {
  msgtype: 'm.text';
  body: string;
  room_id: string;
  message_id: string;
};

/**
 * The text of a decrypted Olm payload, or null unless it is a chat message bound to this
 * conversation and this service message ID.
 */
export function payloadText(
  raw: unknown,
  expected: { sender: string; roomId: string; messageId: string },
): string | null {
  const event = raw as { type?: unknown; sender?: unknown; content?: Partial<MessagePayload> };
  const content = event?.content;
  if (
    event?.type !== messageEventType ||
    event.sender !== expected.sender ||
    !content ||
    content.msgtype !== 'm.text' ||
    typeof content.body !== 'string' ||
    content.room_id !== expected.roomId ||
    content.message_id !== expected.messageId
  ) {
    return null;
  }
  return content.body;
}

export type VerificationState =
  'requested' | 'ready' | 'comparing' | 'waiting' | 'done' | 'cancelled';

export type VerificationSnapshot = {
  requestCancelled: boolean;
  requestReady: boolean;
  requestDone: boolean;
  sas?: { cancelled: boolean; done: boolean; presentable: boolean; weConfirmed: boolean };
};

/**
 * The port state for what the SDK reports about one request and its SAS flow. Anyone who can
 * deliver events can end the request, so only a comparison that both people confirmed is done.
 */
export function verificationState(s: VerificationSnapshot): VerificationState {
  if (s.requestCancelled || s.sas?.cancelled) return 'cancelled';
  if (s.sas?.done && s.sas.weConfirmed) return 'done';
  if (s.sas?.presentable) return s.sas.weConfirmed ? 'waiting' : 'comparing';
  if (s.sas?.weConfirmed) return 'waiting';
  if (s.requestReady || s.requestDone || s.sas) return 'ready';
  return 'requested';
}

/** The IndexedDB databases that hold one installation's crypto state. */
export function storeDatabases(storeName: string): string[] {
  return [
    storeName + '::matrix-sdk-crypto',
    storeName + '::matrix-sdk-crypto-meta',
    storeName + '::cryptochat-guard',
    // Written by adapters before the guard replaced it.
    storeName + '::cryptochat-replay',
  ];
}

/** Holds a database's records while `platform/databases.ts` moves them. */
export const copyOf = (database: string) => database + '-copy';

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
