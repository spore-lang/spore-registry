import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { audit } from '../index.mjs';
import { applyCheckpoint, inspectPolicy, needsPause, planCheckpoint, runCheckpoint } from '../policy.mjs';
import { expectedTagRef, registration } from './catalog.mjs';
import { Checkout, git, resolve } from './checkout.mjs';
import { scope } from './publish.mjs';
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

function makeRule({
  repo = 'example/pkg', repoId = 10, ownerId = 20, type = 'package',
  workflow = 'release.yml', environment, tagPrefix,
} = {}) {
  const lines = [
    `repository = "${repo}"`,
    `repository-id = ${repoId}`,
    `owner-id = ${ownerId}`,
    `type = "${type}"`,
    '',
    '[publish]',
    `workflow = "${workflow}"`,
  ];
  if (environment !== undefined) { lines.push(`environment = "${environment}"`); }
  if (tagPrefix !== undefined) { lines.push(`tag-prefix = "${tagPrefix}"`); }
  return lines.join('\n') + '\n';
}

await test('OIDC registration schema validates workflow, environment, tag-prefix, and rejects legacy keys', () => {
  const ok = registration(encode(makeRule({ environment: 'release', tagPrefix: 'pkg-v' })), false);
  assert.equal(expectedTagRef(ok, '0.1.0'), 'refs/tags/pkg-v0.1.0');
  const def = registration(encode(makeRule()), false);
  assert.equal(expectedTagRef(def, '0.1.0'), 'refs/tags/v0.1.0');

  for (const badWorkflow of ['../release.yml', 'sub/release.yml', '.hidden.yml', 'release.sh', '']) {
    assert.throws(() => registration(encode(makeRule({ workflow: badWorkflow })), false), /workflow/);
  }
  for (const badPrefix of ['', '/v', 'v/', 'a//b', 'a..b', 'bad prefix']) {
    assert.throws(() => registration(encode(makeRule({ tagPrefix: badPrefix })), false), /tag prefix/);
  }
  assert.throws(() => registration(encode(makeRule({ environment: '' })), false), /environment/);
  assert.throws(
    () => registration(encode('repository="a/b"\nrepository-id=1\nowner-id=2\ntype="package"\n[publish]\nkeys=["' + 'A'.repeat(40) + '"]\n'), false),
    /workflow/,
  );
});

await test('additive brand-new OIDC registrations skip pause while mutations still require pause', async t => {
  const { repo, run, commit } = repository(t);
  const base = commit({
    'config.toml': 'format=1\n',
    'publish.toml': policy,
    'publishers/packages/alpha.toml': makeRule({ repo: 'example/alpha', repoId: 1, ownerId: 2 }),
  });
  run('switch', '-q', '-c', 'index', base);
  const activeIndex = commit({ 'packages/alpha/1.2.3.toml': render(pin) }, `Resume publication\n\nPolicy: ${base}`);
  run('update-ref', 'refs/remotes/origin/index', activeIndex);
  run('switch', '-q', 'main');

  // Brand-new package registration skips pause.
  const addedPkg = commit({
    'publishers/packages/beta.toml': makeRule({ repo: 'example/beta', repoId: 2, ownerId: 2, environment: 'release' }),
  });
  assert.equal(await audit(repo, base, assert.fail), 0);

  // Modifying an existing registration (e.g. changing workflow) requires Pause publication
  // on merge_group, while pull_request review can pre-check with allowUnpaused.
  commit({
    'publishers/packages/alpha.toml': makeRule({ repo: 'example/alpha', repoId: 1, ownerId: 2, workflow: 'other.yml' }),
  });
  assert.deepEqual(await needsPause(repo, addedPkg), { kind: 'mutating', needsPause: true });
  assert.equal(await audit(repo, addedPkg, assert.fail, { allowUnpaused: true }), 0);
  await assert.rejects(audit(repo, addedPkg, assert.fail), /pause publication on the protected index first/);

  // Deleting a registration also requires Pause publication.
  run('reset', '--hard', addedPkg);
  commit({ 'publishers/packages/beta.toml': null });
  await assert.rejects(audit(repo, addedPkg, assert.fail), /pause publication on the protected index first/);

  // Re-registering a name with historical records on origin/index still requires Pause publication.
  run('reset', '--hard', addedPkg);
  run('switch', '-q', 'index');
  const withHistorical = commit(
    { 'packages/omega/1.2.3.toml': render({ ...pin, yanked: true }) },
    `Publish packages/omega/1.2.3.toml\n\nPolicy: ${base}`,
  );
  run('update-ref', 'refs/remotes/origin/index', withHistorical);
  run('switch', '-q', 'main');
  commit({
    'publishers/packages/omega.toml': makeRule({ repo: 'example/omega', repoId: 4, ownerId: 2 }),
  });
  await assert.rejects(audit(repo, addedPkg, assert.fail), /pause publication on the protected index first/);
});

