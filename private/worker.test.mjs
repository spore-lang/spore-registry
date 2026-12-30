import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createMessage, generateKey, revokeKey, sign } from 'openpgp';
import { github, secret } from './fixture.mjs';
import { Snapshot } from './git.mjs';
import { describeTargets, project } from './targets.mjs';
import { parseRecord, render } from './record.mjs';
import { encode } from './validation.mjs';
import { scope } from './publish.mjs';
import worker from './worker.mjs';

const source = {
  'spore.toml': '[package]\nname="math"\nversion="1.2.3"\ntype="package"\n',
  'src/number.sp': 'pub fn number() -> Int { 1 }\n',
};
const checksum = 'e19d1a0de66e1b744bf8b5716d2504115b6fe1c4b75d8f218c20a69075d1dc90';
const label = 'spore/packages/math/v1.2.3';
const rev = 'd'.repeat(40);
const repository = 'example/math';
const keys = await generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs: [{ name: 'Test' }], format: 'object' });
const fingerprint = keys.publicKey.getFingerprint().toUpperCase();
const file = `maintainers/${fingerprint}.asc`;
const rule = `repository="${repository}"\nrepository-id=1\nowner-id=2\ntype="package"\n[publish]\nkeys=["${fingerprint}"]\n`;
const hash = text => createHash('sha256').update(text).digest('hex');
const digest = hash(rule);
const payload = `object ${rev}\ntype commit\ntag ${label}\ntagger Test <test@example.org> 1700000000 +0000\n\n` +
  `spore-publish-v1\nregistry ${scope}\nregistration ${digest}\nsource ${checksum}\n`;

async function proof(text) {
  return sign({ message: await createMessage({ binary: Buffer.from(text) }), signingKeys: keys.privateKey, detached: true });
}

async function fixture(t, signed = payload, content = signed, { registration = rule, files = source } = {}) {
  const s = github(t);
  const registry = { 'publish.toml': `format=1\nregistry="${scope}"`,
    'publishers/packages/math.toml': registration, [file]: keys.publicKey.armor() };
  s.snapshot(s.main, registry);
  s.snapshot(rev, files, repository);
  const signature = await proof(signed);
  const bytes = content + signature;
  const tag = createHash('sha1').update(`tag ${Buffer.byteLength(bytes)}\0${bytes}`).digest('hex');
  const url = `/repos/${repository}`;
  const metadata = { full_name: repository, id: 1, owner: { id: 2 }, visibility: 'public' };
  const ref = { ref: `refs/tags/${label}`, object: { type: 'tag', sha: tag } };
  const verification = { payload: content, signature, verified: false, reason: 'unknown_key' };
  s.pages.set(url, metadata);
  s.pages.set(`${url}/git/ref/tags/${label}`, ref);
  s.pages.set(`${url}/git/tags/${tag}`, { sha: tag, tag: label, object: { type: 'commit', sha: rev }, verification });
  const intent = await proof(`spore-submit-v1\nregistry ${scope}\ntag ${label}\nobject ${tag}\n`);
  const env = { WRITES: 'enabled', WRITER_KEY: secret, REQUESTS: { limit: () => ({ success: true }) } };
  async function invoke(action, body = intent) {
    const request = new Request(`https://runner/${action}/${label}/${tag}`, {
      method: 'POST', body, headers: { 'Content-Length': String(Buffer.byteLength(body)) },
    });
    return worker.fetch(request, env);
  }
  const send = async (...args) => (await invoke(...args)).status;
  return { s, invoke, send, env, registry, metadata, ref, verification, intent };
}

await test('paused, malformed and throttled requests cannot obtain read or write grants', async t => {
  const { send, s, env } = await fixture(t);
  assert.equal(await send('other'), 404);
  assert.equal(await send('authorize', 'invalid'), 422);
  assert.equal(await send('publish', 'x'.repeat(16_385)), 422);
  env.WRITES = 'paused';
  assert.equal(await send('publish'), 503);
  env.WRITES = 'enabled';
  env.REQUESTS.limit = () => ({ success: false });
  assert.equal(await send('authorize'), 503);
  assert.deepEqual(s.grants, []);
});

await test('only a separate intent authorizes work; a pause also stops acceptance', async t => {
  const { send, s, verification, intent } = await fixture(t);
  assert.equal(await send('authorize', verification.signature), 422);
  assert.equal(await send('authorize', intent + intent), 422);
  assert.equal(await send('authorize'), 204);
  s.message = 'Pause publication';
  assert.equal(await send('authorize'), 503);
  assert.equal(await send('publish'), 503);
  assert.ok(!s.grants.includes('write'));
});

