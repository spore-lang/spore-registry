import assert from 'node:assert/strict';
import test from 'node:test';
import { github, secret } from './fixture.mjs';
import { registry, Snapshot, read } from './git.mjs';
import { installationToken } from './github.mjs';
import { requirement } from './versions.mjs';
import { append, openIndex } from './writer.mjs';

const pin = {
  version: '1.2.3', git: 'https://github.com/example/math', rev: 'd'.repeat(40),
  sha256: 'e'.repeat(64), dependencies: { zero: '*', base: '^0.1' },
};
const release = {
  subject: 'packages/math', pin,
  workflow: 'example/math/.github/workflows/release.yml@refs/tags/v1.2.3',
  actor: 'alice (42)',
};
const path = 'packages/math/1.2.3.toml';
const policy = s => new Snapshot(registry, s.main, 'read');

await test('one canonical addition, pinned parent, and no replacement on replay', async t => {
  const s = github(t);
  const index = await openIndex(policy(s));
  await append(secret, policy(s), index, release);
  const record = `version = "1.2.3"\ngit = "${pin.git}"\nrev = "${pin.rev}"\nsha256 = "${pin.sha256}"\n\n[dependencies]\nbase = "^0.1"\nzero = "*"\n`;
  assert.deepEqual(s.writes, [{
    branch: { repositoryNameWithOwner: registry, branchName: 'index' }, expectedHeadOid: s.base,
    message: { headline: `Publish ${path}`, body: `Policy: ${s.main}\nWorkflow: ${release.workflow}\nActor: ${release.actor}` },
    fileChanges: { additions: [{ path, contents: btoa(record) }] },
  }]);
  const current = await openIndex(policy(s));
  await assert.rejects(append(secret, policy(s), current, release), /already exists/);
  assert.deepEqual(s.grants, ['write']);
});

await test('no write grant for malformed releases, incomplete listings or a stale base', async t => {
  const s = github(t);
  const index = await openIndex(policy(s));
  for (const change of [{ subject: '..' }, { workflow: 'bad\nline' }, { actor: 'unknown' },
    { pin: { ...pin, yanked: true } }, { pin: { ...pin, version: '1.0.0+build' } },
    { pin: { ...pin, dependencies: { math: '*' } } }]) {
    await assert.rejects(append(secret, policy(s), index, { ...release, ...change }));
  }
  s.pages.get(`/repos/${registry}/git/trees/${s.base}`).truncated = true;
  await assert.rejects(append(secret, policy(s), index, release), /unavailable/);
  s.snapshot(s.base, s.files);
  s.head = s.next;
  await assert.rejects(append(secret, policy(s), index, release), /unavailable/);
  assert.deepEqual(s.grants, []);
});

await test('a pause invalidates in-flight mutations; policy changes require a fresh checkpoint', async t => {
  const s = github(t);
  s.snapshot(s.main, { 'publishers/packages/math.toml': 'original' });
  s.main = '1'.repeat(40);
  const original = { 'publishers/packages/math.toml': 'original', README: 'docs' };
  s.snapshot(s.main, original);
  const index = await openIndex(policy(s));
  s.beforeCommit = () => { s.head = '2'.repeat(40); s.message = 'Pause publication'; };
  await assert.rejects(append(secret, policy(s), index, release));
  assert.ok(!s.files[path]);
  await assert.rejects(openIndex(policy(s)), /unavailable/);
  s.message = `Policy: ${s.main}`;
  s.main = '3'.repeat(40);
  s.snapshot(s.main, { README: 'docs' });
  await assert.rejects(openIndex(policy(s)), /unavailable/);
  s.message = `Policy: ${'1'.repeat(40)}`;
  s.main = '4'.repeat(40);
  s.snapshot(s.main, { ...original, 'limits.toml': 'max-archive-bytes = 2048\n' });
  await assert.rejects(openIndex(policy(s)), /unavailable/);
  s.main = '3'.repeat(40);
  s.message = `Policy: ${s.main}\nPolicy: ${s.main}`;
  await assert.rejects(openIndex(policy(s)), /unavailable/);
});

await test('a successful mutation is not confirmation of the proposed tree', async t => {
  const s = github(t);
  s.afterCommit = () => { s.files['config.toml'] = 'format = 2\n'; };
  await assert.rejects(append(secret, policy(s), await openIndex(policy(s)), release), /not confirmed/);
  assert.equal(s.head, s.next);
});

await test('only the requested single-repository grant is usable', async t => {
  const s = github(t);
  assert.equal(await installationToken(secret, 'read'), 'read');
  for (const grant of [{ permissions: { contents: 'write' } }, { repositories: [] },
    { permissions: { contents: 'read', actions: 'read' } }, { repository_selection: 'all' },
    { expires_at: new Date().toISOString() }, { token: 'a\nb' }]) {
    s.grant = grant;
    await assert.rejects(installationToken(secret, 'read'), /installation/);
  }
  assert.throws(() => read('example/math', '', 'read'), /unavailable/);
  assert.equal(s.writes.length, 0);
});

await test('rate-limited reads back off without automatic retries', async t => {
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
  await assert.rejects(read('example/math'));
  await assert.rejects(read('example/math'));
  assert.equal(calls.mock.callCount(), 1);
});

await test('partial tilde and caret, prerelease opt-in and integer bounds', () => {
  requirement('^1, >=1.1.1-alpha.2', '1.1.1-alpha.10');
  requirement('~1.1', '1.1.7');
  requirement('>=1.0.0-99999999999999999999', '1.0.0-100000000000000000000');
  for (const [req, v] of [['~1.1, >=1.1.1-alpha.2', '1.1.1-alpha.10'], ['^0.1', '0.2.0'],
    ['*', '1.0.0-rc'], ['01'], ['18446744073709551616'], ['1.0.0-01'], ['1,'.repeat(32) + '1']]) {
    assert.throws(() => requirement(req, v));
  }
});
