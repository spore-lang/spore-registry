import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createMessage, generateKey, sign } from 'openpgp';
import { audit } from '../index.mjs';
import { applyCheckpoint, inspectPolicy, planCheckpoint } from '../policy.mjs';
import { Checkout, git, resolve } from './checkout.mjs';
import { maintainerPayload, scope } from './publish.mjs';
import { render } from './record.mjs';
import { encode } from './validation.mjs';

const policy = `format=1\nregistry="${scope}"\n`;
const pin = {
  version: '1.2.3',
  git: 'https://github.com/example/math',
  rev: 'd'.repeat(40),
  sha256: 'e19d1a0de66e1b744bf8b5716d2504115b6fe1c4b75d8f218c20a69075d1dc90',
};

function repository(t) {
  const repo = mkdtempSync(join(tmpdir(), 'registry-policy-test-'));
  t.after(() => rmSync(repo, { recursive: true }));
  const run = (...args) => git(repo, args).toString().trimEnd();
  run('init', '--template=', '-q', '-b', 'main');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.org');
  const commit = (files, message = 'fixture') => {
    for (const [name, contents] of Object.entries(files)) {
      const file = join(repo, name);
      if (contents === null) { rmSync(file); continue; }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    run('add', '-A');
    run('commit', '--allow-empty', '-qm', message);
    return resolve(repo, 'HEAD');
  };
  return { repo, run, commit };
}

async function makeKey(name = 'Maintainer') {
  const pair = await generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs: [{ name }], format: 'object' });
  const fp = pair.publicKey.getFingerprint().toUpperCase();
  return { ...pair, fp, asc: pair.publicKey.armor() };
}

async function makeMaintainerToml(key, { github, githubId, keyScope = 'personal', ownerId, signer = key }) {
  const meta = { github, 'github-id': BigInt(githubId), scope: keyScope };
  if (keyScope === 'organization') { meta['owner-id'] = BigInt(ownerId); }
  const payload = maintainerPayload(key.fp, meta, scope);
  const message = await createMessage({ binary: encode(payload) });
  const proof = await sign({ message, signingKeys: signer.privateKey, detached: true });
  const lines = [
    `github = ${JSON.stringify(github)}`,
    `github-id = ${githubId}`,
    `scope = ${JSON.stringify(keyScope)}`,
  ];
  if (keyScope === 'organization') { lines.push(`owner-id = ${ownerId}`); }
  lines.push(`proof = """\n${proof}"""`);
  return lines.join('\n') + '\n';
}

function makeRule(fp, { repo = 'example/pkg', repoId = 10, ownerId = 20, type = 'package' } = {}) {
  return `repository = "${repo}"\nrepository-id = ${repoId}\nowner-id = ${ownerId}\ntype = "${type}"\n\n[publish]\nkeys = ["${fp}"]\n`;
}

