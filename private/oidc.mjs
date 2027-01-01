import { available, decode, encode, Rejected, requireValid as check } from './validation.mjs';

export const issuer = 'https://token.actions.githubusercontent.com';
export const jwksUrl = `${issuer}/.well-known/jwks`;
export const audience = 'https://registry.spore-lang.dev';

const base64url = /^[A-Za-z0-9_-]+$/;
const skewSeconds = 30;
const maxJwtLifetimeSeconds = 900;
const minRefreshIntervalMs = 30_000;
const defaultJwksTtlMs = 300_000;

let jwksCache = { keys: new Map(), expiresAt: 0, fetchedAt: 0 };

export function resetJwksCache() {
  jwksCache = { keys: new Map(), expiresAt: 0, fetchedAt: 0 };
}

function fromBase64Url(part) {
  check(typeof part === 'string' && part.length > 0 && base64url.test(part), 'invalid token encoding');
  const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
  try {
    const raw = atob(padded.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) { bytes[i] = raw.charCodeAt(i); }
    return bytes;
  } catch {
    throw new Rejected('invalid token encoding');
  }
}

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) { binary += String.fromCharCode(byte); }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function parseJsonPart(part) {
  try {
    const value = JSON.parse(decode(fromBase64Url(part)));
    check(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid JWT object');
    return value;
  } catch (error) {
    if (error?.constructor === Rejected) { throw error; }
    throw new Rejected('invalid JWT JSON');
  }
}

export function parseJwt(token) {
  check(typeof token === 'string' && token.length > 0 && token.length <= 16_384, 'invalid OIDC token');
  const parts = token.split('.');
  check(parts.length === 3, 'invalid OIDC JWT format');
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = parseJsonPart(headerPart);
  const claims = parseJsonPart(payloadPart);
  const signature = fromBase64Url(signaturePart);
  check(header.alg === 'RS256' && (header.typ === undefined || header.typ === 'JWT') &&
    typeof header.kid === 'string' && header.kid.length > 0 && header.kid.length <= 128,
    'unsupported OIDC JWT header');
  return { header, claims, signature, signingInput: `${headerPart}.${payloadPart}` };
}

function maxAgeMs(header) {
  const match = /(?:^|,)\s*max-age=(\d+)/i.exec(header ?? '');
  if (!match) { return defaultJwksTtlMs; }
  return Math.min(Math.max(Number(match[1]) * 1000, 60_000), 3_600_000);
}

async function fetchJwks() {
  const response = await fetch(jwksUrl, {
    redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000),
    headers: { Accept: 'application/json', 'User-Agent': 'spore-registry' },
  });
  available(response.status === 200);
  const body = await response.json();
  available(Array.isArray(body?.keys));
  const keys = new Map();
  for (const jwk of body.keys) {
    if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.kid) { continue; }
    if (jwk.use && jwk.use !== 'sig') { continue; }
    if (jwk.alg && jwk.alg !== 'RS256') { continue; }
    try {
      const key = await crypto.subtle.importKey(
        'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
      );
      keys.set(jwk.kid, key);
    } catch { /* skip unusable JWK entries */ }
  }
  const now = Date.now();
  jwksCache = { keys, expiresAt: now + maxAgeMs(response.headers.get('Cache-Control')), fetchedAt: now };
  return keys;
}

async function signingKey(kid) {
  const now = Date.now();
  if (now < jwksCache.expiresAt && jwksCache.keys.has(kid)) {
    return jwksCache.keys.get(kid);
  }
  if (now >= jwksCache.expiresAt || now - jwksCache.fetchedAt >= minRefreshIntervalMs) {
    const keys = await fetchJwks();
    return keys.get(kid) ?? null;
  }
  return jwksCache.keys.get(kid) ?? null;
}

export async function verifyOidcJwt(token, { expectedAudience = audience, expectedIssuer = issuer } = {}) {
  const { header, claims, signature, signingInput } = parseJwt(token);
  const now = Math.floor(Date.now() / 1000);
  const audMatch = Array.isArray(claims.aud)
    ? claims.aud.includes(expectedAudience)
    : claims.aud === expectedAudience;
  check(claims.iss === expectedIssuer && audMatch, 'wrong OIDC issuer or audience');
  check(typeof claims.exp === 'number' && Number.isFinite(claims.exp) && now < claims.exp + skewSeconds,
    'expired OIDC token');
  check(claims.nbf === undefined || (typeof claims.nbf === 'number' && now + skewSeconds >= claims.nbf),
    'OIDC token not yet valid');
  check(typeof claims.iat === 'number' && Number.isFinite(claims.iat) &&
    claims.iat <= now + skewSeconds && claims.exp - claims.iat <= maxJwtLifetimeSeconds,
    'invalid OIDC token lifetime');
  const key = await signingKey(header.kid);
  check(key, 'unknown OIDC signing key');
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, encode(signingInput));
  check(ok, 'invalid OIDC signature');
  return claims;
}

async function grantKey(secret) {
  const material = await crypto.subtle.digest('SHA-256', encode(`spore-oidc-grant-v1\0${secret}`));
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function mintGrant(secret, grant) {
  const payload = toBase64Url(encode(JSON.stringify(grant)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await grantKey(secret), encode(payload)));
  return `${payload}.${toBase64Url(sig)}`;
}

export async function verifyGrant(secret, token, expectedId) {
  check(typeof token === 'string' && token.length > 0 && token.length <= 16_384, 'invalid authorization grant');
  const parts = token.split('.');
  check(parts.length === 2, 'invalid authorization grant');
  const [payloadPart, sigPart] = parts;
  const sigBytes = fromBase64Url(sigPart);
  const ok = await crypto.subtle.verify('HMAC', await grantKey(secret), sigBytes, encode(payloadPart));
  check(ok, 'invalid authorization grant');
  const grant = parseJsonPart(payloadPart);
  check(grant.id === expectedId && typeof grant.exp === 'number' && Date.now() < grant.exp &&
    typeof grant.workflow === 'string' && typeof grant.ref === 'string' &&
    typeof grant.actor === 'string' && typeof grant.actor_id === 'string' &&
    (grant.environment === undefined || typeof grant.environment === 'string'),
    'expired or malformed authorization grant');
  return grant;
}
