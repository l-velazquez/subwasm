// Shared helpers for reading and writing container headers.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const encode = (text) => encoder.encode(text);
export const decode = (bytes) => decoder.decode(bytes);

// Thrown for any shape the splicer does not positively recognise. The export
// then goes through FFmpeg instead.
export class Unsupported extends Error {}
export function need(condition, reason) { if (!condition) throw new Unsupported(reason); }

export function concat(parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) { result.set(part, at); at += part.length; }
  return result;
}

export async function read(blob, start, end) {
  need(start >= 0 && end >= start && end <= blob.size, 'Read outside the file');
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

function checked(value, limit) { need(Number.isInteger(value) && value >= 0 && value < limit, 'Number out of range'); return value; }
export function u16(value) { checked(value, 2 ** 16); return Uint8Array.of(value >> 8, value); }
export function u32(value) { checked(value, 2 ** 32); return Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value); }
export function u64(value) { checked(value, 2 ** 53); return concat([u32(Math.floor(value / 2 ** 32)), u32(value % 2 ** 32)]); }

export function readUint(bytes, start, end) {
  need(end <= bytes.length, 'Header is cut short');
  let value = 0;
  for (let at = start; at < end; at += 1) value = value * 256 + bytes[at];
  need(value <= Number.MAX_SAFE_INTEGER, 'Number out of range');
  return value;
}
export const sameBytes = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