await test('additive brand-new registrations and maintainer metadata skip pause while mutations still require pause', async t => {
  const { repo, run, commit } = repository(t);
  const legacy = await makeKey('Legacy');
  const fresh = await makeKey('Fresh');
  const base = commit({
    'config.toml': 'format=1\n',
    'publish.toml': policy,
    [`maintainers/${legacy.fp}.asc`]: legacy.asc,
    'publishers/packages/alpha.toml': makeRule(legacy.fp, { repo: 'example/alpha', repoId: 1, ownerId: 2 }),
  });
  run('switch', '-q', '-c', 'index', base);
  const activeIndex = commit({ 'packages/alpha/1.2.3.toml': render(pin) }, `Resume publication\n\nPolicy: ${base}`);
  run('update-ref', 'refs/remotes/origin/index', activeIndex);
  run('switch', '-q', 'main');

  // Brand-new package using existing key skips pause.
  const addedPkg = commit({
    'publishers/packages/beta.toml': makeRule(legacy.fp, { repo: 'example/beta', repoId: 2, ownerId: 2 }),
  });
  assert.equal(await audit(repo, base, assert.fail), 0);

  // Backfilling metadata for an existing key is also additive and skips pause.
  const legacyMeta = await makeMaintainerToml(legacy, { github: 'alice', githubId: 42 });
  const backfilled = commit({ [`maintainers/${legacy.fp}.toml`]: legacyMeta });
  assert.equal(await audit(repo, addedPkg, assert.fail), 0);

  // Adding a brand-new key without metadata fails on an active registry.
  commit({
    [`maintainers/${fresh.fp}.asc`]: fresh.asc,
    'publishers/packages/gamma.toml': makeRule(fresh.fp, { repo: 'example/gamma', repoId: 3, ownerId: 99 }),
  });
  await assert.rejects(audit(repo, backfilled, assert.fail), /new maintainer key requires metadata/);

  // Adding valid maintainer metadata + PoP proof passes without pause.
  const freshMeta = await makeMaintainerToml(fresh, { github: 'bob', githubId: 99 });
  const addedNewMaintainer = commit({ [`maintainers/${fresh.fp}.toml`]: freshMeta });
  assert.equal(await audit(repo, backfilled, assert.fail), 0);

  // Modifying an existing registration still requires Pause publication.
  commit({
    'publishers/packages/alpha.toml': makeRule(fresh.fp, { repo: 'example/alpha', repoId: 1, ownerId: 2 }),
  });
  await assert.rejects(audit(repo, addedNewMaintainer, assert.fail), /pause publication on the protected index first/);

  // Deleting a registration also requires Pause publication.
  run('reset', '--hard', addedNewMaintainer);
  commit({ 'publishers/packages/beta.toml': null });
  await assert.rejects(audit(repo, addedNewMaintainer, assert.fail), /pause publication on the protected index first/);

  // Re-registering a name with historical records on origin/index still requires Pause publication.
  run('reset', '--hard', addedNewMaintainer);
  run('switch', '-q', 'index');
  const withHistorical = commit(
    { 'packages/omega/1.2.3.toml': render({ ...pin, yanked: true }) },
    `Publish packages/omega/1.2.3.toml\n\nPolicy: ${base}`,
  );
  run('update-ref', 'refs/remotes/origin/index', withHistorical);
  run('switch', '-q', 'main');
  commit({
    'publishers/packages/omega.toml': makeRule(legacy.fp, { repo: 'example/omega', repoId: 4, ownerId: 2 }),
  });
  await assert.rejects(audit(repo, addedNewMaintainer, assert.fail), /pause publication on the protected index first/);
});

await test('maintainer metadata verifies PoP signatures and locks organization keys to their owner-id', async t => {
  const { repo, commit } = repository(t);
  const orgKey = await makeKey('Org Publisher');
  const otherKey = await makeKey('Other');
  const base = commit({ 'config.toml': 'format=1\n' });

  // Orphan .toml without matching .asc is rejected.
  const orgMeta = await makeMaintainerToml(orgKey, {
    github: 'zrr1999', githubId: 46_243_324, keyScope: 'organization', ownerId: 272_224_556,
  });
  commit({ [`maintainers/${orgKey.fp}.toml`]: orgMeta });
  await assert.rejects(audit(repo, base), /missing public key for maintainer metadata/);

  // Valid organization key authorizes a repository belonging to the same organization.
  commit({
    [`maintainers/${orgKey.fp}.asc`]: orgKey.asc,
    'publishers/packages/official.toml': makeRule(orgKey.fp, {
      repo: 'spore-lang/x', repoId: 1_519_142_863, ownerId: 272_224_556,
    }),
  });
  assert.equal(await audit(repo, base), 0);

  // Organization key cannot be misused for another owner's repository.
  commit({
    'publishers/packages/hijack.toml': makeRule(orgKey.fp, {
      repo: 'stranger/pkg', repoId: 777, ownerId: 999_999,
    }),
  });
  await assert.rejects(audit(repo, base), /organization signing key .* cannot authorize packages\/hijack/);

  // Tampering github-id invalidates the cryptographic PoP proof.
  commit({
    'publishers/packages/hijack.toml': null,
    [`maintainers/${orgKey.fp}.toml`]: orgMeta.replace('46243324', '12345678'),
  });
  await assert.rejects(audit(repo, base), /unauthorized signature/);

  // Signing proof with a different key is rejected.
  const wrongSignerMeta = await makeMaintainerToml(orgKey, {
    github: 'zrr1999', githubId: 46_243_324, keyScope: 'organization', ownerId: 272_224_556, signer: otherKey,
  });
  commit({ [`maintainers/${orgKey.fp}.toml`]: wrongSignerMeta });
  await assert.rejects(audit(repo, base), /unauthorized signature/);

  // Personal scope must not include owner-id.
  commit({
    [`maintainers/${orgKey.fp}.toml`]: orgMeta.replace('scope = "organization"', 'scope = "personal"'),
  });
  await assert.rejects(audit(repo, base), /invalid maintainer metadata/);
});

