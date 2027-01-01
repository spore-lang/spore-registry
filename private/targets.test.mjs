import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { unpackTar } from 'modern-tar';
import { Snapshot } from './git.mjs';
import { checkRoot, describeTargets, project, targetCatalog } from './targets.mjs';
import { parseRecord, releasePath, render } from './record.mjs';
import { encode, toml } from './validation.mjs';

const rule = { repository: 'example/volvox', targets: ['library', 'tool'] };
const read = file => readFileSync(new URL('./fixtures/volvox/' + file, import.meta.url), 'utf8');
const manifest = read('spore.toml');
const library = read('src/volvox.sp');
const cli = read('cli/main.sp');
const platform = { version: '0.0.1-alpha.3', sha256: 'd9e75a2be04a719e558bad6acfb6c2c3530c35ea363906bc36074cbb8f0048eb' };
const platformPath = 'packages/basic-cli/0.0.1-alpha.3.toml';
const catalog = {
  record: path => path === platformPath ? platform : undefined,
  legacyKind: () => 'platform',
  hasLibrary: () => false,
};

function fixture(files) {
  const source = new Snapshot(rule.repository, 'f'.repeat(40));
  source.directory = dir => new Map(Object.keys(files)
    .filter(name => name.startsWith(dir + '/')).map(name => [name.slice(dir.length + 1), null]));
  source.file = name => {
    assert.ok(Object.hasOwn(files, name), 'unexpected read: ' + name);
    return encode(files[name]);
  };
  return source;
}
const describe = (input, index = catalog, version = '1.0.0') =>
  describeTargets(fixture(input), rule, 'volvox', version, index);

const files = { 'spore.toml': manifest, 'src/volvox.sp': library, 'cli/main.sp': cli, 'spore.lock': read('spore.lock') };

await test('Volvox archives contain one projected manifest each and only the tool lock travels', async () => {
  const archives = new Map();
  const pin = await describeTargets(fixture(files), rule, 'volvox', '1.0.0', catalog, archives);
  assert.equal(archives.size, 2);
  assert.equal(pin.targets.library['archive-sha256'], '9eced3c59085011c32708936ee4ea8a8cb116483356816e45d038e024511ad80');
  assert.equal(pin.targets.tool['archive-sha256'], '0ffd6a98625293fd9a8631bf835143f26d0d59828d0089852f257ffafa1c0281');
  const original = toml(encode(manifest));
  for (const kind of ['library', 'tool']) {
    const target = pin.targets[kind];
    const stem = `volvox-1.0.0-${kind}`;
    const data = archives.get(`v0.2/archives/${target['archive-sha256']}/${stem}.tar.gz`);
    assert.equal(createHash('sha256').update(data).digest('hex'), target['archive-sha256']);
    assert.equal(BigInt(data.length), target['archive-size']);
    const entries = await unpackTar(gunzipSync(data));
    const paths = kind === 'library' ? ['spore.toml', 'src/volvox.sp'] : ['cli/main.sp', 'spore.lock', 'spore.toml'];
    assert.deepEqual(entries.map(e => e.header.name), paths.map(p => stem + '/' + p));
    const bytes = path => entries[paths.indexOf(path)].data;
    const projected = toml(bytes('spore.toml'));
    assert.deepEqual(Object.keys(projected), ['package', kind]);
    assert.deepEqual(projected.package, original.package);
    assert.deepEqual(projected[kind], original[kind]);
    assert.deepEqual(bytes(kind === 'library' ? 'src/volvox.sp' : 'cli/main.sp'), encode(kind === 'library' ? library : cli));
    if (kind === 'tool') {
      const lock = toml(bytes('spore.lock'));
      assert.deepEqual(Object.keys(lock.roots), ['tool']);
      assert.deepEqual(lock.roots.tool, toml(encode(files['spore.lock'])).roots.tool);
    }
  }
  const edited = await describe({ ...files, 'cli/main.sp': cli + '# CLI only\n' });
  assert.equal(edited.targets.library['archive-sha256'], pin.targets.library['archive-sha256']);
  assert.notEqual(edited.targets.tool['archive-sha256'], pin.targets.tool['archive-sha256']);
  const simpler = await describe({ ...files, 'spore.lock': files['spore.lock'].replace('[roots.library.packages]', '') });
  assert.equal(simpler.targets.tool['archive-sha256'], pin.targets.tool['archive-sha256']);
});

