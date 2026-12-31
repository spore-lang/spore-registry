import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkFormat, describe, maintainer, registration } from './private/catalog.mjs';
import { Checkout, git, resolve, withSource } from './private/checkout.mjs';
import { checkScope, publicKey, scope, verifyMaintainer } from './private/publish.mjs';
import { kinds, namePattern } from './private/manifest.mjs';
import { describeTargets, legacyKind, legacyRole, targetCatalog } from './private/targets.mjs';
import { catalogs, releasePath, render, repository } from './private/record.mjs';
import { decode, requireValid as check, same, toml } from './private/validation.mjs';

const resetBase = 'b4dd4be9d21a9081de1dbcbfd4f5f706b66028ad';
const catalogPaths = ['config.toml', ...catalogs];
export const policyPaths = ['publish.toml', 'publishers', 'maintainers'];
const reserved = new Set(['spore', 'sporec', 'sporex', 'sp', 'spc', 'spx', 'std', 'builtin', 'spore-registry', 'spore-lsp']);

// Fold separators for conflicts only, never for lookups, signed subjects or pins.
function claim(names, kind, name, source) {
  const spelling = name.replaceAll('_', '-');
  if (reserved.has(spelling)) {
    // Only registrations carry an owner ID. Historical pins retain the source URL.
    const official = source.git ? source.git.startsWith('https://github.com/spore-lang/')
      : source['owner-id'] === 272_224_556n && source.repository.startsWith('spore-lang/');
    check(official, `reserved name: ${kind}/${name}`);
  }
  const subject = `${kind}/${name}`;
  const prior = names.get(spelling) ?? { name, subject };
  // A reviewed upgrade can inherit a single legacy history, never two owners.
  const conflict = `${subject} conflicts with ${prior.subject}`;
  check(prior.name === name, conflict);
  if (!source.git) {
    check(!prior.registration, conflict);
    prior.registration = source.targets ? 'unified' : kind;
  }
  if (!source.targets) {
    check(!prior.legacy || prior.legacy === kind, conflict);
    prior.legacy = kind;
  } else if (source.git) {
    check(!prior.registration || prior.registration === 'unified', conflict);
  }
  names.set(spelling, prior);
}

async function review(head, base = null) {
  const enabled = Boolean(await head.entry('publish.toml'));
  if (enabled) { checkScope(await head.file('publish.toml'), scope); }
  const names = new Map();
  const rules = [];
  const fingerprints = new Set();
  for (const kind of (await head.directory('publishers')).keys()) {
    check(kind === 'packages' || kind === 'tools', 'invalid publisher kind');
    for (const file of (await head.directory(`publishers/${kind}`)).keys()) {
      const name = file.slice(0, -5);
      check(file.endsWith('.toml') && namePattern.test(name), 'invalid publisher name');
      const rule = registration(await head.file(`publishers/${kind}/${file}`), kind === 'tools');
      claim(names, kind, name, rule);
      rules.push({ subject: `${kind}/${name}`, rule });
      for (const key of rule.publish.keys) { fingerprints.add(key); }
    }
  }
  const keys = new Map();
  const metadata = new Map();
  for (const file of (await head.directory('maintainers')).keys()) {
    const match = /^([A-F0-9]{40})\.(asc|toml)$/.exec(file);
    check(match, 'invalid public key path');
    const [, fingerprint, ext] = match;
    if (ext === 'asc') { keys.set(fingerprint, await publicKey(head, fingerprint)); }
    else { metadata.set(fingerprint, maintainer(await head.file(`maintainers/${file}`))); }
  }
  for (const [fingerprint, meta] of metadata) {
    const key = keys.get(fingerprint);
    check(key, 'missing public key for maintainer metadata');
    await verifyMaintainer(key, fingerprint, meta, scope);
  }
  if (enabled && base) {
    const existingKeys = await base.directory('maintainers');
    for (const fingerprint of keys.keys()) {
      if (!existingKeys.has(`${fingerprint}.asc`)) {
        check(metadata.has(fingerprint), `new maintainer key requires metadata: ${fingerprint}`);
      }
    }
  }
  for (const fingerprint of fingerprints) {
    const key = keys.get(fingerprint);
    check(key, 'missing public key');
    await key.getSigningKey();
  }
  for (const { subject, rule } of rules) {
    for (const fingerprint of rule.publish.keys) {
      const meta = metadata.get(fingerprint);
      if (meta?.scope === 'organization') {
        check(rule['owner-id'] === meta['owner-id'],
          `organization signing key ${fingerprint} cannot authorize ${subject}`);
      }
    }
  }
  return { enabled, names };
}

