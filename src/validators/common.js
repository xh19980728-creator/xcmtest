import { problem } from '../errors.js';

export const MIB = 1024 * 1024;
export const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
export const utf8 = new TextDecoder('utf8', { fatal: true });
const nativeFileHeaders = new Set([
  0x7f454c46, 0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

export function invalid(detail, field = 'file') {
  throw problem(422, 'PACKAGE_INVALID', detail, field);
}

export function jsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validVersion(version) {
  return typeof version === 'string' && version.length <= 48 && VERSION.test(version);
}

export function jsonFits(value, limit) {
  try { return Buffer.byteLength(JSON.stringify(value)) <= limit; }
  catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export function hasNativeExecutableHeader(bytes) {
  if (bytes.length < 4) return false;
  // PE's DOS header or native ELF/Mach-O and Java bytecode signatures.
  if (bytes.length >= 64 && bytes[0] === 77 && bytes[1] === 90) {
    const header = bytes.readUInt32LE(0x3c);
    if (header <= bytes.length - 4 && bytes.readUInt32BE(header) === 0x50450000) return true;
  }
  return nativeFileHeaders.has(bytes.readUInt32BE(0));
}