await test('archive metadata is mandatory in the index and cannot be supplied by the publisher', async () => {
  const pin = await describe(files);
  const path = releasePath('packages/volvox', pin);
  for (const bad of [
    { 'archive-sha256': undefined }, { 'archive-sha256': 'wrong' }, { 'archive-size': '1' },
    { 'archive-size': 0n }, { url: 'https://example.org/other.tar.gz' },
  ]) {
    const invalid = structuredClone(pin);
    Object.assign(invalid.targets.tool, bad);
    assert.throws(() => releasePath('packages/volvox', invalid));
  }
  assert.throws(() => parseRecord(path, encode(render(pin).replace(/^archive-size = .*$/m, ''))));
  await assert.rejects(describe({ ...files, 'spore.toml': manifest + 'archive-size = 240\n' }), /unexpected target field/);
});

await test('one package release, independently recoverable library and tool digests', async () => {
  const pin = await describe(files);
  assert.equal(pin.targets.library.sha256, '6cbdabdc2c51ada08bb4d30dfb4361e3d92f23bc252142a3eb2887808f622d32');
  assert.equal(pin.targets.tool.sha256, '179fbf31c51afe7dd03997c3d494497f90eefaaf04531264b16552b03f013b93');
  assert.equal(pin.sha256, '3136f5bde3f613744d31bebe99c695725dc7da4eeb83a7ccba60ea259d605f6c');
  const path = releasePath('packages/volvox', pin);
  assert.equal(path, 'releases/volvox/1.0.0.toml');
  const decoded = parseRecord(path, encode(render(pin)));
  assert.equal(render(decoded), render(pin));
  assert.deepEqual(Object.keys(decoded.targets.library).sort(), ['archive-sha256', 'archive-size', 'exposes', 'path', 'sha256']);
  const only = fixture({ 'src/volvox.sp': library });
  const content = await project(only, 'library', decoded.targets.library);
  assert.deepEqual([...content.files.keys()], ['src/volvox.sp', 'target.json']);
  await assert.rejects(project(fixture({ 'src/volvox.sp': library + '\n' }), 'library', decoded.targets.library),
    /checksum mismatch/);
  const edited = await describe({ ...files, 'cli/main.sp': cli + '# changed\n' });
  assert.equal(edited.targets.library.sha256, pin.targets.library.sha256);
  assert.notEqual(edited.targets.tool.sha256, pin.targets.tool.sha256);
  assert.notEqual(edited.sha256, pin.sha256);
  const moved = await describe({ ...files, 'spore.toml': manifest.replace('cli/main', 'bin/main'), 'bin/main.sp': cli });
  assert.equal(moved.targets.library.sha256, pin.targets.library.sha256);
  assert.notEqual(moved.targets.tool.sha256, pin.targets.tool.sha256);
  const changed = { ...platform, sha256: 'd'.repeat(64) };
  const locked = await describe({ ...files, 'spore.lock': files['spore.lock'].replace(platform.sha256, changed.sha256) },
    { ...catalog, record: p => p === platformPath && changed });
  assert.equal(locked.targets.library.sha256, pin.targets.library.sha256);
  assert.notEqual(locked.targets.tool.sha256, pin.targets.tool.sha256);
  const next = await describe({
    ...files, 'spore.toml': manifest.replace('1.0.0', '1.0.1').replace('alpha.3', 'alpha.4'),
    'spore.lock': files['spore.lock'].replace('1.0.0', '1.0.1').replace('alpha.3', 'alpha.4'),
  }, { ...catalog, record: p => p === platformPath.replace('alpha.3', 'alpha.4') &&
    { ...platform, version: '0.0.1-alpha.4' } }, '1.0.1');
  assert.equal(next.targets.library.sha256, pin.targets.library.sha256);
  assert.notEqual(next.targets.tool.sha256, pin.targets.tool.sha256);
  assert.throws(() => parseRecord('packages/volvox/1.0.0.toml', encode(render(pin))));
  assert.throws(() => releasePath('tools/volvox', pin));
  assert.throws(() => parseRecord(path, encode(render({ ...pin, targets: { extra: {} } }))));
  assert.throws(() => parseRecord(path, encode(render({ ...pin, format: 2n }))));
});

