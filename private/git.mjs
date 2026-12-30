import { directoryPattern } from './manifest.mjs';
import { catalogs, parseRecord } from './record.mjs';
import { available, objectId, requireValid } from './validation.mjs';

export const registry = 'spore-lang/spore-registry';
export const oid = /^[a-f0-9]{40}$/;
const headers = {
  'X-GitHub-Api-Version': '2026-03-10',
  Accept: 'application/vnd.github+json',
  'User-Agent': 'spore-registry',
};

export class RateLimited extends Error {
  constructor(until) {
    super('GitHub rate limited');
    this.until = until;
  }
}

// Honor GitHub's backoff in this isolate; only the public receipt schedules retries.
const retryAt = new Map();
const milliseconds = seconds => /^\d{1,10}$/.test(seconds) ? Number(seconds) * 1000 : 0;

async function request(url, { token, body, status = 200, limit = 2 << 20 } = {}) {
  const bucket = token ? 'registry' : new URL(url).hostname;
  const pending = retryAt.get(bucket);
  if (pending > Date.now()) { throw new RateLimited(pending); }
  if (pending) { retryAt.delete(bucket); }
  const response = await fetch(url, {
    redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000),
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers: { ...headers, ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }) },
  });
  if (response.status === 429 || response.status === 403) {
    const now = Date.now();
    const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
    const reset = exhausted ? milliseconds(response.headers.get('x-ratelimit-reset')) : 0;
    const delay = milliseconds(response.headers.get('retry-after'));
    if (response.status === 429 || exhausted || delay) {
      const until = Math.max(reset, now + delay, retryAt.get(bucket) ?? 0);
      const next = until > now ? until : now + 60_000;
      // A bad timestamp must not disable unrelated submissions indefinitely.
      retryAt.set(bucket, Math.min(next, now + 2 * 60 * 60 * 1000));
      throw new RateLimited(next);
    }
  }
  available(response.status === status);
  const chunks = [];
  for await (const chunk of response.body) {
    limit -= chunk.length;
    available(limit >= 0);
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export async function api(path, options) {
  const bytes = await request(`https://api.github.com${path}`, options);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export function read(repo, path = '', reader) {
  available(!reader || repo === registry);
  return api(`/repos/${repo}${path}`, { token: reader });
}

export async function ref(repo, name, reader) {
  const data = await read(repo, '/git/ref/' + name, reader);
  available(data.ref === 'refs/' + name && typeof data.object?.sha === 'string' &&
    oid.test(data.object.sha) && typeof data.object.type === 'string');
  if (name.startsWith('tags/')) { requireValid(data.object.type === 'tag', 'wrong reference type'); }
  else { available(data.object.type === 'commit'); }
  return data.object.sha;
}

// Read only the directories on the requested path. A truncated listing never proves absence.
export class Snapshot {
  constructor(repo, commit, reader) {
    this.repo = repo;
    this.commit = commit;
    this.reader = reader;
    this.trees = new Map();
    this.remaining = 8 << 20;
    this.entries = 0;
    this.sourceCount = 0;
  }

  async tree(sha) {
    if (this.trees.has(sha)) { return this.trees.get(sha); }
    const data = await read(this.repo, '/git/trees/' + sha, this.reader);
    available(data.sha === sha && data.truncated === false && Array.isArray(data.tree));
    this.entries += data.tree.length;
    available(this.entries <= 16_384 && this.trees.size < 128);
    const entries = new Map();
    for (const item of data.tree) {
      available(typeof item.path === 'string' && item.path && !item.path.includes('/') &&
        !entries.has(item.path) && typeof item.sha === 'string' && oid.test(item.sha) &&
        typeof item.mode === 'string' && typeof item.type === 'string');
      entries.set(item.path, item);
    }
    this.trees.set(sha, entries);
    return entries;
  }

  async directory(path) {
    let sha = this.commit;
    for (const name of path ? path.split('/') : []) {
      const entry = (await this.tree(sha)).get(name);
      if (!entry) { return new Map(); }
      requireValid(entry.type === 'tree' && entry.mode === '040000', 'invalid directory');
      sha = entry.sha;
    }
    return this.tree(sha);
  }

  async entry(path) {
    const slash = path.lastIndexOf('/');
    const entries = await this.directory(slash < 0 ? '' : path.slice(0, slash));
    return entries.get(path.slice(slash + 1));
  }

  async sources(rule) {
    const names = ['spore.toml'];
    if (rule.type === 'application') {
      requireValid(typeof rule.directory === 'string' && directoryPattern.test(rule.directory), 'invalid tool directory');
      names.push('spore.lock');
    }
    const root = rule.directory ? `${rule.directory}/` : '';
    const files = new Map();
    for (const name of names) { files.set(name, await this.file(root + name, { source: true })); }
    return this.modules('src', files, root);
  }

  async modules(dir, files, root = '') {
    const names = [];
    for (const name of (await this.directory(root + dir)).keys()) {
      if (!name.endsWith('.sp')) { continue; }
      requireValid(/^[A-Za-z_][A-Za-z0-9_]*\.sp$/.test(name), 'invalid module');
      names.push(dir + '/' + name);
    }
    available(this.sourceCount + names.length <= 128);
    for (const name of names) { files.set(name, await this.file(root + name, { source: true })); }
    return files;
  }

  async record(path) {
    if (!await this.entry(path)) { return undefined; }
    return parseRecord(path, await this.file(path));
  }

  async requireUnpublished(name, version) {
    for (const kind of catalogs) {
      requireValid(!await this.entry(`${kind}/${name}/${version}.toml`), 'release already exists');
    }
  }

  async hasPackage(name) {
    const entries = await this.directory('packages/' + name);
    return [...entries.values()].some(item => item.path.endsWith('.toml') && item.mode === '100644');
  }

  async file(path, { source = false } = {}) {
    if (source) { available(++this.sourceCount <= 128); }
    const item = await this.entry(path);
    requireValid(item?.type === 'blob' && (item.mode === '100644' || (source && item.mode === '100755')),
      'missing or irregular file');
    return this.blob(path, item);
  }

  async blob(path, item) {
    available(Number.isSafeInteger(item.size) && item.size >= 0 && item.size <= this.remaining);
    this.remaining -= item.size;
    const bytes = await request(`https://raw.githubusercontent.com/${this.repo}/${this.commit}/${path}`, { limit: item.size });
    available(bytes.length === item.size && await objectId('blob', bytes) === item.sha);
    return bytes;
  }
}
