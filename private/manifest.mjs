import { exact, requireValid as check, table } from './validation.mjs';
import { requirement } from './versions.mjs';

export const namePattern = /^[a-z][a-z0-9_-]*$/;
export const directoryPattern = /^(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/;
export const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const nonempty = v => typeof v === 'string' && v.length > 0;
export const kinds = ['library', 'platform', 'tool'];
export const platformFields = ['contract-module', 'adapter-function', 'host-module', 'target', 'exposes'];

export function dependencies(name, deps) {
  check(table(deps), 'invalid dependencies');
  for (const [dep, req] of Object.entries(deps)) {
    check(namePattern.test(dep) && dep !== name, 'invalid dependency');
    requirement(req);
  }
}

export function platform(data, hasModule) {
  check(platformFields.slice(0, 4).every(k => nonempty(data[k])), 'invalid platform');
  const host = data['host-module'], contract = data['contract-module'];
  check(identifier.test(data['adapter-function']) && Array.isArray(data.exposes) && host !== contract &&
    !data.exposes.includes(host) && [host, contract, ...data.exposes].every(x => nonempty(x) && hasModule(x)),
    'invalid platform exports');
}

export function targetDirectory(kind, target) {
  if (kind !== 'tool') { return target.path; }
  check(nonempty(target.entry) && target.entry.includes('/'), 'expected tool entry in its own directory');
  const slash = target.entry.lastIndexOf('/');
  check(/^[A-Za-z_][A-Za-z0-9_]*\.sp$/.test(target.entry.slice(slash + 1)), 'invalid tool entry');
  return target.entry.slice(0, slash);
}

// One grammar for the source declaration and its independently readable index projection.
export function validateTargets(name, targets, indexed = false) {
  check(table(targets) && Object.keys(targets).length, 'missing package targets');
  const directories = [];
  for (const [kind, target] of Object.entries(targets)) {
    check(kinds.includes(kind) && table(target), 'unexpected target');
    const allowed = ['dependencies', 'requires-spore'];
    if (indexed) {
      allowed.push('sha256', 'archive-sha256', 'archive-size');
      for (const key of ['sha256', 'archive-sha256']) {
        check(nonempty(target[key]) && /^[a-f0-9]{64}$/.test(target[key]), 'invalid target digest');
      }
      check(typeof target['archive-size'] === 'bigint' && target['archive-size'] > 0n, 'invalid archive size');
    }
    if (target['requires-spore'] !== undefined) { requirement(target['requires-spore']); }
    dependencies(name, target.dependencies ?? {});
    const dir = targetDirectory(kind, target);
    check(nonempty(dir) && directoryPattern.test(dir), 'invalid target directory');
    const prefix = dir + '/';
    check(directories.every(d => !d.startsWith(prefix) && !prefix.startsWith(d)), 'shared target directory');
    directories.push(prefix);
    if (kind === 'tool') {
      allowed.push('entry', 'binding', 'platform');
      const pf = target.platform;
      check(exact(pf, ['name', 'version']) && nonempty(pf.name) && namePattern.test(pf.name) &&
        (pf.name !== name || targets.platform !== undefined), 'expected direct platform');
      requirement(pf.version);
      check(target.binding === undefined || (nonempty(target.binding) && identifier.test(target.binding)),
        'invalid tool binding');
    } else {
      allowed.push('path');
      if (kind === 'platform') {
        allowed.push(...platformFields);
        platform(target, x => identifier.test(x));
        check(/^[!-~]+$/.test(target.target), 'invalid platform target');
      } else { allowed.push('exposes'); }
      if (target.exposes !== undefined) {
        check(Array.isArray(target.exposes) && target.exposes.every(x => nonempty(x) && identifier.test(x)) &&
          new Set(target.exposes).size === target.exposes.length, 'invalid target exports');
      }
    }
    check(Object.keys(target).every(k => allowed.includes(k)), 'unexpected target field');
  }
}
