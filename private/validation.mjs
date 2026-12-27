// Only a definitive input error may end a receipt. Upstream errors are retryable.
export class Rejected extends Error {}

export function requireValid(condition, message) {
  if (!condition) { throw new Rejected(message); }
}

export function available(condition) {
  if (!condition) { throw new Error('Registry snapshot unavailable'); }
}

export const encode = text => new TextEncoder().encode(text);

export async function hash(algorithm, bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

export async function objectId(type, bytes) {
  const object = new Blob([`${type} ${bytes.byteLength}\0`, bytes]);
  return hash('SHA-1', await object.arrayBuffer());
}
