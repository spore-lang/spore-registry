import { parse } from 'smol-toml';

// Only a definitive input error may end a receipt. Upstream errors are retryable.
export class Rejected extends Error {}

export function requireValid(condition, message) {
  if (!condition) { throw new Rejected(message); }
}

export function available(condition) {
  if (!condition) { throw new Error('Registry snapshot unavailable'); }
}

export const encode = text => new TextEncoder().encode(text);

export function decode(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Rejected('invalid UTF-8'); }
}

export function toml(bytes) {
  const text = decode(bytes);
  requireValid(!text.startsWith('\uFEFF'), 'invalid TOML');
  // Do not coerce floats or booleans to format numbers or round a GitHub ID.
  try { return parse(text, { integersAsBigInt: true }); }
  catch { throw new Rejected('invalid TOML'); }
}

export function table(value) {
  return value !== null && typeof value === 'object' &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

export function exact(value, fields) {
  return table(value) && Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k));
}

export function same(a, b) {
  if (Array.isArray(a)) { return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i])); }
  return a === b || (table(a) && exact(b, Object.keys(a)) && Object.keys(a).every(k => same(a[k], b[k])));
}

export async function hash(algorithm, bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

export async function objectId(type, bytes) {
  const object = new Blob([`${type} ${bytes.byteLength}\0`, bytes]);
  return hash('SHA-1', await object.arrayBuffer());
}
