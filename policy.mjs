import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { indexCheckpoint, isAdditivePolicy, matchesTree, policyChangeKind, policyPaths, records } from './index.mjs';
import { Checkout, git, resolve } from './private/checkout.mjs';
import { api, oid, registry } from './private/git.mjs';
import { available, requireValid as check } from './private/validation.mjs';

const mutation = `mutation Checkpoint($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid tree { oid } parents(first: 2) { nodes { oid } } }
  }
}`;

function isAncestor(repo, older, newer) {
  try {
    git(repo, ['merge-base', '--is-ancestor', older, newer]);
    return true;
  } catch {
    return false;
  }
}

export async function inspectPolicy(repo, {
  indexRef = 'refs/remotes/origin/index',
  mainRef = 'refs/remotes/origin/main',
} = {}) {
  const index = new Checkout(repo, indexRef);
  const main = new Checkout(repo, mainRef);
  const checkpoint = indexCheckpoint(index);
  const live = await records(index, new Map());
  let relation = checkpoint.status;
  let recommended;
  if (checkpoint.status === 'paused') {
    recommended = 'resume';
  } else if (checkpoint.status !== 'active') {
    recommended = 'pause';
  } else if (checkpoint.policy === main.commit || matchesTree(main, new Checkout(repo, checkpoint.policy), policyPaths)) {
    relation = 'in-sync';
    recommended = 'none';
  } else if (isAncestor(repo, checkpoint.policy, main.commit) &&
    isAdditivePolicy(main, new Checkout(repo, checkpoint.policy), live)) {
    relation = 'additive';
    recommended = 'advance';
  } else {
    relation = 'non-additive';
    recommended = 'pause';
  }
  return {
    index: index.commit, tree: checkpoint.tree, status: checkpoint.status,
    policy: checkpoint.policy, main: main.commit, relation, recommended,
  };
}

export async function needsPause(repo, baseRef, {
  headRef = 'HEAD',
  indexRef = 'refs/remotes/origin/index',
} = {}) {
  const head = new Checkout(repo, headRef);
  const base = new Checkout(repo, baseRef);
  const index = new Checkout(repo, indexRef);
  const live = await records(index, new Map());
  const kind = await policyChangeKind(head, base, live);
  return { kind, needsPause: kind === 'mutating' };
}

export async function planCheckpoint(repo, action, {
  target,
  idempotent = false,
  indexRef = 'refs/remotes/origin/index',
  mainRef = 'refs/remotes/origin/main',
  repository = registry,
  branch = 'index',
} = {}) {
  check(['pause', 'resume', 'advance', 'sync', 'rollback-pause'].includes(action), `unknown action: ${action}`);
  const state = await inspectPolicy(repo, { indexRef, mainRef });
  const build = (effective, message) => ({
    action: effective,
    noop: false,
    state,
    input: {
      branch: { repositoryNameWithOwner: repository, branchName: branch },
      expectedHeadOid: state.index,
      fileChanges: {},
      message,
    },
  });
  const noop = reason => ({ action, noop: true, reason, state, input: null });

  if (action === 'pause') {
    if (state.status === 'paused') {
      if (idempotent) { return noop('already paused'); }
      check(false, 'publication is already paused');
    }
    return build('pause', { headline: 'Pause publication' });
  }

  if (action === 'rollback-pause') {
    if (state.status !== 'paused') { return noop('not paused'); }
    return build('resume', { headline: 'Resume publication', body: `Policy: ${state.main}` });
  }

  const mainSha = target ? resolve(repo, `${target}^{commit}`) : state.main;
  check(isAncestor(repo, mainSha, state.main), 'target policy commit must be on main');

  if (action === 'sync') {
    if (state.status === 'paused') {
      return build('resume', { headline: 'Resume publication', body: `Policy: ${mainSha}` });
    }
    if (state.status === 'active' && state.policy) {
      if (state.policy === mainSha || matchesTree(new Checkout(repo, mainSha), new Checkout(repo, state.policy), policyPaths)) {
        return noop('already in sync');
      }
      check(isAncestor(repo, state.policy, mainSha),
        'target policy commit must descend from current Policy checkpoint');
      const live = await records(new Checkout(repo, indexRef), new Map());
      check(isAdditivePolicy(new Checkout(repo, mainSha), new Checkout(repo, state.policy), live),
        'policy change is not strictly additive; pause publication first');
      return build('advance', { headline: 'Advance policy', body: `Policy: ${mainSha}` });
    }
    check(false, 'index is uninitialized; pause publication first');
  }

  if (action === 'resume') {
    if (state.status === 'active' && idempotent &&
      (state.policy === mainSha || matchesTree(new Checkout(repo, mainSha), new Checkout(repo, state.policy), policyPaths))) {
      return noop('already active');
    }
    check(state.status === 'paused', 'index is not paused; use advance for additive policy updates');
    return build('resume', { headline: 'Resume publication', body: `Policy: ${mainSha}` });
  }

  // action === 'advance'
  if (state.status === 'active' && idempotent && state.policy &&
    (state.policy === mainSha || matchesTree(new Checkout(repo, mainSha), new Checkout(repo, state.policy), policyPaths))) {
    return noop('already in sync');
  }
  check(state.status === 'active' && state.policy,
    'index must have an active Policy checkpoint; use resume when paused');
  check(isAncestor(repo, state.policy, mainSha),
    'target policy commit must descend from current Policy checkpoint');
  const live = await records(new Checkout(repo, indexRef), new Map());
  check(isAdditivePolicy(new Checkout(repo, mainSha), new Checkout(repo, state.policy), live),
    'policy change is not strictly additive; pause publication first');
  return build('advance', { headline: 'Advance policy', body: `Policy: ${mainSha}` });
}

