import { packTarget } from './archive.mjs';
import { checksum } from './catalog.mjs';
import { kinds, namePattern, platform, targetDirectory, validateTargets } from './manifest.mjs';
import { encode, exact, requireValid as check, table, toml } from './validation.mjs';
import { requirement, version } from './versions.mjs';

// Only validated strings, arrays of strings and tables enter the projection.
function canonical(value) {
  if (!table(value)) {
    check(typeof value === 'string' || (Array.isArray(value) && value.every(v => typeof v === 'string')),
      'invalid target descriptor or lock value');
    return JSON.stringify(value);
  }
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

async function readRoots(source) {
  const lock = toml(await source.file('spore.lock', { source: true }));
  check(exact(lock, ['format', 'roots']) && lock.format === '0.2' && table(lock.roots) &&
    exact(lock.roots.tool, ['packages']) && table(lock.roots.tool.packages), 'invalid tool lock');
  return lock.roots;
}

// Readers can reproduce a single digest from its index descriptor and that directory alone.
export async function project(source, kind, descriptor, roots) {
  const { sha256, 'archive-sha256': _digest, 'archive-size': _size, ...target } = descriptor;
  const dir = targetDirectory(kind, target);
  const files = await source.modules(dir, new Map());
  check(files.size > 0, 'missing target modules');
  const has = name => files.has(`${dir}/${name}.sp`);
  if (kind === 'tool') {
    check(files.has(target.entry), 'invalid tool entry');
    const lock = roots ?? await readRoots(source);
    files.set('tool.lock.json', encode(canonical(lock.tool)));
  } else if (kind === 'platform') {
    platform(target, has);
  } else {
    check(!target.exposes || target.exposes.every(has), 'missing library export');
  }
  files.set('target.json', encode(canonical(target)));
  const digest = await checksum(files, `spore-${kind}-v0.2`);
  check(!sha256 || sha256 === digest, 'target checksum mismatch');
  return { files, sha256: digest };
}

// A v1 pin omits its role. Only the manifest at that exact commit is authoritative.
export async function legacyKind(source, name, pin) {
  const manifest = toml(await source.file('spore.toml', { source: true }));
  const pkg = manifest.package;
  check(source.commit === pin.rev && pkg?.name === name && pkg.version === pin.version,
    'unexpected legacy package identity');
  return legacyRole(manifest);
}

export function legacyRole({ package: pkg, project }) {
  if (pkg.type === 'platform') { return 'platform'; }
  if (pkg.type === 'package' && !project) { return 'library'; }
}

export function targetCatalog(index, role, record = path => index.record(path)) {
  return {
    record,
    legacyKind: role,
    async hasLibrary(name) {
      for (const kind of ['releases', 'packages']) {
        const dir = `${kind}/${name}`;
        for (const leaf of (await index.directory(dir)).keys()) {
          const pin = await record(dir + '/' + leaf);
          if (pin && !pin.yanked && (pin.targets ? pin.targets.library : await role(name, pin) === 'library')) {
            return true;
          }
        }
      }
      return false;
    },
  };
}

async function lockedTarget(catalog, name, kind, pin) {
  const current = await catalog.record(`releases/${name}/${pin.version}.toml`);
  if (current) {
    const target = current.targets[kind];
    check(!current.yanked && target && pin[kind] === 'sha256:' + target.sha256,
      'missing, withdrawn or mismatched target');
    return target;
  }
  const legacy = await catalog.record(`packages/${name}/${pin.version}.toml`);
  check(legacy && !legacy.yanked && pin[kind] === 'spore-package-v1:sha256:' + legacy.sha256 &&
    await catalog.legacyKind(name, legacy) === kind, 'invalid legacy target pin');
  return legacy;
}

export async function checkRoot(name, release, targets, kind, root, catalog) {
  check(exact(root, ['packages']) && table(root.packages), 'invalid lock root');
  const pins = root.packages;
  const active = new Set(), done = new Set();
  async function visit(dep, role, req) {
    check(Object.hasOwn(pins, dep), 'missing target pin');
    const pin = pins[dep];
    check(table(pin) && typeof pin[role] === 'string', 'missing target digest');
    version(pin.version);
    requirement(req, pin.version);
    const id = role + '/' + dep;
    if (done.has(id)) { return; }
    check(!active.has(id), 'dependency cycle');
    active.add(id);
    let target;
    if (dep === name) {
      target = targets[role];
      check(target && pin.version === release && pin[role] === 'sha256:' + target.sha256,
        'invalid same-release target pin');
    } else {
      target = await lockedTarget(catalog, dep, role, pin);
    }
    await libraries(target);
    active.delete(id);
    done.add(id);
  }
  async function libraries(target) {
    for (const [dep, req] of Object.entries(target.dependencies ?? {})) { await visit(dep, 'library', req); }
  }
  if (kind === 'tool') {
    if (targets.library) { await visit(name, 'library', '=' + release); }
    const pf = targets.tool.platform;
    await visit(pf.name, 'platform', pf.version);
  }
  await libraries(targets[kind]);
  for (const [dep, pin] of Object.entries(pins)) {
    check(namePattern.test(dep) && table(pin) && Object.hasOwn(pin, 'version') && Object.keys(pin).length > 1 &&
      Object.keys(pin).every(k => k === 'version' || done.has(k + '/' + dep)), 'unused target pin');
  }
}

export async function describeTargets(source, rule, name, release, catalog, archives, options = {}) {
  const { maxArchiveBytes = 1_048_576n } = options;
  const bytes = await source.file('spore.toml', { source: true });
  const { package: pkg, ...targets } = toml(bytes);
  version(release);
  check(exact(pkg, ['name', 'version']) && pkg.name === name && namePattern.test(name) &&
    pkg.version === release, 'unexpected package identity');
  validateTargets(name, targets);
  check(Object.keys(targets).every(k => rule.targets.includes(k)), 'unregistered target');
  const roots = targets.tool ? await readRoots(source) : {};
  const inputs = new Map([['spore.toml', bytes]]);
  let totalArchiveBytes = 0n;
  for (const kind of kinds) {
    const target = targets[kind];
    if (!target) { continue; }
    const { files, sha256 } = await project(source, kind, target, roots);
    const archive = await packTarget(pkg, kind, files);
    totalArchiveBytes += BigInt(archive.bytes.length);
    if (maxArchiveBytes !== null) {
      check(totalArchiveBytes <= maxArchiveBytes, `release archives exceed ${maxArchiveBytes} bytes limit`);
    }
    archives?.set(archive.key, archive.bytes);
    target.sha256 = sha256;
    target['archive-sha256'] = archive.sha256;
    target['archive-size'] = BigInt(archive.bytes.length);
    inputs.set(kind, encode(sha256));
    // A tool lock always covers the tool, its library and its selected platform.
    if (roots[kind] || (targets.tool && (kind === 'library' || targets.tool.platform.name === name))) { continue; }
    for (const dep of Object.keys(target.dependencies ?? {})) {
      check(await catalog.hasLibrary(dep), 'unregistered library dependency');
    }
  }
  for (const [kind, root] of Object.entries(roots)) {
    check(Object.hasOwn(targets, kind), 'unknown lock root');
    await checkRoot(name, release, targets, kind, root, catalog);
  }
  return { format: '0.2', version: release, git: 'https://github.com/' + rule.repository,
    rev: source.commit, sha256: await checksum(inputs, 'spore-release-v0.2'), targets };
}
