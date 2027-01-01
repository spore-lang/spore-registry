import { checkFormat, describe, expectedTagRef, registration } from './catalog.mjs';
import { oid, read, registry, Snapshot } from './git.mjs';
import { audience, verifyOidcJwt } from './oidc.mjs';
import { repository, subjectParts } from './record.mjs';
import { describeTargets, legacyKind, targetCatalog } from './targets.mjs';
import { available, exact, requireValid as check, toml } from './validation.mjs';
import { version } from './versions.mjs';

export const scope = 'https://github.com/' + registry;
export const defaultMaxArchiveBytes = 1_048_576n;
const maxAllowedArchiveBytes = 64n << 20n;
const githubLogin = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const positiveIntStr = /^[1-9]\d{0,19}$/;

export function checkLimits(bytes) {
  const limits = toml(bytes);
  check(exact(limits, ['max-archive-bytes']) &&
    typeof limits['max-archive-bytes'] === 'bigint' &&
    limits['max-archive-bytes'] > 0n &&
    limits['max-archive-bytes'] <= maxAllowedArchiveBytes,
    'invalid registry limits');
  return { maxArchiveBytes: limits['max-archive-bytes'] };
}

export async function readLimits(policy) {
  return (await policy.entry('limits.toml'))
    ? checkLimits(await policy.file('limits.toml'))
    : { maxArchiveBytes: defaultMaxArchiveBytes };
}

export function checkScope(bytes, expected) {
  const config = toml(bytes);
  check(exact(config, ['format', 'registry']) && config.format === 1n && config.registry === expected,
    'wrong publication scope');
}

export async function publisher(policy, subject, release, rev, target) {
  const [kind, name] = subjectParts(subject);
  version(release);
  check(oid.test(rev), 'expected a full commit ID');
  checkScope(await policy.file('publish.toml'), target);
  const bytes = await policy.file(`publishers/${subject}.toml`);
  const rule = registration(bytes, kind === 'tools');
  const limits = await readLimits(policy);
  const expectedRef = expectedTagRef(rule, release);
  const expectedWorkflow = `${rule.repository}/.github/workflows/${rule.publish.workflow}@${expectedRef}`;
  return { rule, name, subject, release, rev, target, expectedRef, expectedWorkflow, limits };
}

export async function authorizeOidc(submission, jwt, { expectedAudience = audience } = {}) {
  const claims = await verifyOidcJwt(jwt, { expectedAudience });
  const { rule, rev, expectedRef, expectedWorkflow } = submission;
  check(claims.repository === rule.repository, 'OIDC repository mismatch');
  check(typeof claims.repository_id === 'string' && positiveIntStr.test(claims.repository_id) &&
    BigInt(claims.repository_id) === rule['repository-id'], 'OIDC repository ID mismatch');
  check(typeof claims.repository_owner_id === 'string' && positiveIntStr.test(claims.repository_owner_id) &&
    BigInt(claims.repository_owner_id) === rule['owner-id'], 'OIDC owner ID mismatch');
  check(claims.sha === rev, 'OIDC commit SHA mismatch');
  check(claims.ref === expectedRef, 'OIDC ref does not match release tag');
  check(claims.job_workflow_ref === expectedWorkflow, 'OIDC workflow ref mismatch');
  if (rule.publish.environment !== undefined) {
    check(claims.environment === rule.publish.environment, 'OIDC environment mismatch');
  }
  check(typeof claims.actor === 'string' && githubLogin.test(claims.actor) &&
    typeof claims.actor_id === 'string' && positiveIntStr.test(claims.actor_id),
    'invalid OIDC actor identity');
  return {
    workflow: claims.job_workflow_ref,
    ...(claims.environment !== undefined && { environment: claims.environment }),
    ref: claims.ref,
    actor: claims.actor,
    actor_id: claims.actor_id,
  };
}

export function verifyGrantAgainstRule(submission, grant) {
  const { rule, expectedRef, expectedWorkflow } = submission;
  check(grant.ref === expectedRef, 'release tag policy changed');
  check(grant.workflow === expectedWorkflow, 'workflow policy changed');
  if (rule.publish.environment !== undefined) {
    check(grant.environment === rule.publish.environment, 'environment policy changed');
  }
}

export async function origin(rule) {
  const repo = await read(rule.repository);
  available(Number.isSafeInteger(repo.id) && Number.isSafeInteger(repo.owner?.id) &&
    typeof repo.visibility === 'string' && typeof repo.full_name === 'string');
  check(BigInt(repo.id) === rule['repository-id'] && BigInt(repo.owner.id) === rule['owner-id'] &&
    repo.full_name === rule.repository && repo.visibility === 'public', 'repository identity changed');
}

export async function checkReleaseTag({ rule, rev, expectedRef }) {
  await origin(rule);
  const tagName = expectedRef.slice('refs/tags/'.length);
  const data = await read(rule.repository, '/git/ref/tags/' + tagName);
  available(data.ref === expectedRef && typeof data.object?.sha === 'string' && oid.test(data.object.sha) &&
    typeof data.object?.type === 'string');
  if (data.object.type === 'commit') {
    check(data.object.sha === rev, 'tag moved');
    return;
  }
  check(data.object.type === 'tag', 'wrong tag reference type');
  const annotated = await read(rule.repository, '/git/tags/' + data.object.sha);
  available(annotated.sha === data.object.sha && typeof annotated.object?.type === 'string' &&
    typeof annotated.object?.sha === 'string' && oid.test(annotated.object.sha));
  check(annotated.object.type === 'commit' && annotated.object.sha === rev, 'tag moved');
}

function dependency(pin) {
  return new Snapshot(repository(pin.git, pin.rev), pin.rev);
}

export async function verifyRelease(request, grant, index, source, load = dependency) {
  const { rule, subject, name, release, rev } = request;
  checkFormat(await index.file('config.toml'));
  const destination = rule.targets ? 'releases/' + name : subject;
  const old = await index.record(`${destination}/${release}.toml`);
  const archives = new Map();
  const pin = rule.targets
    ? await describeTargets(source, rule, name, release, targetCatalog(index, (dep, p) => legacyKind(load(p), dep, p)),
      archives, { maxArchiveBytes: request.limits?.maxArchiveBytes ?? defaultMaxArchiveBytes })
    : await describe(await source.sources(rule), rule, name, release, rev, index);
  if (old) {
    check(!old.yanked && old.git === 'https://github.com/' + rule.repository && old.rev === rev &&
      old.sha256 === pin.sha256 && old.directory === rule.directory, 'immutable or withdrawn version');
    return null;
  }
  await index.requireUnpublished(name, release);
  return { subject, pin, workflow: grant.workflow, actor: `${grant.actor} (${grant.actor_id})`, archives };
}
