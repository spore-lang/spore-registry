import { requireValid } from './validation.mjs';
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

export function releasePath(subject, pin) {
  const [kind, name, ...rest] = subject.split('/');
  requireValid(!rest.length && (kind === 'packages' || kind === 'tools') && name && namePattern.test(name),
    'invalid subject');
  version(pin.version);
  const prefix = 'https://github.com/';
  requireValid(typeof pin.git === 'string' && pin.git.startsWith(prefix) && repositoryPattern.test(pin.git.slice(prefix.length)) &&
    typeof pin.rev === 'string' && /^[a-f0-9]{40}$/.test(pin.rev) && typeof pin.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(pin.sha256) && !Object.hasOwn(pin, 'yanked'), 'invalid release identity');
  requireValid(kind === 'tools' ? typeof pin.directory === 'string' && directoryPattern.test(pin.directory)
    : pin.directory === undefined, 'invalid release directory');
  requireValid(pin.dependencies && typeof pin.dependencies === 'object' && !Array.isArray(pin.dependencies), 'invalid dependencies');
  for (const [dep, req] of Object.entries(pin.dependencies)) {
    requireValid(namePattern.test(dep) && dep !== name, 'invalid dependency');
    requirement(req);
  }
  return `${subject}/${pin.version}.toml`;
}
