import { stringify } from 'smol-toml';
import { dependencies, directoryPattern, namePattern, validateTargets } from './manifest.mjs';
import { exact, requireValid, toml } from './validation.mjs';
import { version } from './versions.mjs';

export const catalogs = ['packages', 'tools', 'releases'];
export const repositoryPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
export const ascii = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function render(pin) {
  if (pin.format === '0.2') { return stringify(pin); }
  const { version: release, git, rev, sha256, directory, yanked, dependencies = {} } = pin;
  const fields = { version: release, git, rev, sha256, directory, yanked };
  const lines = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
  const deps = Object.keys(dependencies).sort(ascii);
  if (deps.length) {
    lines.push('', '[dependencies]', ...deps.map(dep => `${dep} = ${JSON.stringify(dependencies[dep])}`));
  }
  return lines.join('\n') + '\n';
}

export function subjectParts(subject) {
  const [kind, name, ...rest] = subject.split('/');
  requireValid(!rest.length && (kind === 'packages' || kind === 'tools') && name && namePattern.test(name), 'invalid subject');
  return [kind, name];
}

export function repository(url, rev) {
  const prefix = 'https://github.com/';
  requireValid(typeof url === 'string' && url.startsWith(prefix) && repositoryPattern.test(url.slice(prefix.length)) &&
    typeof rev === 'string' && /^[a-f0-9]{40}$/.test(rev), 'invalid GitHub pin');
  return url.slice(prefix.length);
}

export function releasePath(subject, pin) {
  const [kind, name] = subjectParts(subject);
  version(pin.version);
  repository(pin.git, pin.rev);
  requireValid(typeof pin.sha256 === 'string' && /^[a-f0-9]{64}$/.test(pin.sha256), 'invalid release digest');
  if (pin.format === '0.2') {
    requireValid(kind === 'packages' && exact(pin, ['format', 'version', 'git', 'rev', 'sha256', 'targets']),
      'invalid package release');
    validateTargets(name, pin.targets, true);
    return `releases/${name}/${pin.version}.toml`;
  }
  requireValid(Object.keys(pin).every(k => ['version', 'git', 'rev', 'sha256', 'directory', 'dependencies'].includes(k)),
    'invalid release identity');
  requireValid(kind === 'tools' ? typeof pin.directory === 'string' && directoryPattern.test(pin.directory)
    : pin.directory === undefined, 'invalid release directory');
  dependencies(name, pin.dependencies ?? {});
  return `${subject}/${pin.version}.toml`;
}

export function parseRecord(path, bytes) {
  const entry = toml(bytes);
  const { yanked = false, ...pin } = entry;
  const subject = path.slice(0, path.lastIndexOf('/')).replace(/^releases\//, 'packages/');
  requireValid(typeof yanked === 'boolean' && releasePath(subject, pin) === path,
    'invalid release path or yank');
  return entry;
}
