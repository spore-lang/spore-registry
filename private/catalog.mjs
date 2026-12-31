import { dependencies, directoryPattern, identifier, kinds, namePattern, nonempty, platform, platformFields } from './manifest.mjs';
import { ascii, repositoryPattern } from './record.mjs';
import { decode, encode, exact, hash, requireValid as check, same, table, toml } from './validation.mjs';
import { requirement, version } from './versions.mjs';

const validId = v => typeof v === 'bigint' && v > 0n && v < 2n ** 64n;
const workflowPattern = /^[A-Za-z0-9._-]+\.(?:yml|yaml)$/;
const environmentPattern = /^\P{Cc}{1,255}$/u;
const tagPrefixPattern = /^[A-Za-z0-9._/-]{1,128}$/;

function validTagPrefix(prefix) {
  return typeof prefix === 'string' && tagPrefixPattern.test(prefix) &&
    !prefix.startsWith('/') && !prefix.endsWith('/') && !prefix.includes('//') && !prefix.includes('..');
}

export function expectedTagRef(rule, release) {
  const prefix = rule.publish['tag-prefix'] ?? 'v';
  return `refs/tags/${prefix}${release}`;
}

export function registration(bytes, tool) {
  const rule = toml(bytes);
  const unified = rule.targets !== undefined;
  const fields = ['repository', 'repository-id', 'owner-id', unified ? 'targets' : 'type', 'publish'];
  if (unified) {
    check(!tool && Array.isArray(rule.targets) && rule.targets.length && rule.targets.every(k => kinds.includes(k)) &&
      new Set(rule.targets).size === rule.targets.length, 'invalid registered targets');
  }
  if (tool) { fields.push('directory'); }
  check(exact(rule, fields) && table(rule.publish) && validId(rule['repository-id']) &&
    validId(rule['owner-id']) && nonempty(rule.repository) && repositoryPattern.test(rule.repository),
    'invalid registration');
  check(tool ? rule.type === 'application' && typeof rule.directory === 'string' && directoryPattern.test(rule.directory)
    : unified || ['package', 'platform'].includes(rule.type), 'invalid registered type or directory');
  const publishFields = ['workflow'];
  if (rule.publish.environment !== undefined) { publishFields.push('environment'); }
  if (rule.publish['tag-prefix'] !== undefined) { publishFields.push('tag-prefix'); }
  check(exact(rule.publish, publishFields) && typeof rule.publish.workflow === 'string' &&
    workflowPattern.test(rule.publish.workflow) && !rule.publish.workflow.startsWith('.'),
    'invalid GitHub Actions workflow');
  if (rule.publish.environment !== undefined) {
    check(typeof rule.publish.environment === 'string' && environmentPattern.test(rule.publish.environment),
      'invalid GitHub Actions environment');
  }
  if (rule.publish['tag-prefix'] !== undefined) {
    check(validTagPrefix(rule.publish['tag-prefix']), 'invalid tag prefix');
  }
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

export async function checksum(files, domain) {
  const chunks = [encode(domain + '\0')];
  for (const path of [...files.keys()].sort(ascii)) {
    const bytes = files.get(path);
    if (path.endsWith('.sp')) {
      const module = path.slice(path.lastIndexOf('/') + 1, -3);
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
      check(exact(m.platform, platformFields), 'invalid platform');
      platform(m.platform, x => files.has(`src/${x}.sp`));
    }
    for (const dep of Object.keys(deps)) { check(await catalog.hasPackage(dep), 'unregistered dependency'); }
  }
  const sha256 = await checksum(files, tool ? 'spore-tool-v1' : 'spore-package-v1');
  const pin = { version: release, git: 'https://github.com/' + rule.repository, rev, sha256 };
  if (tool) { pin.directory = rule.directory; }
  return { ...pin, dependencies: deps };
}
