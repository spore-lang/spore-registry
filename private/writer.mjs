import { api, oid, RateLimited, read, ref, registry, Snapshot } from './git.mjs';
import { installationToken } from './github.mjs';
import { releasePath, render } from './record.mjs';
import { available, requireValid } from './validation.mjs';

const actorPattern = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38} \([0-9]{1,20}\)$/;
const workflowRefPattern = /^\P{Cc}{1,512}$/u;

function same(a, b) {
  return a?.sha === b?.sha && a?.mode === b?.mode && a?.type === b?.type;
}

export async function openIndex(policy) {
  const { reader } = policy;
  const base = await ref(registry, 'heads/index', reader);
  const commit = await read(registry, '/git/commits/' + base, reader);
  available(commit.sha === base && typeof commit.message === 'string');
  const lines = commit.message.split('\n').filter(line => line.startsWith('Policy:'));
  const approved = lines[0]?.slice('Policy: '.length);
  available(lines.length === 1 && oid.test(approved) && lines[0] === `Policy: ${approved}`);
  if (approved !== policy.commit) {
    // Unrelated changes to main do not require a new authorization checkpoint.
    const previous = await policy.tree(approved);
    const current = await policy.directory('');
    for (const name of ['publish.toml', 'limits.toml', 'publishers']) {
      available(same(previous.get(name), current.get(name)));
    }
  }
  return new Snapshot(registry, base, reader);
}

async function unchanged(main, index, reader) {
  const tips = await Promise.all([ref(registry, 'heads/main', reader), ref(registry, 'heads/index', reader)]);
  available(tips[0] === main && tips[1] === index);
}

// Compare sibling object IDs along the path, without fetching unrelated subtrees.
async function confirm(before, after, path, content) {
  let parent = '';
  for (const name of path.split('/')) {
    const left = await before.directory(parent);
    const right = await after.directory(parent);
    available(right.size === left.size + Number(!left.has(name)) && right.has(name));
    for (const [sibling, entry] of left) {
      if (sibling !== name) { available(same(entry, right.get(sibling))); }
    }
    parent = parent ? `${parent}/${name}` : name;
    const entry = right.get(name);
    if (parent !== path) { available(entry.type === 'tree' && entry.mode === '040000'); }
  }
  const bytes = await after.file(path);
  available(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) === content);
}

const mutation = `mutation Publish($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid parents(first: 2) { nodes { oid } } } }
}`;

export async function append(secret, policy, index, { subject, pin, workflow, actor }) {
  const path = releasePath(subject, pin);
  requireValid(typeof workflow === 'string' && workflowRefPattern.test(workflow) &&
    typeof actor === 'string' && actorPattern.test(actor), 'invalid publication receipt');
  // FileAddition can replace an existing file. Prove absence at the exact CAS base.
  requireValid(!await index.entry(path), 'release already exists');
  const { commit: base, reader } = index;
  const main = policy.commit;
  const content = render(pin);
  const input = {
    branch: { repositoryNameWithOwner: registry, branchName: 'index' }, expectedHeadOid: base,
    message: { headline: `Publish ${path}`, body: `Policy: ${main}\nWorkflow: ${workflow}\nActor: ${actor}` },
    fileChanges: { additions: [{ path, contents: btoa(content) }] },
  };
  await unchanged(main, base, reader);
  const token = await installationToken(secret, 'write');
  const result = await api('/graphql', { token, body: { query: mutation, variables: { input } } });
  const commit = result.data?.createCommitOnBranch?.commit;
  available(!result.errors && typeof commit?.oid === 'string' && oid.test(commit.oid) &&
    commit.parents.nodes.length === 1 && commit.parents.nodes[0].oid === base);
  // Once submitted, even an invalid read-back is uncertain, not a rejection.
  try {
    await unchanged(main, commit.oid, reader);
    await confirm(index, new Snapshot(registry, commit.oid, reader), path, content);
  } catch (error) {
    if (error?.constructor === RateLimited) { throw error; }
    throw new Error('Index update not confirmed', { cause: error });
  }
}
