import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createMessage, generateKey, sign } from 'openpgp';
import { audit, checkHistory } from '../index.mjs';
import { rehearse } from '../publish.mjs';
import { describe, locks, registration } from './catalog.mjs';
import { Checkout, git, resolve } from './checkout.mjs';
import { scope } from './publish.mjs';
import { parseRecord, render } from './record.mjs';
import { encode } from './validation.mjs';

const path = 'packages/math/1.2.3.toml';
const manifest = '[package]\nname="math"\nversion="1.2.3"\ntype="package"\n';
const checksum = 'e19d1a0de66e1b744bf8b5716d2504115b6fe1c4b75d8f218c20a69075d1dc90';
const pin = { version: '1.2.3', git: 'https://github.com/example/math', rev: 'd'.repeat(40), sha256: checksum };
const policy = `format=1\nregistry="${scope}"\n`;

function repository(t) {
  const repo = mkdtempSync(join(tmpdir(), 'registry-test-'));
  t.after(() => rmSync(repo, { recursive: true }));
  const run = (...args) => git(repo, args).toString().trimEnd();
  run('init', '--template=', '-q', '-b', 'main');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.org');
  const commit = (files, message = 'fixture') => {
    for (const [name, contents] of Object.entries(files)) {
      const file = join(repo, name);
      if (contents === null) { rmSync(file); continue; }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    run('add', '-A');
    run('commit', '--allow-empty', '-qm', message);
    return resolve(repo, 'HEAD');
  };
  return { repo, run, commit };
}

await test('review uses committed source blobs and rechecks new pins only', async t => {
  const { repo, commit } = repository(t);
  const base = commit({ 'config.toml': 'format=1' });
  const rev = commit({ 'spore.toml': manifest, 'src/number.sp': 'pub fn number() -> Int { 1 }\n', README: 'unrelated' });
  const original = commit({ [path]: render({ ...pin, rev }) });
  const fetch = (url, sha, verify) => {
    assert.equal(url, pin.git);
    assert.equal(sha, rev);
    return verify(new Checkout(repo, sha));
  };
  writeFileSync(join(repo, 'src/number.sp'), 'changed');
  assert.equal(await audit(repo, base, fetch), 1);
  assert.equal(await audit(repo, undefined, fetch), 1);
  commit({ [path]: render({ ...pin, rev, yanked: true }) });
  assert.equal(await audit(repo, original, assert.fail), 1);
  await assert.rejects(audit(repo, base, assert.fail), /already yanked/);
  commit({ [path]: render({ ...pin, rev, sha256: 'a'.repeat(64) }) });
  await assert.rejects(audit(repo, base, fetch), /metadata/);
  await assert.rejects(audit(repo, original, assert.fail), /immutable/);
  commit({ [path]: null });
  await assert.rejects(audit(repo, original, assert.fail), /removed/);
  symlinkSync('../spore.toml', join(repo, 'src/link.sp'));
  const linked = commit({});
  await assert.rejects(new Checkout(repo, linked).sources({ type: 'package' }), /irregular/);
});

await test('the compiler requirement is checked and hashed with the source, outside the index record', async () => {
  const rule = { repository: 'example/math', type: 'package' };
  const files = new Map([['src/number.sp', encode('pub fn number() -> Int { 1 }\n')]]);
  const verify = line => {
    files.set('spore.toml', encode(manifest + line + '\n'));
    return describe(files, rule, 'math', pin.version, pin.rev);
  };
  const result = await verify('requires-spore=">=0.0.1-alpha.3"');
  assert.deepEqual(result, {
    ...pin, dependencies: {}, sha256: '35b0a13b43a4703fc261406b8320fd80e2daddd7b41f08fcc162261968a25dfb',
  });
  const bounded = await verify('requires-spore=">=0.0.1-alpha.3, <1"');
  assert.notEqual(bounded.sha256, result.sha256);
  for (const bad of ['true', '""', '"invalid"', '"1.x"', '"1.2.3+build"', '">=0.0.1-alpha.03"']) {
    await assert.rejects(verify('requires-spore=' + bad), /requirement|version|prerelease/);
  }
  await assert.rejects(verify('requires-spore="1"\nunknown=true'), /unexpected package identity/);
});

const catalog = value => new Map([[path, value]]);

await test('one-way yanks never change a pin or permit replacement', () => {
  const old = catalog(pin);
  const withdrawn = catalog({ ...pin, yanked: true });
  checkHistory(withdrawn, old);
  assert.throws(() => checkHistory(old, withdrawn));
  assert.throws(() => checkHistory(catalog({ ...pin, rev: '0'.repeat(40), yanked: true }), old));
  for (const extra of ['yanked = 1', 'install = "script"', 'git = "local"']) {
    assert.throws(() => parseRecord(path, encode(render(pin) + extra)));
  }
});

await test('activation, a policy change, full backfill and rollback require a real pause', async t => {
  const { repo, run, commit } = repository(t);
  const remote = 'refs/remotes/origin/index';
  const base = commit({ 'config.toml': 'format=1', [path]: render(pin) });
  const active = commit({ 'publish.toml': policy });
  const check = ref => audit(repo, ref, assert.fail);
  run('tag', remote, base);
  await assert.rejects(check(base), /refs\/remotes\/origin\/index/);
  run('tag', '-d', remote);
  run('update-ref', remote, base);
  await assert.rejects(check(base), /pause/);
  run('switch', '-q', '-c', 'index', base);
  run('update-ref', remote, commit({}, 'Pause publication'));
  run('switch', '-q', 'main');
  assert.equal(await check(base), 1);
  const second = 'packages/math/1.2.4.toml';
  const yanked = render({ ...pin, version: '1.2.4', yanked: true });
  run('switch', '-q', 'index');
  run('update-ref', remote, commit({ [second]: yanked }, 'Pause publication'));
  run('switch', '-q', 'main');
  const docs = commit({ README: 'unrelated' });
  assert.equal(await check(active), 1);
  commit({ 'publish.toml': policy + '# new policy bytes\n' });
  await assert.rejects(check(docs), /pause/);
  run('switch', '-q', 'index');
  run('update-ref', remote, commit({}, 'Pause publication'));
  run('switch', '-q', 'main');
  assert.equal(await check(docs), 1);
  commit({ 'publish.toml': null });
  await assert.rejects(check(active), /match the protected index/);
  commit({ 'publish.toml': policy, [second]: yanked + '# extra bytes\n' });
  await assert.rejects(check(active), /match the protected index/);
  const backfill = commit({ [second]: yanked });
  await assert.rejects(check(base), /separately/);
  assert.equal(await check(active), 2);
  const retired = commit({ 'publish.toml': null });
  assert.equal(await check(backfill), 2);
  await assert.rejects(check(base), /already yanked/);
  commit({ [second]: render({ ...pin, version: '1.2.4' }) });
  await assert.rejects(check(retired), /immutable/);
});

await test('a tool requires its exact entry, directory, active pin and committed lock', async () => {
  const rule = { repository: 'example/tools', type: 'application', directory: 'apps/calc' };
  const app = '[package]\nname="calc"\nversion="1.0.0"\ntype="application"\n[project]\nplatform="math"\ndefault-entry="app"\n[entries.app]\npath="main.sp"\nbinding="main"\n[dependencies]\nmath="1"\n';
  const lock = 'format=1\n[root]\nmath="1"\n[packages.math]\n' + render(pin);
  const files = new Map([['spore.toml', encode(app)], ['src/main.sp', encode('entry')], ['spore.lock', encode(lock)]]);
  const verify = record => describe(files, rule, 'calc', '1.0.0', 'b'.repeat(40), { record: p => p === path && record });
  const result = await verify(pin);
  assert.equal(result.directory, rule.directory);
  await assert.rejects(verify({ ...pin, yanked: true }), /withdrawn/);
  await assert.rejects(verify({ ...pin, rev: 'a'.repeat(40) }), /differs/);
  files.set('spore.lock', encode(lock + '# changed bytes\n'));
  assert.notEqual((await verify(pin)).sha256, result.sha256);
  files.set('spore.toml', encode(app.replace('main.sp', 'missing.sp')));
  await assert.rejects(verify(pin), /entry/);
  files.delete('spore.lock');
  await assert.rejects(verify(pin), /tool lock/);
});

await test('check every edge in a diamond, reject cycles and unused pins', async () => {
  const deps = { math: '1', other: '*' };
  const packages = { math: { ...pin }, other: { ...pin, dependencies: { math: '1' } } };
  const verify = () => locks('tool', deps, { format: 1n, root: deps, packages }, {
    record: p => packages[p.split('/')[1]],
  });
  await verify();
  packages.other.dependencies.math = '2';
  await assert.rejects(verify(), /unsatisfied/);
  packages.other.dependencies.math = '1';
  packages.math.dependencies = { other: '*' };
  await assert.rejects(verify(), /cycle/);
  delete packages.math.dependencies;
  packages.unused = pin;
  await assert.rejects(verify(), /unused/);
});

async function publisher() {
  const keys = await generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs: [{ name: 'Test' }], format: 'object' });
  const key = keys.publicKey.getFingerprint().toUpperCase();
  const rule = `repository="example/math"\nrepository-id=1\nowner-id=2\ntype="package"\n[publish]\nkeys=["${key}"]\n`;
  const tool = rule.replace('type="package"', 'type="application"\ndirectory=""');
  return { keys, rule, tool, publicPath: `maintainers/${key}.asc` };
}