await test('a same-package library is pinned by version and bytes, never resolved from the registry', async () => {
  const edit = text => describe({ ...files, 'spore.lock': text });
  const lock = files['spore.lock'];
  await assert.rejects(edit(lock.replace('1.0.0', '1.0.1')), /unsatisfied/);
  await assert.rejects(edit(lock.replace('sha256:', 'sha256:0')), /same-release/);
  await assert.rejects(edit(lock.replace('roots.tool.packages.volvox', 'roots.tool.packages.other')), /missing/);
  await assert.rejects(edit(lock.replace('platform = ', 'library = ')), /missing target digest/);
  await assert.rejects(edit(lock.replace('roots.library.packages', 'roots.unknown.packages')), /unknown lock root/);
  await assert.rejects(edit(lock + '[roots.library.packages.extra]\nversion = "0.1.0"\n'), /unused/);
  await assert.rejects(describe({ ...files, 'src/volvox.sp': library + '\n' }), /same-release/);
  await assert.rejects(describe(files, { ...catalog, record: () => undefined }), /invalid legacy/);
  await assert.rejects(describe(files, { ...catalog, legacyKind: () => 'library' }), /invalid legacy/);
  await assert.rejects(describe(files, { ...catalog, record: p => p === platformPath && { ...platform, yanked: true } }),
    /invalid legacy/);
});

await test('only declared, independently scoped inputs enter a release', async () => {
  const change = m => describe({ ...files, 'spore.toml': m });
  for (const m of [
    manifest + '[dependencies]\njson="1"\n', manifest.replace('"src"', '"../src"'),
    manifest.replace('cli/main', 'src/main'), manifest.replace('cli/main', 'src/cli/main'), manifest.replace('cli/main', '/home/main'),
    manifest.replace('cli/main', 'cli/../main'), manifest.replace('cli/main.sp', 'cli/unknown.sp'),
    manifest.replace('["volvox"]', '["absent"]'), manifest + '[tool.dependencies]\nvolvox="1"\n',
    manifest + '[library.dependencies]\nother={path="../other"}\n',
    manifest + '[tool.dependencies]\njson="^1"\n', manifest.replace('basic-cli', 'volvox'),
    manifest.replace('entry =', 'command ='), manifest.replace('1.0.0', '2.0.0'),
  ]) { await assert.rejects(change(m)); }
  await assert.rejects(describeTargets(fixture(files), { ...rule, targets: ['library'] }, 'volvox', '1.0.0', catalog),
    /unregistered target/);
  const solo = await describe({ 'spore.toml': manifest.split('[tool]')[0], 'src/volvox.sp': library });
  assert.deepEqual(Object.keys(solo.targets), ['library']);
  await assert.rejects(change(manifest.split('[tool]')[0] + '[library.dependencies]\nother="1"\n'), /unregistered/);
});

await test('one version per dependency per root, including diamonds, cycles and distinct platform edges', async () => {
  const digest = 'd'.repeat(64);
  const targets = { library: { dependencies: { a: '1', b: '1' } } };
  const leaf = { sha256: digest };
  const a = { sha256: digest, dependencies: { b: '^1' } };
  const index = { record: p => ({ targets: { library: p.includes('/a/') ? a : leaf } }) };
  const pin = { version: '1.1.0', library: 'sha256:' + digest };
  const verify = () => checkRoot('volvox', '1.0.0', targets, 'library', { packages: { a: pin, b: pin } }, index);
  await verify();
  targets.library.dependencies.b = '2';
  await assert.rejects(verify(), /unsatisfied/);
  targets.library.dependencies.b = '1';
  leaf.dependencies = { a: '*' };
  await assert.rejects(verify(), /cycle/);
  delete leaf.dependencies;
  await assert.rejects(checkRoot('volvox', '1.0.0', targets, 'library', { packages: { a: pin, b: pin } },
    { record: () => ({ targets: { platform: a } }) }), /missing/);
});

await test('a library consumer can publish and verify its lock with only the library record available', async () => {
  const pin = await describe(files);
  const consumer = fixture({
    'spore.toml': '[package]\nname="inference"\nversion="0.1.0"\n[library]\npath="src"\n[library.dependencies]\nvolvox="1"\n',
    'src/model.sp': 'import volvox;\n',
  });
  const index = targetCatalog({
    directory(dir) {
      assert.equal(dir, 'releases/volvox');
      return new Map([['1.0.0.toml', null]]);
    },
    record(path) {
      assert.equal(path, 'releases/volvox/1.0.0.toml');
      return pin;
    },
  }, assert.fail);
  const result = await describeTargets(consumer, { repository: 'example/inference', targets: ['library'] },
    'inference', '0.1.0', index);
  const root = { packages: { volvox: { version: '1.0.0', library: 'sha256:' + pin.targets.library.sha256 } } };
  const verify = () => checkRoot('inference', '0.1.0', result.targets, 'library', root, index);
  await verify();
  root.packages.volvox.tool = 'sha256:' + pin.targets.tool.sha256;
  await assert.rejects(verify(), /unused/);
  delete root.packages.volvox.tool;
  pin.yanked = true;
  await assert.rejects(verify(), /withdrawn/);
});

