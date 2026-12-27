import { api, registry } from './git.mjs';

const repository = 1_221_324_420;
const endpoint = '/app/installations/197946702/access_tokens';

function base64url(binary) {
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function jwt(secret) {
  const key = await crypto.subtle.importKey(
    'pkcs8', Uint8Array.from(atob(secret), c => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({ iss: '6412615', iat: now - 60, exp: now + 300 }));
  const message = `${header}.${claims}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(message));
  return `${message}.${base64url(String.fromCharCode(...new Uint8Array(signature)))}`;
}

export async function installationToken(secret, access) {
  const grant = await api(endpoint, {
    status: 201, token: await jwt(secret),
    body: { repository_ids: [repository], permissions: { contents: access } },
  });
  const { token, repositories } = grant;
  const { contents, metadata = 'read', ...extra } = grant.permissions;
  if (grant.repository_selection !== 'selected' || !Array.isArray(repositories) ||
      repositories.length !== 1 || repositories[0].id !== repository ||
      repositories[0].full_name !== registry ||
      contents !== access || metadata !== 'read' || Object.keys(extra).length) {
    throw new Error('Unexpected registry installation scope');
  }
  const lifetime = Date.parse(grant.expires_at) - Date.now();
  if (!(lifetime > 60_000 && lifetime <= 3_660_000) ||
      typeof token !== 'string' || !/^[!-~]+$/.test(token)) {
    throw new Error('Invalid registry installation token');
  }
  return token;
}
