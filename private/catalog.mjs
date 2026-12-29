import { ascii, dependencies, directoryPattern, namePattern, repositoryPattern } from './record.mjs';
import { decode, encode, exact, hash, requireValid as check, same, table, toml } from './validation.mjs';
import { requirement, version } from './versions.mjs';

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const nonempty = v => typeof v === 'string' && v.length > 0;
const validId = v => typeof v === 'bigint' && v > 0n && v < 2n ** 64n;

export function registration(bytes, tool) {
  const rule = toml(bytes);
  const fields = ['repository', 'repository-id', 'owner-id', 'type', 'publish'];
  if (tool) { fields.push('directory'); }
  check(exact(rule, fields) && exact(rule.publish, ['keys']) && validId(rule['repository-id']) &&
    validId(rule['owner-id']) && nonempty(rule.repository) && repositoryPattern.test(rule.repository),
    'invalid registration');
  check(tool ? rule.type === 'application' && typeof rule.directory === 'string' && directoryPattern.test(rule.directory)
    : ['package', 'platform'].includes(rule.type), 'invalid registered type or directory');
  const keys = rule.publish.keys;
  check(Array.isArray(keys) && keys.length && keys.every(k => nonempty(k) && /^[A-F0-9]{40}$/.test(k)),
    'invalid signing keys');
  return rule;
}

export function checkFormat(bytes) {
  const config = toml(bytes);
  check(exact(config, ['format']) && config.format === 1n, 'invalid index format');
}

export async function locks(name, deps, lock, catalog) {
  check(exact(lock, ['format', 'root', 'packages']) && lock.format === 1n && same(deps, lock.root) &&
    table(lock.packages), 'invalid registry-only tool lock');
  const active = new Set(), done = new Set();
  async function visit(edges) {
    for (const [dep, req] of Object.entries(edges)) {
      check(namePattern.test(dep) && dep !== name && Object.hasOwn(lock.packages, dep), 'invalid tool pin');
      const pin = lock.packages[dep];
      check(table(pin) && nonempty(pin.version), 'missing pinned version');
      // A shared dependency still has to satisfy every incoming edge.
      requirement(req, pin.version);
      if (done.has(dep)) { continue; }
      check(!active.has(dep), 'dependency cycle');
      active.add(dep);
      const live = await catalog.record(`packages/${dep}/${pin.version}.toml`);
      check(live && !live.yanked && !Object.hasOwn(pin, 'yanked'), 'withdrawn or missing dependency');
      const { yanked: _yanked, ...record } = live;
      check(same({ dependencies: {}, ...record }, { dependencies: {}, ...pin }), 'tool lock differs from registry');
      if (pin.dependencies) { await visit(pin.dependencies); }
      active.delete(dep);
      done.add(dep);
    }
  }
  await visit(deps);
  check(done.size === Object.keys(lock.packages).length, 'unused tool pins');
}

function platform(data, files) {
  const fields = ['contract-module', 'adapter-function', 'host-module', 'target', 'exposes'];
  check(exact(data, fields) && fields.slice(0, 4).every(k => nonempty(data[k])), 'invalid platform');
  const host = data['host-module'], contract = data['contract-module'];
  check(identifier.test(data['adapter-function']) && Array.isArray(data.exposes) && host !== contract &&
    !data.exposes.includes(host) && [host, contract, ...data.exposes].every(x => nonempty(x) && files.has(`src/${x}.sp`)),
    'invalid platform exports');
}

async function checksum(files, tool) {
  const chunks = [encode(tool ? 'spore-tool-v1\0' : 'spore-package-v1\0')];
  for (const path of [...files.keys()].sort(ascii)) {
    const bytes = files.get(path);
    if (path.startsWith('src/')) {
      const module = path.slice(4, -3);
      check(identifier.test(module) && !['os', 'builtin', 'task'].includes(module), 'invalid module');
      decode(bytes);
    }
    for (const part of [encode(path), bytes]) {
      const size = new Uint8Array(8);
      new DataView(size.buffer).setBigUint64(0, BigInt(part.length));
      chunks.push(size, part);
    }
  }
  return hash('SHA-256', await new Blob(chunks).arrayBuffer());
}

export async function describe(files, rule, name, release, rev, catalog) {
  const tool = rule.type === 'application';
  check(files.has('spore.toml') && (!tool || files.has('spore.lock')) && files.size > (tool ? 2 : 1),
    'missing manifest, tool lock or modules');
  version(release);
  const m = toml(files.get('spore.toml'));
  const fields = ['name', 'version', 'type'];
  if (m.package?.['requires-spore'] !== undefined) {
    requirement(m.package['requires-spore']);
    fields.push('requires-spore');
  }
  check(exact(m.package, fields) && nonempty(name) && namePattern.test(name) &&
    m.package.name === name && m.package.version === release && m.package.type === rule.type, 'unexpected package identity');
  const deps = m.dependencies ?? {};
  dependencies(name, deps);
  if (tool || m.project !== undefined) {
    check(exact(m.project, tool ? ['platform', 'default-entry'] : ['platform']) && nonempty(m.project.platform) &&
      Object.hasOwn(deps, m.project.platform), 'expected direct platform');
  }
  if (tool) {
    const entry = m.project['default-entry'];
    check(exact(m, ['package', 'project', 'entries', 'dependencies']) && nonempty(entry) && exact(m.entries, [entry]),
      'expected default entry');
    const target = m.entries[entry];
    check(exact(target, ['path', 'binding']) && nonempty(target.path) && files.has('src/' + target.path) &&
      nonempty(target.binding) && identifier.test(target.binding), 'invalid tool entry');
    await locks(name, deps, toml(files.get('spore.lock')), catalog);
  } else {
    check(['package', 'platform'].includes(rule.type) &&
      Object.keys(m).every(k => ['package', 'dependencies', 'project', 'platform'].includes(k)) &&
      (rule.type === 'platform') === Object.hasOwn(m, 'platform'), 'invalid package fields');
    if (rule.type === 'platform') {
      check(!Object.hasOwn(m, 'project'), 'unexpected project');
      platform(m.platform, files);
    }
    for (const dep of Object.keys(deps)) { check(await catalog.hasPackage(dep), 'unregistered dependency'); }
  }
  const pin = { version: release, git: 'https://github.com/' + rule.repository, rev, sha256: await checksum(files, tool) };
  if (tool) { pin.directory = rule.directory; }
  return { ...pin, dependencies: deps };
}