export async function records(snapshot, names = new Map()) {
  checkFormat(await snapshot.file('config.toml'));
  const entries = new Map();
  const versions = new Set();
  for (const kind of catalogs) {
    for (const name of (await snapshot.directory(kind)).keys()) {
      check(namePattern.test(name), 'invalid package name');
      const subject = `${kind}/${name}`;
      for (const leaf of (await snapshot.directory(subject)).keys()) {
        const path = `${subject}/${leaf}`;
        const pin = await snapshot.record(path);
        const id = name + '/' + leaf;
        check(!versions.has(id), 'duplicate release: ' + path);
        versions.add(id);
        claim(names, kind, name, pin);
        entries.set(path, pin);
      }
    }
  }
  return entries;
}

export function checkHistory(entries, previous) {
  for (const [path, old] of previous) {
    check(entries.has(path), `release removed: ${path}`);
    const pin = entries.get(path);
    check(same(pin, old) || (!old.yanked && same(pin, { ...old, yanked: true })), `immutable release: ${path}`);
  }
}

export function matchesTree(a, b, paths) {
  const tree = snapshot => git(snapshot.repo, ['ls-tree', '-z', snapshot.commit, '--', ...paths]);
  return tree(a).equals(tree(b));
}

function treeEntries(snapshot, paths) {
  const map = new Map();
  for (const row of decode(git(snapshot.repo, ['ls-tree', '-rz', snapshot.commit, '--', ...paths])).split('\0')) {
    if (!row) { continue; }
    const tab = row.indexOf('\t');
    map.set(row.slice(tab + 1), row.slice(0, tab));
  }
  return map;
}

export function isAdditivePolicy(head, base, live = new Map()) {
  if (!matchesTree(head, base, ['publish.toml'])) { return false; }
  const before = treeEntries(base, ['publishers', 'maintainers']);
  const after = treeEntries(head, ['publishers', 'maintainers']);
  for (const [path, entry] of before) {
    if (after.get(path) !== entry) { return false; }
  }
  const existingNames = new Set([...live.keys()].map(path => path.split('/')[1].replaceAll('_', '-')));
  for (const path of after.keys()) {
    if (before.has(path) || !path.startsWith('publishers/')) { continue; }
    const name = path.split('/')[2].slice(0, -5).replaceAll('_', '-');
    if (existingNames.has(name)) { return false; }
  }
  return after.size > before.size;
}

export function indexCheckpoint(index) {
  const show = git(index.repo, ['show', '-s', '--format=%P%n%T%n%B', index.commit]).toString().trimEnd();
  const [parents, tree, ...bodyLines] = show.split('\n');
  const body = bodyLines.join('\n');
  const sameTree = /^[0-9a-f]{40}$/.test(parents) && resolve(index.repo, `${parents}^{tree}`) === tree;
  if (sameTree && body === 'Pause publication') {
    return { status: 'paused', policy: null, tree };
  }
  const policyLines = bodyLines.filter(line => line.startsWith('Policy:'));
  const policy = policyLines[0]?.slice('Policy: '.length) ?? null;
  if (policyLines.length === 1 && /^[0-9a-f]{40}$/.test(policy) && policyLines[0] === `Policy: ${policy}`) {
    return { status: 'active', policy, tree };
  }
  return { status: 'uninitialized', policy: null, tree };
}

function protectedIndex(repo) {
  const ref = 'refs/remotes/origin/index';
  const sha = git(repo, ['show-ref', '--verify', '--hash', ref]).toString().trim();
  return new Checkout(repo, sha);
}

function requirePause(index) {
  check(indexCheckpoint(index).status === 'paused', 'pause publication on the protected index first');
}

async function comparisonBase(head, base, entries, { enabled, names }) {
  const previous = await records(base, names);
  const wasEnabled = Boolean(await base.entry('publish.toml'));
  if (enabled || wasEnabled) {
    const index = protectedIndex(head.repo);
    const live = await records(index, names);
    checkHistory(live, previous);
    const changed = !matchesTree(head, base, catalogPaths);
    if (!wasEnabled) { check(!changed, 'activate separately from catalog changes'); }
    if (changed || (!matchesTree(head, base, policyPaths) && !(enabled && wasEnabled && isAdditivePolicy(head, base, live)))) {
      requirePause(index);
    }
    if (changed || enabled !== wasEnabled) {
      check(matchesTree(head, index, catalogPaths), 'catalog must match the protected index');
      return live;
    }
    return previous;
  }
  // Only the pinned pre-Alpha reset can drop withdrawn records, with a full source audit.
  if (base.commit === resetBase) {
    const active = [...previous].filter(([, pin]) => !pin.yanked);
    if (entries.size === active.length && active.every(([path, pin]) => same(entries.get(path), pin))) {
      return null;
    }
  }
  return previous;
}

