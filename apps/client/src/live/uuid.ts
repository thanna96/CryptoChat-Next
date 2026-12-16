/**
 * UUID version 7 for message IDs. The first 48 bits hold the original attempt time in
 * milliseconds, so the service can check the acceptance window and a retry keeps its time.
 */
export function uuidv7(nowMs: number, random: (bytes: Uint8Array) => void = fill): string {
  const bytes = new Uint8Array(16);
  random(bytes);
  let time = Math.floor(nowMs);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  return format(bytes);
}

function format(bytes: Uint8Array) {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The attempt time in milliseconds encoded in a version 7 ID, or null for any other value. */
export function uuidv7Time(id: string): number | null {
  if (!v7.test(id)) return null;
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** UUID version 4 for enrollment request IDs. */
export function uuidv4(random: (bytes: Uint8Array) => void = fill): string {
  const bytes = new Uint8Array(16);
  random(bytes);
  bytes[6] = 0x40 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  return format(bytes);
}

function fill(bytes: Uint8Array) {
  globalThis.crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>);
}
