// Rehearse one signed tag in a disposable bare registry. No POST, credentials or push.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Checkout, git, resolve } from './private/checkout.mjs';
import { Snapshot } from './private/git.mjs';
import { checkTag, marker, publisher, remoteTag, scope, verifyRelease } from './private/publish.mjs';
import { releasePath, render } from './private/record.mjs';
import { decode, requireValid as check } from './private/validation.mjs';

function localTag(repo, { label, tag }) {
  check(resolve(repo, `refs/tags/${label}`) === tag, 'tag moved');
  const raw = decode(git(repo, ['cat-file', 'tag', tag]));
  const start = raw.indexOf(marker);
  check(start > 0, 'expected signed tag');
  return { rev: resolve(repo, `${tag}^{commit}`), payload: raw.slice(0, start), armor: raw.slice(start) };
}

function appendLocal(repo, main, base, { subject, pin, tag, signer }) {
  const path = releasePath(subject, pin);
  const tmp = mkdtempSync(join(tmpdir(), 'spore-index-'));
  try {
    const stage = (...args) => git(repo, args, undefined, join(tmp, 'index')).toString().trim();
    stage('read-tree', base);
    const blob = git(repo, ['hash-object', '-w', '--stdin'], render(pin)).toString().trim();
    stage('update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
    const message = `Publish ${path}\n\nPolicy: ${main}\nTag: ${tag}\nSigner: ${signer}`;
    const id = stage('commit-tree', stage('write-tree'), '-p', base, '-m', message);
    git(repo, ['update-ref', '--stdin'], `verify refs/heads/main ${main}\nupdate refs/heads/index ${id} ${base}\n`);
    return id;
  } finally {
    rmSync(tmp, { recursive: true });
  }
}

export async function rehearse(repo, subject, release, tag, { 'local-source': local, apply }) {
  check(git(repo, ['rev-parse', '--is-bare-repository']).toString().trim() === 'true', 'expected bare registry');
  const policy = new Checkout(repo, 'refs/heads/main');
  const index = new Checkout(repo, 'refs/heads/index');
  const request = await publisher(policy, subject, release, tag, local ? 'local' : scope);
  const signed = local ? localTag(local, request) : await remoteTag(request);
  const source = local ? new Checkout(local, signed.rev) : new Snapshot(request.rule.repository, signed.rev);
  // Offline fixtures must contain the historical commits of any v1 dependencies.
  const load = local ? pin => new Checkout(local, pin.rev) : undefined;
  const addition = await verifyRelease(request, signed, index, source, load);
  if (!addition) { return 'published'; }
  if (!apply) { return 'verified'; }
  if (!local) { await checkTag(request); }
  return appendLocal(repo, policy.commit, index.commit, addition);
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'local-source': { type: 'string' }, apply: { type: 'boolean' },
  } });
  check(positionals.length === 4 && values['local-source'] !== '',
    'expected REGISTRY SUBJECT VERSION TAG_OID [--local-source DIR] [--apply]');
  console.log(await rehearse(...positionals, values));
}