await test('libraries and platforms share a namespace; tools and longer names remain independent', async t => {
  const { repo, commit } = repository(t);
  const { keys, rule, tool, publicPath } = await publisher();
  const base = commit({ 'config.toml': 'format=1', [publicPath]: keys.publicKey.armor() });
  commit({
    'publishers/packages/foo-bar.toml': rule,
    'publishers/tools/foo-bar.toml': tool,
    'publishers/packages/foo-bar-extra.toml': rule,
    'publishers/tools/foo_bar_extra.toml': tool,
  });
  assert.equal(await audit(repo, base), 0);
  commit({ 'publishers/packages/foo_bar.toml': rule.replace('"package"', '"platform"') });
  await assert.rejects(audit(repo, base), /packages\/foo_bar conflicts with packages\/foo-bar/);
  commit({ 'publishers/packages/foo_bar.toml': null, 'publishers/tools/foo_bar.toml': tool });
  await assert.rejects(audit(repo, base), /tools\/foo_bar conflicts with tools\/foo-bar/);
});

await test('a withdrawn release only on the protected index still holds its spelling after revocation', async t => {
  const { repo, run, commit } = repository(t);
  const { keys, rule, publicPath } = await publisher();
  const file = 'publishers/packages/foo_bar.toml';
  const base = commit({
    'config.toml': 'format=1', 'publish.toml': policy, [publicPath]: keys.publicKey.armor(), [file]: rule,
  });
  run('switch', '-q', '-c', 'index');
  commit({ 'packages/foo_bar/1.2.3.toml': render({ ...pin, yanked: true }) });
  run('update-ref', 'refs/remotes/origin/index', commit({}, 'Pause publication'));
  run('switch', '-q', 'main');
  const revoked = commit({ [file]: null });
  assert.equal(await audit(repo, base, assert.fail), 0);
  commit({ 'publishers/packages/foo-bar.toml': rule });
  for (const ref of [revoked, undefined]) {
    await assert.rejects(audit(repo, ref, assert.fail), /packages\/foo_bar conflicts with packages\/foo-bar/);
  }
});

