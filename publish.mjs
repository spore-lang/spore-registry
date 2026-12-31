// Rehearse one release commit in a disposable bare registry. No POST, credentials or push.
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve as absolute } from 'node:path';
import { parseArgs } from 'node:util';
import { Checkout, git, resolve } from './private/checkout.mjs';
import { Snapshot } from './private/git.mjs';
import { checkReleaseTag, publisher, scope, verifyRelease } from './private/publish.mjs';
import { releasePath, render } from './private/record.mjs';
import { requireValid as check } from './private/validation.mjs';

function storeLocal(repo, tmp, key, bytes) {
  const parts = key.split('/');
  const file = parts.pop();
  let dir = repo;
  for (const part of parts) {
    dir = join(dir, part);
    if (!lstatSync(dir, { throwIfNoEntry: false })) { mkdirSync(dir); }
    check(lstatSync(dir).isDirectory(), 'invalid archive directory');
  }
  // Link a complete file without replacing another publisher's bytes.
  const target = join(dir, file);
  const staged = join(tmp, file);
  writeFileSync(staged, bytes, { flag: 'wx' });
  try { linkSync(staged, target); }
  catch (error) { if (error.code !== 'EEXIST') { throw error; } }
  check(lstatSync(target).isFile() && readFileSync(target).equals(bytes), 'conflicting local archive');
}

function appendLocal(repo, main, base, { subject, pin, workflow, actor, archives }) {
  const path = releasePath(subject, pin);
  const tmp = mkdtempSync(absolute(repo, 'spore-index-'));
  try {
    for (const [key, bytes] of archives) { storeLocal(repo, tmp, key, bytes); }
    const stage = (...args) => git(repo, args, undefined, join(tmp, 'index')).toString().trim();
    stage('read-tree', base);
    const blob = git(repo, ['hash-object', '-w', '--stdin'], render(pin)).toString().trim();
    stage('update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
    const message = `Publish ${path}\n\nPolicy: ${main}\nWorkflow: ${workflow}\nActor: ${actor}`;
    const id = stage('commit-tree', stage('write-tree'), '-p', base, '-m', message);
    git(repo, ['update-ref', '--stdin'], `verify refs/heads/main ${main}\nupdate refs/heads/index ${id} ${base}\n`);
    return id;
  } finally {
    rmSync(tmp, { recursive: true });
  }
}

export async function rehearse(repo, subject, release, rev, { 'local-source': local, apply }) {
  check(git(repo, ['rev-parse', '--is-bare-repository']).toString().trim() === 'true', 'expected bare registry');
  const policy = new Checkout(repo, 'refs/heads/main');
  const index = new Checkout(repo, 'refs/heads/index');
  const request = await publisher(policy, subject, release, rev, local ? 'local' : scope);
  if (local) {
    check(resolve(local, `${request.expectedRef}^{commit}`) === rev, 'tag moved');
  } else {
    await checkReleaseTag(request);
  }
  const source = local ? new Checkout(local, rev) : new Snapshot(request.rule.repository, rev);
  // Offline fixtures must contain the historical commits of any v1 dependencies.
  const load = local ? pin => new Checkout(local, pin.rev) : undefined;
  const grant = { workflow: request.expectedWorkflow, actor: 'local', actor_id: '0' };
  const addition = await verifyRelease(request, grant, index, source, load);
  if (!addition) { return 'published'; }
  if (!apply) { return 'verified'; }
  if (!local) { await checkReleaseTag(request); }
  return appendLocal(repo, policy.commit, index.commit, addition);
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'local-source': { type: 'string' }, apply: { type: 'boolean' },
  } });
  check(positionals.length === 4 && values['local-source'] !== '',
    'expected REGISTRY SUBJECT VERSION COMMIT_SHA [--local-source DIR] [--apply]');
  console.log(await rehearse(...positionals, values));
}