await test('policy checkpoint planner enforces pause, resume, advance, and CAS tree invariants', async t => {
  const { repo, run, commit } = repository(t);
  const key = await makeKey('Maintainer');
  const m1 = commit({
    'config.toml': 'format=1\n',
    'publish.toml': policy,
    [`maintainers/${key.fp}.asc`]: key.asc,
    'publishers/packages/alpha.toml': makeRule(key.fp, { repo: 'example/alpha', repoId: 1, ownerId: 2 }),
  });
  run('switch', '-q', '-c', 'index', m1);
  const i1 = commit({}, `Resume publication\n\nPolicy: ${m1}`);
  run('update-ref', 'refs/remotes/origin/index', i1);
  run('update-ref', 'refs/remotes/origin/main', m1);
  run('switch', '-q', 'main');

  // In-sync state reports none and rejects resume.
  const synced = await inspectPolicy(repo);
  assert.equal(synced.relation, 'in-sync');
  assert.equal(synced.recommended, 'none');
  await assert.rejects(planCheckpoint(repo, 'resume'), /not paused/);

  // Additive main commit recommends advance and plans an Advance policy commit.
  const m2 = commit({
    'publishers/packages/beta.toml': makeRule(key.fp, { repo: 'example/beta', repoId: 2, ownerId: 2 }),
  });
  run('update-ref', 'refs/remotes/origin/main', m2);
  const additive = await inspectPolicy(repo);
  assert.equal(additive.relation, 'additive');
  assert.equal(additive.recommended, 'advance');
  const advPlan = await planCheckpoint(repo, 'advance');
  assert.equal(advPlan.input.expectedHeadOid, i1);
  assert.deepEqual(advPlan.input.message, { headline: 'Advance policy', body: `Policy: ${m2}` });
  assert.equal(advPlan.input.fileChanges, undefined);

  // applyCheckpoint verifies parent and unchanged tree OID.
  const newOid = 'a'.repeat(40);
  const applied = await applyCheckpoint(advPlan, 'tok', async () => ({
    data: { createCommitOnBranch: { commit: { oid: newOid, tree: { oid: advPlan.state.tree }, parents: { nodes: [{ oid: i1 }] } } } },
  }));
  assert.equal(applied, newOid);
  await assert.rejects(
    applyCheckpoint(advPlan, 'tok', async () => ({
      data: { createCommitOnBranch: { commit: { oid: newOid, tree: { oid: 'b'.repeat(40) }, parents: { nodes: [{ oid: i1 }] } } } },
    })),
    /Registry snapshot unavailable/,
  );

  // Non-additive main commit recommends pause and rejects advance.
  const m3 = commit({ 'publishers/packages/alpha.toml': null });
  run('update-ref', 'refs/remotes/origin/main', m3);
  const nonAdditive = await inspectPolicy(repo);
  assert.equal(nonAdditive.relation, 'non-additive');
  assert.equal(nonAdditive.recommended, 'pause');
  await assert.rejects(planCheckpoint(repo, 'advance'), /not strictly additive/);

  // Pause plans a Pause publication commit; once paused, double-pause fails and resume succeeds.
  const pausePlan = await planCheckpoint(repo, 'pause');
  assert.deepEqual(pausePlan.input.message, { headline: 'Pause publication' });
  run('switch', '-q', 'index');
  const iPaused = commit({}, 'Pause publication');
  run('update-ref', 'refs/remotes/origin/index', iPaused);
  run('switch', '-q', 'main');
  await assert.rejects(planCheckpoint(repo, 'pause'), /already paused/);
  const resumePlan = await planCheckpoint(repo, 'resume');
  assert.equal(resumePlan.input.expectedHeadOid, iPaused);
  assert.deepEqual(resumePlan.input.message, { headline: 'Resume publication', body: `Policy: ${m3}` });

  // Double-check Checkout tree matches state.tree.
  assert.equal(new Checkout(repo, iPaused).commit, iPaused);
});