await test('core names require the official organization and numeric owner, not just a prefix', async t => {
  const { repo, commit } = repository(t);
  const { keys, rule, tool, publicPath } = await publisher();
  const base = commit({ 'config.toml': 'format=1', [publicPath]: keys.publicKey.armor() });
  const file = 'publishers/packages/spore_lsp.toml';
  const official = rule.replace('example/', 'spore-lang/').replace('owner-id=2', 'owner-id=272224556');
  commit({ [file]: official, 'publishers/packages/spore-helper.toml': rule });
  assert.equal(await audit(repo, base), 0);
  commit({ [file]: rule.replace('example/', 'spore-lang/') });
  await assert.rejects(audit(repo, base), /reserved name: packages\/spore_lsp/);
  commit({ [file]: official.replace('spore-lang/', 'spore-lang-copy/') });
  await assert.rejects(audit(repo, base), /reserved name: packages\/spore_lsp/);
  commit({ [file]: null, 'publishers/tools/spx.toml': tool });
  await assert.rejects(audit(repo, base), /reserved name: tools\/spx/);
  commit({ 'publishers/tools/spx.toml': null, 'packages/std/1.2.3.toml': render(pin) });
  await assert.rejects(audit(repo, base, assert.fail), /reserved name: packages\/std/);
});

await test('review requires a registered public key; local verification advances only the bare index', async t => {
  const { repo, run, commit } = repository(t);
  const source = repository(t);
  const rev = source.commit({ 'spore.toml': manifest, 'src/number.sp': 'pub fn number() -> Int { 1 }\n' });
  const { keys, rule, publicPath } = await publisher();
  for (const id of ['true', '1.0', '0', '18446744073709551616']) {
    assert.throws(() => registration(encode(rule.replace('owner-id=2', `owner-id=${id}`)), false));
  }
  const base = commit({ 'config.toml': 'format=1', 'publishers/packages/math.toml': rule });
  await assert.rejects(audit(repo, base), /missing public key/);
  commit({ [publicPath]: keys.publicKey.armor().repeat(2) });
  await assert.rejects(audit(repo, base), /one public key/);
  commit({ [publicPath]: keys.publicKey.armor() });
  assert.equal(await audit(repo, base), 0);
  const main = commit({ 'publish.toml': 'format=1\nregistry="local"\n' });
  await assert.rejects(audit(repo, base), /scope/);
  run('branch', 'index');
  run('config', 'core.bare', 'true');
  const bare = join(repo, '.git');
  const tag = 'spore/packages/math/v1.2.3';
  const digest = createHash('sha256').update(rule).digest('hex');
  const payload = `object ${rev}\ntype commit\ntag ${tag}\ntagger Test <test@example.org> 1700000000 +0000\n\n` +
    `spore-publish-v1\nregistry local\nregistration ${digest}\nsource ${checksum}\n`;
  const message = await createMessage({ binary: encode(payload) });
  const signature = await sign({ message, signingKeys: keys.privateKey, detached: true });
  const id = git(source.repo, ['hash-object', '-t', 'tag', '-w', '--stdin'], payload + signature).toString().trim();
  source.run('update-ref', `refs/tags/${tag}`, id);
  const publish = apply => rehearse(bare, 'packages/math', '1.2.3', id, { 'local-source': source.repo, apply });
  assert.equal(await publish(false), 'verified');
  assert.equal(resolve(bare, 'index'), main);
  const added = await publish(true);
  assert.equal(await publish(true), 'published');
  assert.equal(resolve(bare, 'index'), added);
  assert.equal(resolve(bare, 'index^'), main);
  assert.equal(resolve(bare, 'main'), main);
  const record = await new Checkout(bare, 'index').record(path);
  assert.deepEqual({ ...record }, { ...pin, rev });
});
