import { createMessage, enums, readKeys, readSignature, verify } from 'openpgp';
import { checkFormat, describe, registration } from './catalog.mjs';
import { oid, read, ref, registry, Snapshot } from './git.mjs';
import { repository, subjectParts } from './record.mjs';
import { describeTargets, legacyKind, targetCatalog } from './targets.mjs';
import { available, decode, encode, exact, hash, objectId, Rejected, requireValid as check, toml } from './validation.mjs';
import { version } from './versions.mjs';

export const scope = 'https://github.com/' + registry;
export const marker = '-----BEGIN PGP SIGNATURE-----\n';

export function checkScope(bytes, expected) {
  const config = toml(bytes);
  check(exact(config, ['format', 'registry']) && config.format === 1n && config.registry === expected,
    'wrong publication scope');
}

export async function publicKey(policy, fingerprint) {
  const armor = decode(await policy.file(`maintainers/${fingerprint}.asc`));
  check(armor.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----') && armor.lastIndexOf('-----BEGIN PGP ') === 0 &&
    /\n-----END PGP PUBLIC KEY BLOCK-----\n?$/.test(armor), 'expected one public key');
  const keys = await readKeys({ armoredKeys: armor });
  check(keys.length === 1 && !keys[0].isPrivate() && keys[0].getFingerprint().toUpperCase() === fingerprint,
    'wrong registered key');
  return keys[0];
}

export async function signature(armor) {
  check(armor.startsWith(marker) && armor.lastIndexOf('-----BEGIN PGP ') === 0 &&
    /\n-----END PGP SIGNATURE-----\n?$/.test(armor), 'expected one signature');
  try {
    const proof = await readSignature({ armoredSignature: armor });
    check(proof.packets.length === 1 && proof.packets[0].signatureType === enums.signature.binary,
      'expected one binary document signature');
    return proof;
  } catch { throw new Rejected('invalid signature'); }
}

async function authenticate(keys, payload, proof) {
  try {
    const message = await createMessage({ binary: encode(payload) });
    const { signatures } = await verify({ message, signature: proof, verificationKeys: keys, format: 'binary' });
    check(signatures.length === 1, 'expected one signature');
    const [signed] = signatures;
    await signed.verified;
    const issuers = keys.filter(cert => cert.getKeys(signed.keyID).length);
    check(issuers.length === 1 && issuers[0].getKeys(signed.keyID).length === 1, 'ambiguous signer');
    // OpenPGP.js verifies eligibility at signing time. Publication also needs it now.
    await issuers[0].getSigningKey(signed.keyID);
    return issuers[0].getFingerprint().toUpperCase();
  } catch { throw new Rejected('unauthorized signature'); }
}

export async function publisher(policy, subject, release, tag, target) {
  const [kind, name] = subjectParts(subject);
  version(release);
  check(oid.test(tag), 'expected a full tag object ID');
  checkScope(await policy.file('publish.toml'), target);
  const bytes = await policy.file(`publishers/${subject}.toml`);
  const rule = registration(bytes, kind === 'tools');
  const keys = [];
  for (const key of new Set(rule.publish.keys)) { keys.push(await publicKey(policy, key)); }
  return { rule, keys, name, subject, release, tag, target, digest: await hash('SHA-256', bytes),
    label: `spore/${subject}/v${release}` };
}

export async function authorize({ keys, target, label, tag }, proof) {
  await authenticate(keys, `spore-submit-v1\nregistry ${target}\ntag ${label}\nobject ${tag}\n`, proof);
}

export function maintainerPayload(fingerprint, meta, target = scope) {
  const lines = [
    'spore-maintainer-v1',
    `registry ${target}`,
    `fingerprint ${fingerprint}`,
    `github ${meta.github}`,
    `github-id ${meta['github-id']}`,
    `scope ${meta.scope}`,
  ];
  if (meta.scope === 'organization') { lines.push(`owner-id ${meta['owner-id']}`); }
  return lines.join('\n') + '\n';
}

export async function verifyMaintainer(key, fingerprint, meta, target = scope) {
  const signer = await authenticate([key], maintainerPayload(fingerprint, meta, target), await signature(meta.proof));
  check(signer === fingerprint, 'wrong maintainer proof signer');
}

export async function origin(rule) {
  const repo = await read(rule.repository);
  available(Number.isSafeInteger(repo.id) && Number.isSafeInteger(repo.owner?.id) &&
    typeof repo.visibility === 'string' && typeof repo.full_name === 'string');
  check(BigInt(repo.id) === rule['repository-id'] && BigInt(repo.owner.id) === rule['owner-id'] &&
    repo.full_name === rule.repository && repo.visibility === 'public', 'repository identity changed');
}

export async function checkTag({ rule, label, tag }) {
  await origin(rule);
  check(await ref(rule.repository, 'tags/' + label) === tag, 'tag moved');
}

export async function remoteTag(request) {
  await checkTag(request);
  const data = await read(request.rule.repository, '/git/tags/' + request.tag);
  available(data.sha === request.tag && typeof data.tag === 'string' &&
    typeof data.object?.type === 'string' && typeof data.object.sha === 'string' && oid.test(data.object.sha));
  check(data.tag === request.label && data.object.type === 'commit', 'wrong tag name or target');
  const { payload, signature: armor, reason } = data.verification ?? {};
  check(reason !== 'unsigned', 'unsigned tag');
  // Missing or lossy GitHub bytes are not evidence against the publisher.
  available(typeof payload === 'string' && typeof armor === 'string' &&
    await objectId('tag', encode(payload + armor)) === request.tag);
  return { rev: data.object.sha, payload, armor };
}

function dependency(pin) {
  return new Snapshot(repository(pin.git, pin.rev), pin.rev);
}

export async function verifyRelease(request, { rev, payload, armor }, index, source, load = dependency) {
  const { rule, keys, label, target, digest, subject, name, release, tag } = request;
  const header = `object ${rev}\ntype commit\ntag ${label}\ntagger `;
  const split = payload.indexOf('\n\n');
  check(oid.test(rev) && payload.startsWith(header) && split > header.length &&
    !payload.slice(header.length, split).includes('\n') && !payload.includes(marker), 'invalid tag headers');
  const body = payload.slice(split + 2);
  const prefix = `spore-publish-v1\nregistry ${target}\nregistration ${digest}\nsource `;
  check(body.startsWith(prefix) && /^[0-9a-f]{64}\n$/.test(body.slice(prefix.length)),
    'wrong registry, registration or source');
  const sha256 = body.slice(prefix.length, -1);
  const signer = await authenticate(keys, payload, await signature(armor));
  checkFormat(await index.file('config.toml'));
  const destination = rule.targets ? 'releases/' + name : subject;
  const old = await index.record(`${destination}/${release}.toml`);
  if (old) {
    check(!old.yanked && old.git === 'https://github.com/' + rule.repository && old.rev === rev &&
      old.sha256 === sha256 && old.directory === rule.directory, 'immutable or withdrawn version');
    return null;
  }
  await index.requireUnpublished(name, release);
  const archives = new Map();
  const pin = rule.targets
    ? await describeTargets(source, rule, name, release, targetCatalog(index, (dep, p) => legacyKind(load(p), dep, p)), archives)
    : await describe(await source.sources(rule), rule, name, release, rev, index);
  check(pin.sha256 === sha256, 'source checksum mismatch');
  return { subject, pin, tag, signer, archives };
}
