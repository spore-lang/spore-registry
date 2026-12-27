import { requireValid, table, toml } from './validation.mjs';
import { requirement, version } from './versions.mjs';

export const namePattern = /^[a-z][a-z0-9_-]*$/;
export const repositoryPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
export const directoryPattern = /^(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/;
export const ascii = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function render({ version: release, git, rev, sha256, directory, yanked, dependencies = {} }) {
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

export function dependencies(name, deps) {
  requireValid(table(deps), 'invalid dependencies');
  for (const [dep, req] of Object.entries(deps)) {
    requireValid(namePattern.test(dep) && dep !== name, 'invalid dependency');
    requirement(req);
  }
}

export function releasePath(subject, pin) {
  const [kind, name] = subjectParts(subject);
  version(pin.version);
  repository(pin.git, pin.rev);
  requireValid(typeof pin.sha256 === 'string' && /^[a-f0-9]{64}$/.test(pin.sha256) &&
    Object.keys(pin).every(k => ['version', 'git', 'rev', 'sha256', 'directory', 'dependencies'].includes(k)),
    'invalid release identity');
  requireValid(kind === 'tools' ? typeof pin.directory === 'string' && directoryPattern.test(pin.directory)
    : pin.directory === undefined, 'invalid release directory');
  dependencies(name, pin.dependencies ?? {});
  return `${subject}/${pin.version}.toml`;
}

export function parseRecord(path, bytes) {
  const entry = toml(bytes);
  const { yanked = false, ...pin } = entry;
  requireValid(typeof yanked === 'boolean' && releasePath(path.slice(0, path.lastIndexOf('/')), pin) === path,
    'invalid release path or yank');
  return entry;
}
