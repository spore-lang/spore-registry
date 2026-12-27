// Node only. Read Git objects, never check out or execute a publisher's files.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { oid, Snapshot } from './git.mjs';
import { repository } from './record.mjs';
import { decode, requireValid } from './validation.mjs';

export function git(cwd, args, input, index) {
  return execFileSync('git', ['-c', 'credential.helper=', ...args], {
    cwd, input, maxBuffer: 16 << 20, stdio: 'pipe',
    env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
      ...(index && { GIT_INDEX_FILE: index }),
    },
  });
}

export function resolve(repo, ref) {
  const sha = git(repo, ['rev-parse', '--verify', '--end-of-options', ref]).toString().trim();
  requireValid(oid.test(sha), 'invalid Git object');
  return sha;
}

export class Checkout extends Snapshot {
  constructor(repo, commit) {
    super(repo, resolve(repo, `${commit}^{commit}`));
  }

  async tree(sha) {
    if (this.trees.has(sha)) { return this.trees.get(sha); }
    const entries = new Map();
    for (const row of decode(git(this.repo, ['ls-tree', '-z', sha])).split('\0')) {
      if (!row) { continue; }
      const tab = row.indexOf('\t');
      const [mode, type, id] = row.slice(0, tab).split(' ');
      const path = row.slice(tab + 1);
      entries.set(path, { path, mode, type, sha: id });
    }
    this.trees.set(sha, entries);
    return entries;
  }

  async blob(_path, item) {
    return git(this.repo, ['cat-file', 'blob', item.sha]);
  }
}

export async function withSource(url, rev, verify) {
  repository(url, rev);
  const tmp = mkdtempSync(join(tmpdir(), 'spore-source-'));
  try {
    git(tmp, ['init', '-q', '--bare', '--template=']);
    git(tmp, ['fetch', '--quiet', '--no-tags', '--depth=1', '--no-recurse-submodules', url, rev]);
    const source = new Checkout(tmp, rev);
    requireValid(source.commit === rev, 'not a commit');
    return await verify(source);
  } finally {
    rmSync(tmp, { recursive: true });
  }
}