async function release(source, gitUrl, directory, catalog) {
  const tool = directory !== undefined;
  const rule = { repository: repository(gitUrl, source.commit), directory, type: tool ? 'application' : 'package' };
  const files = await source.sources(rule);
  const manifest = toml(files.get('spore.toml'));
  const { name, version, type } = manifest.package;
  check(tool === (type === 'application'), 'unexpected package type');
  rule.type = type;
  const pin = await describe(files, rule, name, version, source.commit, catalog);
  return [releasePath(`${tool ? 'tools' : 'packages'}/${name}`, pin), pin, manifest];
}

export async function audit(repo, ref, fetch = withSource) {
  const head = new Checkout(repo, 'HEAD');
  const base = ref ? new Checkout(repo, ref) : null;
  const policy = await review(head, base);
  const snapshot = !ref && policy.enabled ? protectedIndex(repo) : head;
  const entries = await records(snapshot, policy.names);
  const previous = base ? await comparisonBase(head, base, entries, policy) : null;
  if (previous) { checkHistory(entries, previous); }
  if (!ref && policy.enabled) { checkHistory(entries, await records(head, policy.names)); }
  // Historical locks remain verifiable even after a dependency is withdrawn.
  const catalog = previous ? snapshot : {
    hasPackage: name => snapshot.hasPackage(name),
    record: path => {
      const entry = entries.get(path);
      return entry && { ...entry, yanked: false };
    },
  };
  // Legacy records precede unified releases. Historical verification cannot
  // depend on whether a publisher is still authorized today.
  const roles = new Map();
  const targets = targetCatalog(snapshot, (dep, pin) => previous
    ? fetch(pin.git, pin.rev, source => legacyKind(source, dep, pin))
    : roles.get(pin.sha256), path => catalog.record(path));
  for (const [path, entry] of entries) {
    if (previous?.has(path)) { continue; }
    const { yanked, ...expected } = entry;
    check(!previous || !yanked, `new release is already yanked: ${path}`);
    if (entry.targets) {
      const rule = { repository: repository(entry.git, entry.rev), targets: kinds };
      const pin = await fetch(entry.git, entry.rev, source =>
        describeTargets(source, rule, path.split('/')[1], entry.version, targets));
      check(same(pin, expected), `metadata does not match source: ${path}`);
    } else {
      const [actual, pin, manifest] = await fetch(entry.git, entry.rev, source =>
        release(source, entry.git, entry.directory, catalog));
      check(actual === path && same(pin, { dependencies: {}, ...expected }), `metadata does not match source: ${path}`);
      if (!previous && pin.directory === undefined) { roles.set(pin.sha256, legacyRole(manifest)); }
    }
  }
  return entries.size;
}

async function main() {
  const { values: { add, base, tool }, positionals } = parseArgs({ allowPositionals: true, options: {
    add: { type: 'boolean' }, base: { type: 'string' }, tool: { type: 'string' },
  } });
  if (add) {
    check(base === undefined && positionals.length === 2, 'expected --add URL COMMIT [--tool DIR]');
    const head = new Checkout('.', 'HEAD');
    const { enabled, names } = await review(head);
    check(!enabled, 'use signed publication');
    await records(head, names);
    const [url, rev] = positionals;
    const [path, pin] = await withSource(url, rev, source => release(source, url, tool === '.' ? '' : tool, head));
    const [kind, name] = path.split('/');
    await head.requireUnpublished(name, pin.version);
    claim(names, kind, name, pin);
    for (const dir of [kind, `${kind}/${name}`]) {
      if (!lstatSync(dir, { throwIfNoEntry: false })) { mkdirSync(dir); }
      check(lstatSync(dir).isDirectory(), 'invalid release directory');
    }
    writeFileSync(path, render(pin), { flag: 'wx' });
    console.log(path);
    return;
  }
  check(tool === undefined && !positionals.length && base !== '', 'expected [--base COMMIT]');
  check(git('.', ['status', '--porcelain=v1', '-uall', '--', ...policyPaths, ...catalogPaths]).length === 0,
    'commit policy and catalog changes before review');
  console.log(`checked ${await audit('.', base)} release(s)`);
}

if (import.meta.main) { await main(); }
