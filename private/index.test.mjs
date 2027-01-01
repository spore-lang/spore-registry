import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { audit, checkHistory } from '../index.mjs';
import { rehearse } from '../publish.mjs';
import { describe, locks, registration } from './catalog.mjs';
import { Checkout, git, resolve } from './checkout.mjs';
import { scope } from './publish.mjs';
import { parseRecord, render } from './record.mjs';
import { describeTargets, legacyKind, targetCatalog } from './targets.mjs';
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

function publisher() {
  const rule = 'repository="example/math"\nrepository-id=1\nowner-id=2\ntype="package"\n[publish]\nworkflow="release.yml"\n';
  const tool = rule.replace('type="package"', 'type="application"\ndirectory=""');
  return { rule, tool };
}

await test('registration reserves one spelling across libraries, tools and platforms', async t => {
  const { repo, commit } = repository(t);
  const { rule, tool } = publisher();
  const base = commit({ 'config.toml': 'format=1' });
  commit({ 'publishers/packages/foo-bar.toml': rule, 'publishers/tools/foo-bar-extra.toml': tool });
  assert.equal(await audit(repo, base), 0);
  commit({ 'publishers/tools/foo-bar.toml': tool });
  await assert.rejects(audit(repo, base), /conflicts/);
  commit({ 'publishers/tools/foo-bar.toml': null, 'publishers/tools/foo_bar.toml': tool });
  await assert.rejects(audit(repo, base), /conflicts/);
  commit({ 'publishers/tools/foo_bar.toml': null,
    'publishers/packages/foo_bar.toml': rule.replace('"package"', '"platform"') });
  await assert.rejects(audit(repo, base), /packages\/foo_bar conflicts with packages\/foo-bar/);
});

await test('one reviewed upgrade retains legacy tool history and excludes a second registration', async t => {
  const { repo, commit } = repository(t);
  const { rule, tool } = publisher();
  const next = rule.replace('type="package"', 'targets=["library","tool"]');
  const owner = 'publishers/packages/math.toml', prior = 'publishers/tools/math.toml';
  const base = commit({ 'config.toml': 'format=1', [prior]: tool,
    'tools/math/1.2.3.toml': render({ ...pin, directory: '', yanked: true }) });
  commit({ [owner]: next });
  await assert.rejects(audit(repo, base, assert.fail), /conflicts/);
  commit({ [prior]: null });
  assert.equal(await audit(repo, base, assert.fail), 1);
  commit({ [owner]: rule });
  await assert.rejects(audit(repo, base, assert.fail), /conflicts/);
  for (const bad of ['[]', '["library","library"]', '["app"]']) {
    assert.throws(() => registration(encode(next.replace('["library","tool"]', bad)), false), /invalid registered targets/);
  }
  assert.throws(() => registration(encode(next), true), /invalid registered targets/);
});