export async function applyCheckpoint(plan, token, graphql = api) {
  if (plan.noop) { return null; }
  check(typeof token === 'string' && token.length > 0, 'missing GitHub token');
  const result = await graphql('/graphql', { token, body: { query: mutation, variables: { input: plan.input } } });
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    const messages = result.errors.map(error => error?.message).filter(Boolean).join('; ');
    throw new Error(messages ? `GraphQL checkpoint failed: ${messages}` : 'Registry snapshot unavailable');
  }
  const commit = result.data?.createCommitOnBranch?.commit;
  available(typeof commit?.oid === 'string' && oid.test(commit.oid) &&
    commit.tree?.oid === plan.state.tree && commit.parents?.nodes?.length === 1 &&
    commit.parents.nodes[0].oid === plan.input.expectedHeadOid);
  return commit.oid;
}

export async function runCheckpoint(repo, action, token, options = {}) {
  const { attempts = 3, refresh, graphql = api, ...planOptions } = options;
  let lastError;
  for (let i = 0; i < attempts; i++) {
    if (i > 0 && refresh) { await refresh(); }
    const plan = await planCheckpoint(repo, action, planOptions);
    if (plan.noop) { return { ...plan, oid: null }; }
    try {
      const commitOid = await applyCheckpoint(plan, token, graphql);
      return { ...plan, oid: commitOid };
    } catch (error) {
      lastError = error;
      if (i + 1 >= attempts || !refresh) { throw error; }
    }
  }
  throw lastError;
}

function readToken() {
  if (process.env.GITHUB_TOKEN) { return process.env.GITHUB_TOKEN.trim(); }
  return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function refreshOrigin(repo) {
  git(repo, ['fetch', '--quiet', 'origin', 'main', 'index']);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      idempotent: { type: 'boolean' },
      json: { type: 'boolean' },
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      repo: { type: 'string', default: '.' },
      index: { type: 'string', default: 'refs/remotes/origin/index' },
      main: { type: 'string', default: 'refs/remotes/origin/main' },
      retry: { type: 'string', default: '3' },
    },
  });
  const [command, target] = positionals;
  if (command === 'needs-pause') {
    check(values.base, 'expected --base COMMIT');
    const result = await needsPause(values.repo, values.base, { headRef: values.head, indexRef: values.index });
    console.log(values.json ? JSON.stringify(result) : result.kind);
    return;
  }
  if (command === 'status') {
    const state = await inspectPolicy(values.repo, { indexRef: values.index, mainRef: values.main });
    console.log(values.json ? JSON.stringify(state, null, 2)
      : `index:       ${state.index} (${state.status})\n` +
        `policy:      ${state.policy ?? '(paused)'}\n` +
        `main:        ${state.main}\n` +
        `relation:    ${state.relation}\n` +
        `recommended: ${state.recommended}`);
    return;
  }
  check(['pause', 'resume', 'advance', 'sync', 'rollback-pause'].includes(command),
    'usage: node policy.mjs <status|needs-pause|pause|resume|advance|sync|rollback-pause> [MAIN_SHA] [--idempotent] [--dry-run]');
  const planOptions = {
    target,
    idempotent: Boolean(values.idempotent),
    indexRef: values.index,
    mainRef: values.main,
  };
  if (values['dry-run']) {
    const plan = await planCheckpoint(values.repo, command, planOptions);
    console.log(JSON.stringify(plan.noop ? { noop: true, reason: plan.reason } : plan.input, null, 2));
    return;
  }
  const attempts = Math.max(1, Math.min(5, Number(values.retry) || 1));
  const result = await runCheckpoint(values.repo, command, readToken(), {
    ...planOptions,
    attempts,
    refresh: () => refreshOrigin(values.repo),
  });
  console.log(result.noop ? `${command}: noop (${result.reason})` : `${result.action}: ${result.oid}`);
}

if (import.meta.main) { await main(); }
