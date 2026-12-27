import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createMessage, generateKey, revokeKey, sign } from 'openpgp';
import { github, secret } from './fixture.mjs';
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
const digest = createHash('sha256').update(rule).digest('hex');
const payload = `object ${rev}\ntype commit\ntag ${label}\ntagger Test <test@example.org> 1700000000 +0000\n\n` +
  `spore-publish-v1\nregistry ${scope}\nregistration ${digest}\nsource ${checksum}\n`;

async function proof(text) {
  return sign({ message: await createMessage({ binary: Buffer.from(text) }), signingKeys: keys.privateKey, detached: true });
}

async function fixture(t, signed = payload, content = signed) {
  const s = github(t);
  const registry = { 'publish.toml': `format=1\nregistry="${scope}"`,
    'publishers/packages/math.toml': rule, [file]: keys.publicKey.armor() };
  s.snapshot(s.main, registry);
  s.snapshot(rev, source, repository);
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
  async function send(action, body = intent) {
    const request = new Request(`https://runner/${action}/${label}/${tag}`, {
      method: 'POST', body, headers: { 'Content-Length': String(Buffer.byteLength(body)) },
    });
    return (await worker.fetch(request, env)).status;
  }
  return { s, send, env, registry, metadata, ref, verification, intent };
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
