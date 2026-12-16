// Pure helpers shared by the browser module and the driver. They read the public Megolm wire
// format that every relay carries. They never touch SDK state or key material.

// Unpadded standard base64, as Matrix uses for Megolm ciphertext.
export function fromBase64(text) {
  const padded = text + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

// Megolm message: version 3, then field 1 (tag 0x08) as a varint message index, then field 2
// (tag 0x12) with the AES ciphertext, then a MAC and an Ed25519 signature.
// See the Megolm section of the Olm specification.
export function megolmIndex(ciphertext) {
  const bytes = fromBase64(ciphertext);
  if (bytes[0] !== 3) throw Error('Not a Megolm version 3 message');
  if (bytes[1] !== 0x08) throw Error('Message index field missing');
  let index = 0;
  let shift = 0;
  for (let at = 2; at < bytes.length && at < 8; at += 1) {
    index += (bytes[at] & 0x7f) * 2 ** shift;
    if ((bytes[at] & 0x80) === 0) return index;
    shift += 7;
  }
  throw Error('Message index truncated');
}

// The session and message index of an m.megolm.v1.aes-sha2 event content.
export function materialOf(content) {
  if (content?.algorithm !== 'm.megolm.v1.aes-sha2') throw Error('Not a Megolm event');
  return { sessionId: content.session_id, index: megolmIndex(content.ciphertext) };
}

// Key reuse means one session and message index carrying different ciphertext. A repeated
// identical ciphertext is a duplicate, not reuse.
export function reusedMaterial(records) {
  const seen = new Map();
  const reused = [];
  for (const record of records) {
    const key = record.sessionId + '#' + record.index;
    const first = seen.get(key);
    if (first === undefined) seen.set(key, record.ciphertext);
    else if (first !== record.ciphertext) reused.push(key);
  }
  return [...new Set(reused)];
}

// The application's rule for an arriving event, given what it has already accepted.
// Returns null for a new event, otherwise the reason it must not be shown again.
export function duplicateReason(seen, { eventId, sessionId, index, ciphertext }) {
  const prior = seen.get(sessionId + '#' + index);
  if (!prior) return null;
  if (prior.eventId === eventId) return 'replayed event';
  if (prior.ciphertext === ciphertext) return 'duplicate under a new event ID';
  return 'message index reused';
}

// Searches stored bytes for a marker in the encodings a browser may use for a JavaScript string.
export function markerEncodings(marker) {
  const utf8 = new TextEncoder().encode(marker);
  const utf16 = new Uint8Array(marker.length * 2);
  for (let i = 0; i < marker.length; i += 1) {
    const code = marker.charCodeAt(i);
    utf16[i * 2] = code & 0xff;
    utf16[i * 2 + 1] = code >> 8;
  }
  return [utf8, utf16];
}