await test('a signature made while a key was valid does not authorize a release after expiry', async t => {
  const { send, s, registry } = await fixture(t);
  const date = new Date(Date.now() - 86_400_000);
  const old = await generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs: [{ name: 'Expired' }],
    format: 'object', date, keyExpirationTime: 3600 });
  const fp = old.publicKey.getFingerprint().toUpperCase();
  const tag = s.pages.get(`/repos/${repository}/git/ref/tags/${label}`).object.sha;
  const message = await createMessage({ binary: Buffer.from(`spore-submit-v1\nregistry ${scope}\ntag ${label}\nobject ${tag}\n`) });
  const prior = await sign({ message, signingKeys: old.privateKey, detached: true, date: new Date(+date + 60_000) });
  s.snapshot(s.main, { ...registry, 'publishers/packages/math.toml': rule.replace(fingerprint, fp),
    [`maintainers/${fp}.asc`]: old.publicKey.armor() });
  assert.equal(await send('authorize', prior), 422);
  assert.deepEqual(s.grants, ['read']);
});

await test('a lost reply, replay and withdrawal cannot duplicate or replace a pin', async t => {
  const { send, s } = await fixture(t);
  s.dropReply = true;
  assert.equal(await send('publish'), 503);
  assert.equal(await send('publish'), 204);
  const path = 'packages/math/1.2.3.toml';
  assert.equal(s.files[path], `version = "1.2.3"\ngit = "https://github.com/${repository}"\nrev = "${rev}"\nsha256 = "${checksum}"\n`);
  for (const value of [s.files[path] + 'yanked = true\n', s.files[path].replace(rev, 'f'.repeat(40))]) {
    s.snapshot(s.head, { ...s.files, [path]: value });
    assert.equal(await send('publish'), 422);
  }
  assert.equal(s.writes.length, 1);
  assert.equal(s.grants.filter(access => access === 'write').length, 1);
});

await test('publish rechecks repository ownership, tag, source bytes and revocation', async t => {
  const { send, s, metadata, ref, verification, registry } = await fixture(t);
  assert.equal(await send('authorize'), 204);
  metadata.owner.id++;
  assert.equal(await send('publish'), 422);
  metadata.owner.id--;
  ref.object.type = 'commit';
  assert.equal(await send('publish'), 422);
  ref.object.type = 'tag';
  verification.verified = true;
  verification.payload = payload + '\n';
  assert.equal(await send('publish'), 503);
  verification.payload = null;
  assert.equal(await send('publish'), 503);
  verification.payload = payload;
  s.snapshot(rev, { ...source, 'src/number.sp': 'different' }, repository);
  assert.equal(await send('publish'), 422);
  const revoked = await revokeKey({ key: keys.publicKey, revocationCertificate: keys.revocationCertificate });
  s.snapshot(s.main, { ...registry, [file]: revoked.publicKey });
  assert.equal(await send('authorize'), 422);
  assert.ok(!s.grants.includes('write'));
});

await test('a rate-limited read-back can confirm the original write without another grant', async t => {
  const { s, invoke } = await fixture(t);
  let now = Date.now() - 120_000;
  t.mock.method(Date, 'now', () => now);
  const upstream = globalThis.fetch;
  let limited = true;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (limited && url.endsWith(`/${s.next}/packages/math/1.2.3.toml`)) {
      limited = false;
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    }
    return upstream(url, init);
  });
  const result = await invoke('publish');
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('Retry-After'), '120');
  assert.equal(s.writes.length, 1);
  now += 120_000;
  assert.equal((await invoke('publish')).status, 204);
  assert.equal(s.writes.length, 1);
  assert.equal(s.grants.filter(grant => grant === 'write').length, 1);
});

await test('source throttling carries the remaining delay, then publish rechecks authorization', async t => {
  const { s, send, invoke, registry } = await fixture(t);
  assert.equal(await send('authorize'), 204);
  // Finish the isolate-wide cooldown before restoring the real clock.
  let now = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
  t.mock.method(Date, 'now', () => now);
  const upstream = globalThis.fetch;
  let reads = 0;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (new URL(url).pathname === `/repos/${repository}`) {
      reads++;
      return new Response(null, { status: 403, headers: {
        'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(now / 1000 + 3600), 'Retry-After': 'invalid',
      } });
    }
    return upstream(url, init);
  });
  for (const remaining of [3600, 3000]) {
    const result = await invoke('publish');
    assert.equal(result.status, 429);
    assert.equal(result.headers.get('Retry-After'), String(remaining));
    assert.equal(await result.text(), '');
    now += 600_000;
  }
  assert.equal(reads, 1);
  now += 2_400_000;
  const revoked = await revokeKey({ key: keys.publicKey, revocationCertificate: keys.revocationCertificate });
  s.snapshot(s.main, { ...registry, [file]: revoked.publicKey });
  assert.equal(await send('publish'), 422);
  assert.equal(reads, 1);
  assert.ok(!s.grants.includes('write'));
});

for (const [name, signed, raw] of [
  ['altered header', payload, payload.replace('Test', 'Other')],
  ['wrong scope', payload.replace(scope, 'local')],
  ['wrong digest', payload.replace(digest, '0'.repeat(64))],
  ['wrong name', payload.replace(label, 'spore/tools/math/v1.2.3')],
]) {
  await test(`valid intent cannot rescue a tag with ${name}`, async t => {
    const { send, s } = await fixture(t, signed, raw);
    assert.equal(await send('publish'), 422);
    assert.deepEqual(s.grants, ['read']);
  });
}

