import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Snapshot } from './git.mjs';
import { checkRoot, describeTargets, project, targetCatalog } from './targets.mjs';
import { parseRecord, releasePath, render } from './record.mjs';
import { encode } from './validation.mjs';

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

await test('one package release, independently recoverable library and tool digests', async () => {
  const pin = await describe(files);
  assert.equal(pin.targets.library.sha256, '123b06e16dcc4995c4ff71808c5de3a3caf099c6de7ae7fc114d54ef761e4bee');
  assert.equal(pin.targets.tool.sha256, 'f2be523a7f3a9b40eb21bf61e3a8902c697ca4fc5a30d1f64e68dd72e8a31923');
  assert.equal(pin.sha256, 'f0f857acc23ac62e708dcff9ba27d1ee34dec6ab47031a4cbdfb641a79d4b407');
  const path = releasePath('packages/volvox', pin);
  assert.equal(path, 'releases/volvox/1.0.0.toml');
  const decoded = parseRecord(path, encode(render(pin)));
  assert.equal(render(decoded), render(pin));
  assert.deepEqual(Object.keys(decoded.targets.library).sort(), ['exposes', 'path', 'sha256']);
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
  const platformOnly = await describeTargets(fixture({
    ...app, 'spore.toml': manifest.split('[library]')[0] + '[platform]' + app['spore.toml'].split('[platform]')[1],
    'spore.lock': 'ignored',
  }), { ...rule, targets: ['platform'] }, 'volvox', '1.0.0', {});
  assert.equal(platformOnly.targets.platform.sha256, sha256);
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
  await assert.rejects(describe({ ...app, 'spore.lock': 'format = 2' }), /invalid tool lock/);
});