await test('a tool may select its own platform with a separate digest under the same version', async () => {
  const pf = { path: 'host', 'contract-module': 'bridge', 'adapter-function': 'connect',
    'host-module': 'native', target: 'console-v1', exposes: ['cli'] };
  const app = {
    ...files, 'host/bridge.sp': '# contract\n', 'host/native.sp': '# host\n', 'host/cli.sp': '# api\n',
    'spore.toml': manifest.replace('basic-cli', 'volvox').replace('0.0.1-alpha.3', '1.0.0') +
      '[platform]\n' + Object.entries(pf).map(([k, v]) => k + '=' + JSON.stringify(v)).join('\n'),
  };
  const { sha256 } = await project(fixture(app), 'platform', pf);
  app['spore.lock'] = files['spore.lock'].split('[roots.tool.packages.basic-cli]')[0] + `platform="sha256:${sha256}"\n`;
  const archives = new Map();
  const platformOnly = await describeTargets(fixture({
    ...app, 'spore.toml': manifest.split('[library]')[0] + '[platform]' + app['spore.toml'].split('[platform]')[1],
    'spore.lock': 'ignored',
  }), { ...rule, targets: ['platform'] }, 'volvox', '1.0.0', {}, archives);
  assert.equal(platformOnly.targets.platform.sha256, sha256);
  const platformKey = `v0.2/archives/${platformOnly.targets.platform['archive-sha256']}/volvox-1.0.0-platform.tar.gz`;
  const entries = await unpackTar(gunzipSync(archives.get(platformKey)));
  assert.deepEqual(entries.map(e => e.header.name), ['host/bridge.sp', 'host/cli.sp', 'host/native.sp', 'spore.toml']
    .map(path => 'volvox-1.0.0-platform/' + path));
  const verify = () => describeTargets(fixture(app), { ...rule, targets: [...rule.targets, 'platform'] },
    'volvox', '1.0.0', { record: assert.fail });
  const pin = await verify();
  assert.equal(pin.targets.platform.sha256, sha256);
  assert.equal(pin.targets.library.sha256, (await describe(files)).targets.library.sha256);
  parseRecord(releasePath('packages/volvox', pin), encode(render(pin)));
  app['spore.toml'] = app['spore.toml'].replace('["cli"]', '["native"]');
  await assert.rejects(verify(), /platform exports/);
});

await test('a standalone tool locks only its platform and rejects a stale own-library pin', async () => {
  const app = {
    'spore.toml': manifest.replace(/\[library\][\s\S]*?\[tool\]/, '[tool]'),
    'spore.lock': files['spore.lock'].replace(/\[roots.library[\s\S]*?\[roots.tool.packages.basic-cli\]/,
      '[roots.tool.packages.basic-cli]'),
    'cli/main.sp': 'import cli;\n',
  };
  const pin = await describe(app);
  assert.deepEqual(Object.keys(pin.targets), ['tool']);
  await assert.rejects(describe({ ...app, 'spore.lock': files['spore.lock'].replace('[roots.library.packages]', '') }),
    /unused target pin/);
  await assert.rejects(describe({ ...app, 'spore.lock': 'format = "0.2"' }), /invalid tool lock/);
  await assert.rejects(describe({ ...app, 'spore.lock': app['spore.lock'].replace('format = "0.2"', 'format = 2') }),
    /invalid tool lock/);
});

await test('describeTargets enforces the combined per-release archive size limit across targets', async () => {
  const archives = new Map();
  await describeTargets(fixture(files), rule, 'volvox', '1.0.0', catalog, archives);
  const combined = [...archives.values()].reduce((sum, bytes) => sum + BigInt(bytes.length), 0n);
  await describeTargets(fixture(files), rule, 'volvox', '1.0.0', catalog, undefined, { maxArchiveBytes: combined });
  await assert.rejects(
    describeTargets(fixture(files), rule, 'volvox', '1.0.0', catalog, undefined, { maxArchiveBytes: combined - 1n }),
    /exceed .* bytes limit/,
  );
});