await test('a withdrawn release only on the protected index still holds its spelling after revocation', async t => {
  const { repo, run, commit } = repository(t);
  const { rule } = publisher();
  const file = 'publishers/packages/foo_bar.toml';
  const base = commit({
    'config.toml': 'format=1', 'publish.toml': policy, [file]: rule,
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
  const { rule, tool } = publisher();
  const base = commit({ 'config.toml': 'format=1' });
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

await test('review rejects legacy maintainers directory and rehearse advances only the bare index', async t => {
  const { repo, run, commit } = repository(t);
  const source = repository(t);
  const rev = source.commit({ 'spore.toml': manifest, 'src/number.sp': 'pub fn number() -> Int { 1 }\n' });
  source.run('tag', 'v1.2.3', rev);
  const { rule } = publisher();
  for (const id of ['true', '1.0', '0', '18446744073709551616']) {
    assert.throws(() => registration(encode(rule.replace('owner-id=2', `owner-id=${id}`)), false));
  }
  const base = commit({ 'config.toml': 'format=1', 'publishers/packages/math.toml': rule });
  commit({ 'maintainers/legacy.asc': 'not allowed' });
  await assert.rejects(audit(repo, base), /legacy maintainers directory/);
  commit({ 'maintainers/legacy.asc': null });
  assert.equal(await audit(repo, base), 0);
  const main = commit({ 'publish.toml': 'format=1\nregistry="local"\n' });
  await assert.rejects(audit(repo, base), /scope/);
  run('branch', 'index');
  run('config', 'core.bare', 'true');
  const bare = join(repo, '.git');
  const publish = apply => rehearse(bare, 'packages/math', '1.2.3', rev, { 'local-source': source.repo, apply });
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

const read = name => readFileSync(new URL('./fixtures/volvox/' + name, import.meta.url), 'utf8');

await test('v0.2 releases survive a v1 dependency withdrawal and remain immutable in full review', async t => {
  const source = repository(t);
  const pf = { repository: 'example/basic-cli', type: 'platform' };
  const legacy = source.commit({
    'spore.toml': '[package]\nname="basic-cli"\nversion="0.0.1-alpha.3"\ntype="platform"\n' +
      '[platform]\ncontract-module="bridge"\nhost-module="native"\nadapter-function="connect"\n' +
      'target="console-v1"\nexposes=["cli"]\n',
    'src/bridge.sp': '# contract\n', 'src/native.sp': '# host\n', 'src/cli.sp': '# api\n',
  });
  const modules = await new Checkout(source.repo, legacy).sources(pf);
  const cli = await describe(modules, pf, 'basic-cli', '0.0.1-alpha.3', legacy);
  const rev = source.commit({
    'src/bridge.sp': null, 'src/native.sp': null, 'src/cli.sp': null,
    'spore.toml': read('spore.toml'), 'src/volvox.sp': read('src/volvox.sp'), 'cli/main.sp': read('cli/main.sp'),
    'spore.lock': read('spore.lock').replace(/v1:sha256:\w+/, 'v1:sha256:' + cli.sha256),
  });
  source.run('tag', 'v1.0.0', rev);
  const { rule } = publisher();
  const auth = rule.replace('example/math', 'example/volvox').replace('type="package"', 'targets=["library","tool"]');
  const pfPath = 'packages/basic-cli/0.0.1-alpha.3.toml';
  const { repo, commit } = repository(t);
  const initial = { 'config.toml': 'format=1', [pfPath]: render(cli),
    'publishers/packages/volvox.toml': auth };
  const base = commit(initial);
  const catalog = targetCatalog(new Checkout(repo, base), (name, pin) =>
    legacyKind(new Checkout(source.repo, pin.rev), name, pin));
  const result = await describeTargets(new Checkout(source.repo, rev), registration(encode(auth), false),
    'volvox', '1.0.0', catalog);
  const offline = repository(t);
  offline.commit({ ...initial, 'publish.toml': 'format=1\nregistry="local"\n' });
  offline.run('branch', 'index');
  offline.run('config', 'core.bare', 'true');
  const bare = join(offline.repo, '.git');
  const publish = apply => rehearse(bare, 'packages/volvox', '1.0.0', rev, { 'local-source': source.repo, apply });
  assert.equal(await publish(false), 'verified');
  assert.equal(existsSync(join(bare, 'v0.2')), false);
  const destination = kind => join(bare, 'v0.2', 'archives', result.targets[kind]['archive-sha256'],
    `volvox-1.0.0-${kind}.tar.gz`);
  const tip = resolve(bare, 'index');
  mkdirSync(dirname(destination('tool')), { recursive: true });
  writeFileSync(destination('tool'), 'corrupt');
  await assert.rejects(publish(true), /archive/);
  assert.equal(resolve(bare, 'index'), tip);
  assert.equal(readFileSync(destination('tool'), 'utf8'), 'corrupt');
  rmSync(destination('tool'));
  await publish(true);
  assert.equal(await publish(true), 'published');
  for (const kind of ['library', 'tool']) {
    const bytes = readFileSync(destination(kind));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), result.targets[kind]['archive-sha256']);
  }
  const record = 'releases/volvox/1.0.0.toml';
  const text = git(bare, ['show', 'index:' + record]).toString();
  assert.equal(text, render(result));
  const fetch = (_, sha, verify) => verify(new Checkout(source.repo, sha));
  const published = commit({ [record]: text });
  assert.equal(await audit(repo, base, fetch), 2);
  commit({ [pfPath]: render({ ...cli, yanked: true }) });
  assert.equal(await audit(repo, undefined, fetch), 2);
  await assert.rejects(audit(repo, base, fetch), /invalid legacy/);
  commit({ [record]: text.replace(result.targets.tool['archive-sha256'], 'c'.repeat(64)) });
  await assert.rejects(audit(repo, published, assert.fail), /immutable/);
  await assert.rejects(audit(repo, undefined, fetch), /metadata/);
  commit({ [record]: text.replace(result.targets.library.sha256, 'f'.repeat(64)) });
  await assert.rejects(audit(repo, published, assert.fail), /immutable/);
  await assert.rejects(audit(repo, undefined, fetch), /metadata/);
  commit({ [record]: text, 'tools/volvox/1.0.0.toml': render({ ...pin, version: '1.0.0', directory: '' }) });
  await assert.rejects(audit(repo, published, assert.fail), /duplicate release/);
});

await test('limits.toml validates schema and bounds per-release v0.2 archives in audit and rehearse', async t => {
  const source = repository(t);
  const rev = source.commit({
    'spore.toml': '[package]\nname="volvox"\nversion="1.0.0"\n[library]\npath="src"\nexposes=["volvox"]\n',
    'src/volvox.sp': read('src/volvox.sp'),
  });
  source.run('tag', 'v1.0.0', rev);
  const { rule } = publisher();
  const auth = rule.replace('example/math', 'example/volvox').replace('type="package"', 'targets=["library"]');
  const { repo, run, commit } = repository(t);
  const base = commit({
    'config.toml': 'format=1',
    'limits.toml': 'max-archive-bytes = 1048576\n',
    'publishers/packages/volvox.toml': auth,
  });
  assert.equal(await audit(repo, base), 0);
  for (const bad of ['max-archive-bytes = 0\n', 'max-archive-bytes = 1048576\nextra = 1\n']) {
    commit({ 'limits.toml': bad });
    await assert.rejects(audit(repo, base), /invalid registry limits/);
  }
  run('reset', '--hard', base);
  const catalog = targetCatalog(new Checkout(repo, base), () => assert.fail());
  const pin = await describeTargets(new Checkout(source.repo, rev), registration(encode(auth), false),
    'volvox', '1.0.0', catalog);
  const fetch = (_, sha, verify) => verify(new Checkout(source.repo, sha));
  const overLimit = commit({ 'limits.toml': 'max-archive-bytes = 100\n', 'releases/volvox/1.0.0.toml': render(pin) });
  await assert.rejects(audit(repo, base, fetch), /exceed 100 bytes limit/);
  run('reset', '--hard', overLimit);
  const tight = commit({ 'releases/volvox/1.0.0.toml': null, 'publish.toml': 'format=1\nregistry="local"\n' });
  run('branch', 'index');
  run('config', 'core.bare', 'true');
  const bare = join(repo, '.git');
  await assert.rejects(
    rehearse(bare, 'packages/volvox', '1.0.0', rev, { 'local-source': source.repo, apply: false }),
    /exceed 100 bytes limit/,
  );
  assert.equal(existsSync(join(bare, 'v0.2')), false);
  assert.equal(resolve(bare, 'index'), tight);
});
