import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as rsaSign } from 'node:crypto';
import test from 'node:test';
import { github, secret } from './fixture.mjs';
import { Snapshot } from './git.mjs';
import { audience, issuer, jwksUrl, resetJwksCache } from './oidc.mjs';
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
const subject = 'packages/math';
const rev = 'd'.repeat(40);
const id = `${subject}/v1.2.3/${rev}`;
const repository = 'example/math';
const rule = `repository="${repository}"\nrepository-id=1\nowner-id=2\ntype="package"\n[publish]\nworkflow="release.yml"\nenvironment="release"\n`;
const hash = text => createHash('sha256').update(text).digest('hex');

const oidcPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const oidcJwk = { ...oidcPair.publicKey.export({ format: 'jwk' }), kid: 'github-test-key-1', use: 'sig', alg: 'RS256' };
const roguePair = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64url = data => Buffer.from(data).toString('base64url');

function makeJwt(overrides = {}, { kid = oidcJwk.kid, key = oidcPair.privateKey } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const claims = {
    iss: issuer,
    aud: audience,
    iat: now - 10,
    nbf: now - 10,
    exp: now + 300,
    repository,
    repository_id: '1',
    repository_owner_id: '2',
    sha: rev,
    ref: 'refs/tags/v1.2.3',
    job_workflow_ref: `${repository}/.github/workflows/release.yml@refs/tags/v1.2.3`,
    environment: 'release',
    actor: 'alice',
    actor_id: '42',
    ...overrides,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = rsaSign('RSA-SHA256', Buffer.from(input), key);
  return `${input}.${sig.toString('base64url')}`;
}

async function fixture(t, { registration = rule, files = source, tagType = 'commit' } = {}) {
  resetJwksCache();
  const s = github(t);
  const registry = {
    'publish.toml': `format=1\nregistry="${scope}"\n`,
    'publishers/packages/math.toml': registration,
  };
  s.snapshot(s.main, registry);
  s.snapshot(rev, files, repository);
  s.pages.set(jwksUrl, { keys: [oidcJwk] });
  const url = `/repos/${repository}`;
  const metadata = { full_name: repository, id: 1, owner: { id: 2 }, visibility: 'public' };
  const tagOid = 'e'.repeat(40);
  const ref = tagType === 'tag'
    ? { ref: 'refs/tags/v1.2.3', object: { type: 'tag', sha: tagOid } }
    : { ref: 'refs/tags/v1.2.3', object: { type: 'commit', sha: rev } };
  s.pages.set(url, metadata);
  s.pages.set(`${url}/git/ref/tags/v1.2.3`, ref);
  if (tagType === 'tag') {
    s.pages.set(`${url}/git/tags/${tagOid}`, { sha: tagOid, tag: 'v1.2.3', object: { type: 'commit', sha: rev } });
  }
  const env = { WRITES: 'enabled', WRITER_KEY: secret, REQUESTS: { limit: () => ({ success: true }) } };
  async function invoke(action, body) {
    const request = new Request(`https://runner/${action}/${id}`, {
      method: 'POST', body, headers: { 'Content-Length': String(Buffer.byteLength(body)) },
    });
    return worker.fetch(request, env);
  }
  async function authorize(jwt = makeJwt()) {
    const response = await invoke('authorize', jwt);
    return [response.status, await response.text()];
  }
  async function publish(grant) {
    return (await invoke('publish', grant)).status;
  }
  return { s, invoke, authorize, publish, env, registry, metadata, ref };
}

await test('paused, malformed and throttled requests cannot obtain read or write grants', async t => {
  const { invoke, s, env } = await fixture(t);
  assert.equal((await invoke('other', makeJwt())).status, 404);
  assert.equal((await invoke('authorize', 'not-a-jwt')).status, 422);
  assert.equal((await invoke('authorize', 'x'.repeat(16_385))).status, 422);
  assert.equal((await invoke('publish', 'forged.grant')).status, 422);
  env.WRITES = 'paused';
  assert.equal((await invoke('authorize', makeJwt())).status, 503);
  env.WRITES = 'enabled';
  env.REQUESTS.limit = () => ({ success: false });
  assert.equal((await invoke('authorize', makeJwt())).status, 503);
  assert.deepEqual(s.grants, []);
});

await test('OIDC claims, signature, expiry, and pause are strictly enforced', async t => {
  const { authorize, publish, s } = await fixture(t);
  const [status, grant] = await authorize();
  assert.equal(status, 200);
  assert.ok(grant.includes('.'));

  const now = Math.floor(Date.now() / 1000);
  for (const bad of [
    makeJwt({}, { key: roguePair.privateKey }),
    makeJwt({}, { kid: 'unknown-kid' }),
    makeJwt({ iss: 'https://evil.example' }),
    makeJwt({ aud: 'https://other.example' }),
    makeJwt({ exp: now - 60, iat: now - 360 }),
    makeJwt({ exp: now + 3600, iat: now }),
    makeJwt({ repository: 'other/math' }),
    makeJwt({ repository_id: '999' }),
    makeJwt({ repository_owner_id: '999' }),
    makeJwt({ sha: 'f'.repeat(40) }),
    makeJwt({ ref: 'refs/heads/main' }),
    makeJwt({ job_workflow_ref: `${repository}/.github/workflows/other.yml@refs/tags/v1.2.3` }),
    makeJwt({ environment: 'staging' }),
    makeJwt({ actor: 'bad actor!' }),
  ]) {
    const [code] = await authorize(bad);
    assert.equal(code, 422);
  }

  s.message = 'Pause publication';
  assert.equal((await authorize())[0], 503);
  assert.equal(await publish(grant), 503);
  assert.ok(!s.grants.includes('write'));
});

await test('a lost reply, replay and withdrawal cannot duplicate or replace a pin', async t => {
  const { authorize, publish, s } = await fixture(t, { tagType: 'tag' });
  const [code, grant] = await authorize();
  assert.equal(code, 200);
  s.dropReply = true;
  assert.equal(await publish(grant), 503);
  assert.equal(await publish(grant), 204);
  const path = 'packages/math/1.2.3.toml';
  assert.equal(s.files[path], `version = "1.2.3"\ngit = "https://github.com/${repository}"\nrev = "${rev}"\nsha256 = "${checksum}"\n`);
  assert.match(s.writes[0].message.body, /Workflow: example\/math\/\.github\/workflows\/release\.yml@refs\/tags\/v1\.2\.3/);
  assert.match(s.writes[0].message.body, /Actor: alice \(42\)/);
  for (const value of [s.files[path] + 'yanked = true\n', s.files[path].replace(rev, 'f'.repeat(40))]) {
    s.snapshot(s.head, { ...s.files, [path]: value });
    assert.equal(await publish(grant), 422);
  }
  assert.equal(s.writes.length, 1);
  assert.equal(s.grants.filter(access => access === 'write').length, 1);
});

await test('publish rechecks repository ownership, release tag, and live workflow/environment policy', async t => {
  const { authorize, publish, s, metadata, ref, registry } = await fixture(t);
  const [code, grant] = await authorize();
  assert.equal(code, 200);

  // Moving the tag or changing repo ownership fails publish.
  metadata.owner.id++;
  assert.equal(await publish(grant), 422);
  metadata.owner.id--;
  ref.object.sha = 'f'.repeat(40);
  assert.equal(await publish(grant), 422);
  ref.object.sha = rev;

  // Changing workflow or environment in main invalidates an already-minted grant.
  s.snapshot(s.main, { ...registry, 'publishers/packages/math.toml': rule.replace('release.yml', 'publish.yml') });
  assert.equal(await publish(grant), 422);
  s.snapshot(s.main, { ...registry, 'publishers/packages/math.toml': rule.replace('environment="release"', 'environment="prod"') });
  assert.equal(await publish(grant), 422);
  s.snapshot(s.main, registry);

  // Tampering source bytes at rev fails manifest/name validation if manifest changes.
  s.snapshot(rev, { ...source, 'spore.toml': source['spore.toml'].replace('1.2.3', '9.9.9') }, repository);
  assert.equal(await publish(grant), 422);
  assert.ok(!s.grants.includes('write'));
});

await test('a rate-limited read-back can confirm the original write without another grant', async t => {
  const { s, authorize, invoke } = await fixture(t);
  const [code, grant] = await authorize();
  assert.equal(code, 200);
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
  const result = await invoke('publish', grant);
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('Retry-After'), '120');
  assert.equal(s.writes.length, 1);
  now += 120_000;
  assert.equal((await invoke('publish', grant)).status, 204);
  assert.equal(s.writes.length, 1);
  assert.equal(s.grants.filter(g => g === 'write').length, 1);
});