await test('a signed library and CLI publish together and replay through the existing receipt', async t => {
  const registration = rule.replace('type="package"', 'targets=["library","tool"]');
  const files = {
    ...source,
    'spore.toml': source['spore.toml'].replace('type="package"',
      '[library]\npath="src"\n[tool]\nentry="cli/main.sp"\nplatform={name="console",version="1"}'),
    'cli/main.sp': 'import number;\n',
  };
  const library = await project({
    modules: () => new Map([['src/number.sp', encode(source['src/number.sp'])]]),
  }, 'library', { path: 'src' });
  const pf = { version: '1.0.0', git: 'https://github.com/example/console', rev, sha256: 'b'.repeat(64) };
  const pfPath = 'packages/console/1.0.0.toml';
  files['spore.lock'] = `format=2
[roots.tool.packages.math]
version="1.2.3"
library="sha256:${library.sha256}"
[roots.tool.packages.console]
version="1.0.0"
platform="spore-package-v1:sha256:${pf.sha256}"
`;
  const src = new Snapshot(repository, rev);
  src.file = path => encode(files[path]);
  src.directory = dir => new Map([[dir === 'src' ? 'number.sp' : 'main.sp', null]]);
  const pin = await describeTargets(src, { repository, targets: ['library', 'tool'] }, 'math', '1.2.3', {
    record: path => path === pfPath ? pf : undefined, legacyKind: () => 'platform',
  });
  const signed = payload.replace(digest, hash(registration)).replace(checksum, pin.sha256);
  const { send, s, env } = await fixture(t, signed, signed, { registration, files });
  const objects = new Map();
  let unavailable = true;
  env.ARCHIVES = {
    put(key, body, options) {
      assert.equal(options.onlyIf.get('If-None-Match'), '*');
      assert.equal(options.sha256, hash(body));
      if (unavailable && key.endsWith('-tool.tar.gz')) { throw new Error('offline'); }
      if (objects.has(key)) { return null; }
      const stored = { size: body.length, checksums: { sha256: Buffer.from(hash(body), 'hex') } };
      objects.set(key, stored);
      return stored;
    },
    head: key => objects.get(key),
  };
  const legacy = '[package]\nname="console"\nversion="1.0.0"\ntype="platform"\n';
  s.snapshot(rev, { 'spore.toml': legacy }, 'example/console');
  s.files[pfPath] = render(pf);
  s.snapshot(s.base, s.files);
  assert.equal(await send('authorize'), 204);
  s.snapshot(rev, { ...files, 'cli/main.sp': 'changed\n' }, repository);
  assert.equal(await send('publish'), 422);
  assert.equal(s.writes.length, 0);
  s.snapshot(rev, files, repository);
  s.snapshot(s.base, { ...s.files, 'packages/math/1.2.3.toml': render({ ...pf, version: '1.2.3' }) });
  assert.equal(await send('publish'), 422);
  assert.equal(s.writes.length, 0);
  assert.equal(objects.size, 0);
  s.snapshot(s.base, s.files);
  assert.equal(await send('publish'), 503);
  assert.equal(objects.size, 1);
  assert.ok(!s.grants.includes('write'));
  assert.equal(s.writes.length, 0);
  unavailable = false;
  s.beforeCommit = () => assert.equal(objects.size, 2);
  assert.equal(await send('publish'), 204);
  assert.equal(await send('publish'), 204);
  const path = 'releases/math/1.2.3.toml';
  assert.equal(s.writes.length, 1);
  assert.deepEqual(s.writes[0].fileChanges.additions.map(a => a.path), [path]);
  const record = parseRecord(path, encode(s.files[path]));
  assert.equal(record.targets.library.sha256, library.sha256);
  assert.equal(record.targets.tool.sha256, pin.targets.tool.sha256);
  for (const [kind, target] of Object.entries(record.targets)) {
    const key = `v2/archives/${target['archive-sha256']}/math-1.2.3-${kind}.tar.gz`;
    assert.equal(BigInt(objects.get(key).size), target['archive-size']);
  }
  s.snapshot(s.head, { ...s.files, [path]: render({ ...pin, yanked: true }) });
  assert.equal(await send('publish'), 422);
  assert.equal(s.writes.length, 1);
});

await test('a legacy submission cannot take a version already held by a unified release', async t => {
  const { send, s } = await fixture(t);
  s.files['releases/math/1.2.3.toml'] = render({
    format: 2n, version: '1.2.3', git: 'https://github.com/' + repository, rev, sha256: checksum,
    targets: { library: { path: 'src', sha256: 'a'.repeat(64), 'archive-sha256': 'b'.repeat(64), 'archive-size': 128n } },
  });
  s.snapshot(s.base, s.files);
  assert.equal(await send('publish'), 422);
  assert.ok(!s.grants.includes('write'));
});
