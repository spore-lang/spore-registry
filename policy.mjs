import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { indexCheckpoint, isAdditivePolicy, matchesTree, policyPaths, records } from './index.mjs';
import { Checkout, git, resolve } from './private/checkout.mjs';
import { api, oid, registry } from './private/git.mjs';
import { maintainerPayload, scope } from './private/publish.mjs';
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

export async function planCheckpoint(repo, action, {
  target,
  indexRef = 'refs/remotes/origin/index',
  mainRef = 'refs/remotes/origin/main',
  repository = registry,
  branch = 'index',
} = {}) {
  check(['pause', 'resume', 'advance'].includes(action), `unknown action: ${action}`);
  const state = await inspectPolicy(repo, { indexRef, mainRef });
  let message;
  if (action === 'pause') {
    check(state.status !== 'paused', 'publication is already paused');
    message = { headline: 'Pause publication' };
  } else {
    const mainSha = target ? resolve(repo, `${target}^{commit}`) : state.main;
    check(isAncestor(repo, mainSha, state.main), 'target policy commit must be on main');
    if (action === 'resume') {
      check(state.status === 'paused', 'index is not paused; use advance for additive policy updates');
      message = { headline: 'Resume publication', body: `Policy: ${mainSha}` };
    } else {
      check(state.status === 'active' && state.policy,
        'index must have an active Policy checkpoint; use resume when paused');
      check(isAncestor(repo, state.policy, mainSha),
        'target policy commit must descend from current Policy checkpoint');
      const live = await records(new Checkout(repo, indexRef), new Map());
      check(isAdditivePolicy(new Checkout(repo, mainSha), new Checkout(repo, state.policy), live),
        'policy change is not strictly additive; pause publication first');
      message = { headline: 'Advance policy', body: `Policy: ${mainSha}` };
    }
  }
  return {
    state,
    input: {
      branch: { repositoryNameWithOwner: repository, branchName: branch },
      expectedHeadOid: state.index,
      message,
    },
  };
}

export async function applyCheckpoint(plan, token, graphql = api) {
  check(typeof token === 'string' && token.length > 0, 'missing GitHub token');
  const result = await graphql('/graphql', { token, body: { query: mutation, variables: { input: plan.input } } });
  const commit = result.data?.createCommitOnBranch?.commit;
  available(!result.errors && typeof commit?.oid === 'string' && oid.test(commit.oid) &&
    commit.tree?.oid === plan.state.tree && commit.parents?.nodes?.length === 1 &&
    commit.parents.nodes[0].oid === plan.input.expectedHeadOid);
  return commit.oid;
}

function readToken() {
  if (process.env.GITHUB_TOKEN) { return process.env.GITHUB_TOKEN.trim(); }
  return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      repo: { type: 'string', default: '.' },
      index: { type: 'string', default: 'refs/remotes/origin/index' },
      main: { type: 'string', default: 'refs/remotes/origin/main' },
      fingerprint: { type: 'string' },
      github: { type: 'string' },
      'github-id': { type: 'string' },
      scope: { type: 'string', default: 'personal' },
      'owner-id': { type: 'string' },
    },
  });
  const [command, target] = positionals;
  if (command === 'maintainer-payload') {
    check(values.fingerprint && /^[A-F0-9]{40}$/.test(values.fingerprint), 'expected 40-hex uppercase --fingerprint');
    check(values.github && values['github-id'] && /^\d+$/.test(values['github-id']),
      'expected --github LOGIN and numeric --github-id ID');
    check(['personal', 'organization'].includes(values.scope), 'expected --scope personal|organization');
    const meta = { github: values.github, 'github-id': BigInt(values['github-id']), scope: values.scope };
    if (values.scope === 'organization') {
      check(values['owner-id'] && /^\d+$/.test(values['owner-id']), 'organization scope requires numeric --owner-id');
      meta['owner-id'] = BigInt(values['owner-id']);
    }
    process.stdout.write(maintainerPayload(values.fingerprint, meta, scope));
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
  check(['pause', 'resume', 'advance'].includes(command),
    'usage: node policy.mjs <status|pause|resume|advance|maintainer-payload> [MAIN_SHA] [--dry-run]');
  const plan = await planCheckpoint(values.repo, command, {
    target, indexRef: values.index, mainRef: values.main,
  });
  if (values['dry-run']) {
    console.log(JSON.stringify(plan.input, null, 2));
    return;
  }
  const sha = await applyCheckpoint(plan, readToken());
  console.log(`${command}: ${sha}`);
}

if (import.meta.main) { await main(); }