await test('policy checkpoint planner enforces pause, resume, advance, and CAS tree invariants', async t => {
  const { repo, run, commit } = repository(t);
  const m1 = commit({
    'config.toml': 'format=1\n',
    'publish.toml': policy,
    'publishers/packages/alpha.toml': makeRule({ repo: 'example/alpha', repoId: 1, ownerId: 2 }),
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
    'publishers/packages/beta.toml': makeRule({ repo: 'example/beta', repoId: 2, ownerId: 2 }),
  });
  run('update-ref', 'refs/remotes/origin/main', m2);
  const additive = await inspectPolicy(repo);
  assert.equal(additive.relation, 'additive');
  assert.equal(additive.recommended, 'advance');
  const advPlan = await planCheckpoint(repo, 'advance');
  assert.equal(advPlan.input.expectedHeadOid, i1);
  assert.deepEqual(advPlan.input.message, { headline: 'Advance policy', body: `Policy: ${m2}` });
  assert.deepEqual(advPlan.input.fileChanges, {});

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
  await assert.rejects(
    applyCheckpoint(advPlan, 'tok', async () => ({ errors: [{ message: 'expectedHeadOid mismatch' }] })),
    /GraphQL checkpoint failed: expectedHeadOid mismatch/,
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

  assert.equal(new Checkout(repo, iPaused).commit, iPaused);
});

await test('idempotent sync, rollback-pause, needsPause, and CAS retry handle races safely', async t => {
  const { repo, run, commit } = repository(t);
  const m1 = commit({
    'config.toml': 'format=1\n',
    'publish.toml': policy,
    'publishers/packages/alpha.toml': makeRule({ repo: 'example/alpha', repoId: 1, ownerId: 2 }),
  });
  run('switch', '-q', '-c', 'index', m1);
  const i1 = commit({}, `Resume publication\n\nPolicy: ${m1}`);
  run('update-ref', 'refs/remotes/origin/index', i1);
  run('update-ref', 'refs/remotes/origin/main', m1);
  run('switch', '-q', 'main');

  // Docs-only change needs no pause; sync and rollback-pause are no-ops when in-sync and active.
  const docs = commit({ README: 'updated\n' });
  assert.deepEqual(await needsPause(repo, m1), { kind: 'none', needsPause: false });
  run('update-ref', 'refs/remotes/origin/main', docs);
  assert.equal((await planCheckpoint(repo, 'sync')).noop, true);
  assert.equal((await planCheckpoint(repo, 'rollback-pause')).noop, true);

  // Modifying limits.toml is a mutating policy change and requires pause.
  commit({ 'limits.toml': 'max-archive-bytes = 2097152\n' });
  assert.deepEqual(await needsPause(repo, docs), { kind: 'mutating', needsPause: true });
  run('reset', '--hard', docs);

  // Additive new package needs no pause and sync chooses advance.
  const added = commit({ 'publishers/packages/beta.toml': makeRule({ repo: 'example/beta', repoId: 2, ownerId: 2 }) });
  assert.deepEqual(await needsPause(repo, docs), { kind: 'additive', needsPause: false });
  run('update-ref', 'refs/remotes/origin/main', added);
  const syncAdv = await planCheckpoint(repo, 'sync');
  assert.equal(syncAdv.action, 'advance');
  assert.equal(syncAdv.noop, false);

  // Paused state makes pause --idempotent a no-op, while rollback-pause and sync both resume to main.
  run('switch', '-q', 'index');
  const iPaused = commit({}, 'Pause publication');
  run('update-ref', 'refs/remotes/origin/index', iPaused);
  run('switch', '-q', 'main');
  assert.equal((await planCheckpoint(repo, 'pause', { idempotent: true })).noop, true);
  const rollback = await planCheckpoint(repo, 'rollback-pause');
  assert.equal(rollback.action, 'resume');
  assert.deepEqual(rollback.input.message, { headline: 'Resume publication', body: `Policy: ${added}` });
  const syncRes = await planCheckpoint(repo, 'sync');
  assert.equal(syncRes.action, 'resume');

  // runCheckpoint retries after a stale expectedHeadOid race when refresh updates origin/index.
  run('switch', '-q', 'index');
  const iRacing = commit({ 'packages/alpha/1.2.3.toml': render(pin) }, `Publish packages/alpha/1.2.3.toml\n\nPolicy: ${m1}`);
  run('update-ref', 'refs/remotes/origin/index', i1);
  run('switch', '-q', 'main');
  let calls = 0;
  const pausedOid = 'e'.repeat(40);
  const retried = await runCheckpoint(repo, 'pause', 'tok', {
    idempotent: true,
    attempts: 3,
    refresh: () => { run('update-ref', 'refs/remotes/origin/index', iRacing); },
    graphql: async (_path, { body }) => {
      calls++;
      if (calls === 1) {
        assert.equal(body.variables.input.expectedHeadOid, i1);
        return { errors: [{ message: 'stale expectedHeadOid' }] };
      }
      assert.equal(body.variables.input.expectedHeadOid, iRacing);
      const tree = resolve(repo, `${iRacing}^{tree}`);
      return { data: { createCommitOnBranch: { commit: { oid: pausedOid, tree: { oid: tree }, parents: { nodes: [{ oid: iRacing }] } } } } };
    },
  });
  assert.equal(calls, 2);
  assert.equal(retried.oid, pausedOid);
});