await test('source throttling carries the remaining delay, then publish succeeds after JWT expires via HMAC grant', async t => {
  const { s, authorize, invoke } = await fixture(t);
  // Start clock 1 hour in the past so the 5-minute OIDC JWT expires during backoff while the 2-hour grant survives.
  let now = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
  t.mock.method(Date, 'now', () => now);
  const [code, grant] = await authorize(makeJwt());
  assert.equal(code, 200);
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
    const result = await invoke('publish', grant);
    assert.equal(result.status, 429);
    assert.equal(result.headers.get('Retry-After'), String(remaining));
    assert.equal(await result.text(), '');
    now += 600_000;
  }
  assert.equal(reads, 1);
  // Advance 40 more minutes (total 60 min > 5 min JWT expiry, < 120 min grant lifetime): publish still succeeds.
  now += 2_400_000;
  t.mock.method(globalThis, 'fetch', upstream);
  assert.equal((await invoke('publish', grant)).status, 204);
  assert.equal(s.writes.length, 1);
});

await test('a unified library and CLI publish together and replay through the existing receipt', async t => {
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
  files['spore.lock'] = `format="0.2"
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
  const { authorize, publish, s, env } = await fixture(t, { registration, files });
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
  const [code, grant] = await authorize();
  assert.equal(code, 200);
  s.snapshot(s.base, { ...s.files, 'packages/math/1.2.3.toml': render({ ...pf, version: '1.2.3' }) });
  assert.equal(await publish(grant), 422);
  assert.equal(s.writes.length, 0);
  assert.equal(objects.size, 0);
  s.snapshot(s.base, s.files);
  assert.equal(await publish(grant), 503);
  assert.equal(objects.size, 1);
  assert.ok(!s.grants.includes('write'));
  assert.equal(s.writes.length, 0);
  unavailable = false;
  s.beforeCommit = () => assert.equal(objects.size, 2);
  assert.equal(await publish(grant), 204);
  assert.equal(await publish(grant), 204);
  const path = 'releases/math/1.2.3.toml';
  assert.equal(s.writes.length, 1);
  assert.deepEqual(s.writes[0].fileChanges.additions.map(a => a.path), [path]);
  const record = parseRecord(path, encode(s.files[path]));
  assert.equal(record.targets.library.sha256, library.sha256);
  assert.equal(record.targets.tool.sha256, pin.targets.tool.sha256);
  for (const [kind, target] of Object.entries(record.targets)) {
    const key = `v0.2/archives/${target['archive-sha256']}/math-1.2.3-${kind}.tar.gz`;
    assert.equal(BigInt(objects.get(key).size), target['archive-size']);
  }
  s.snapshot(s.head, { ...s.files, [path]: render({ ...pin, yanked: true }) });
  assert.equal(await publish(grant), 422);
  assert.equal(s.writes.length, 1);
});

await test('a legacy submission cannot take a version already held by a unified release', async t => {
  const { authorize, publish, s } = await fixture(t);
  s.files['releases/math/1.2.3.toml'] = render({
    format: '0.2', version: '1.2.3', git: 'https://github.com/' + repository, rev, sha256: checksum,
    targets: { library: { path: 'src', sha256: 'a'.repeat(64), 'archive-sha256': 'b'.repeat(64), 'archive-size': 128n } },
  });
  s.snapshot(s.base, s.files);
  const [code, grant] = await authorize();
  assert.equal(code, 200);
  assert.equal(await publish(grant), 422);
  assert.ok(!s.grants.includes('write'));
});

await test('limits.toml bounds per-release v0.2 archive size and rejects malformed limits', async t => {
  const registration = rule.replace('type="package"', 'targets=["library"]');
  const files = {
    ...source,
    'spore.toml': source['spore.toml'].replace('type="package"', '[library]\npath="src"\n'),
  };
  const { authorize, publish, s, env, registry } = await fixture(t, { registration, files });
  const objects = new Map();
  env.ARCHIVES = {
    put(key, body) { objects.set(key, body); return { size: body.length, checksums: { sha256: new Uint8Array(32) } }; },
    head: key => objects.get(key),
  };
  for (const bad of ['max-archive-bytes = 0\n', 'max-archive-bytes = 1048576\nextra = 1\n']) {
    s.snapshot(s.main, { ...registry, 'limits.toml': bad });
    assert.equal((await authorize())[0], 422);
  }
  s.snapshot(s.main, { ...registry, 'limits.toml': 'max-archive-bytes = 100\n' });
  const [code, grant] = await authorize();
  assert.equal(code, 200);
  assert.equal(await publish(grant), 422);
  assert.equal(objects.size, 0);
  assert.equal(s.writes.length, 0);
  assert.ok(!s.grants.includes('write'));
});
