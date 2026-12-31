# Signed publication v1

This protocol is opt-in. Check `main` for [the activation marker](#activation-and-hosting).
A signed Git tag identifies the release. A separately signed POST asks the registry to verify
it. Only the protected Git index publishes it. There is no tag discovery.

## Register once

Review names, repository ownership, roles and public keys on `main`.
For [unified packages](TARGETS.md), register the allowed targets together
under `publishers/packages/`. The single-role v1 registration for a library
in `publishers/packages/math.toml` looks like this:

```toml
repository = "example/math"
repository-id = 123
owner-id = 456
type = "package"

[publish]
keys = ["0123456789ABCDEF0123456789ABCDEF01234567"]
```

These are placeholders. Check the exact GitHub `full_name`, `id`, `owner.id`
and public visibility. A package or platform lives at the repository root;
use `type = "platform"` for the latter. For a tool, use
`publishers/tools/calc.toml`, `type = "application"` and a top-level
`directory = "apps/calc"` (or `""` for the root). Tools in one repository can
have separate registrations and version histories.

Check each OpenPGP primary fingerprint independently. Store the ASCII-armored
**public** key in `maintainers/<FINGERPRINT>.asc` using 40 uppercase hex digits.
For every new key added after activation, also commit paired identity metadata in
`maintainers/<FINGERPRINT>.toml`:

```toml
github = "example-user"
github-id = 123456
scope = "personal" # or "organization" (requires owner-id = <org-id>)
proof = """
-----BEGIN PGP SIGNATURE-----
...
-----END PGP SIGNATURE-----
"""
```

Generate the exact LF-terminated proof payload with
`node policy.mjs maintainer-payload --fingerprint <FP> --github <LOGIN> --github-id <ID> [--scope organization --owner-id <ORG_ID>]`
and sign it as a detached binary document (`gpg --detach-sign --armor`).
CI verifies the signature against `maintainers/<FINGERPRINT>.asc` and locks
`scope = "organization"` keys to repositories with the matching `owner-id`,
preventing accidental reuse across unrelated accounts.

CI checks the registration and parses each public key in isolation, even
before activation. It must contain just the named primary key, with signing
capability on the primary or a subkey. A listed key authorizes new versions
of this subject only. Review additions, removals, transfers and withdrawals
by PR. Removing a key or changing an existing rule invalidates unprocessed
requests under the old rule, not existing pins. [Pause writes](#changing-policy)
before modifying or removing any active rule or key. Never grant source
maintainers index write access or put private material here.

### Name policy

A short name belongs to one project across libraries, platforms and tools.
Only one registration may own it. A project adding a CLI to its library
updates the same registration and publishes a [multi-target release](TARGETS.md).
The CLI automatically uses the library from that release. Legacy v1 locks
still exclude self-dependencies.

Prefer lowercase `kebab-case` within the [index grammar](README.md#git-index-v1).
`foo-bar` and `foo_bar` conflict across all roles. Use the registered
spelling literally in manifests, commands and signatures. `foo` does not
reserve `foo-extra`.

[CI](index.mjs) checks proposed registrations against each other and the
catalog, including withdrawn versions on the protected `index`. The names
`spore`, `sporec`, `sporex`, `sp`, `spc`, `spx`, `std`, `builtin`,
`spore-registry` and `spore-lsp` are reserved for `spore-lang` (GitHub owner
ID `272224556`). The same separator rule applies. Other `spore-` names need
review for implied endorsement, not automatic rejection. The language team
has no priority on general names such as `json`, `http` and `math`.

**First complete, valid application wins.** In the registration PR, link a
public commit with a matching `spore.toml`, a working implementation and a
usage example or test. Show control of the repository and identify the public
signing key. Use the time the evidence became complete, not the time someone
opened an issue, created a repository or pushed a tag. Reject placeholders,
bulk reservations, typosquatting and impersonation. Check similar names and
all three catalog directories, including older tools and packages. Compiler
examples qualify only as independently useful, maintained projects, on the
same terms as other applicants.

**Before the first indexed version**, protect the name for 30 days from the
registration merge on `main`. Key rotation does not restart the clock. There
is no automatic expiry. After that period, notify the registrant and record
the notice, original merge date and release checks in a removal PR. Resolve
any pending or uncertain submissions before proceeding. [Pause writes](#changing-policy)
and recheck the protected catalog before merging. Any version blocks release
of the name. For example, with fresh refs:

```sh
git log -1 --first-parent --no-renames --diff-filter=A --format='%cI %H' origin/main -- publishers/packages/math.toml
git ls-tree -r --name-only origin/index -- packages/math tools/math releases/math
```

**After any version is indexed**, the name stays with the project permanently,
even if all versions are withdrawn, the repository disappears or the project
is inactive. Revoking publishing access never frees a name. A restoration or
handoff requires a reviewed PR showing project continuity, the current
maintainers' consent or documented recovery evidence, and verification of the
new repository and keys. Change only future authorization. Never reassign a
published name to an unrelated project or replace historical pins.

Reviewers check eligibility, the 30-day hold and continuity. CI allows the
same literal spelling across versions and cannot tell a handoff from a
reassignment. Document the decision in the PR. If evidence is missing or
contested, keep the existing claim until the dispute is resolved.

## Request a release

These CLI commands cover v1 sources. Test, update `spore.toml` and commit.
For tools commit the registry-only lock as well. Use Git, `gpg`, `curl` and
the registered OpenPGP signing identity in a trusted source checkout. Point
`origin` at the registered repository:

```sh
spore publish --dry-run
spore publish
spore publish --status --json
```

Pass the project directory for a tool, e.g. `spore publish apps/calc`.
After acceptance the CLI waits up to 30 seconds for verification. Check
`--status` at the same commit. It looks for the exact active pin first, then
uses the annotated tag to query the receipt. From CLI `0.0.1-alpha.4`, a
shallow checkout can recover the original tag from the registered repository.
A retry verifies its target, signed contents and signer before resubmitting.

- `published` (exit 0) confirms the pin. A `preview` also exits 0 but submits nothing.
- `accepted` (exit 3) is a durable receipt, not a release. `unpublished` (exit 3)
  means no matching pin and no receipt found or no tag to query.
- A failed connection, explicit refusal or uncertain result exits 1. After a
  timeout or interrupted reply (`unknown`), check status before retrying.
  Repeating `spore publish` reuses the same tag and signs a new POST. On
  `rejected`, inspect the reason. If the inputs change, use a new version.

Keep the commit reachable. Do not move a tag or retarget a version.

## What is signed

The tag is `spore/packages/math/v1.2.3` or `spore/tools/calc/v1.2.3`, without
`refs/tags/` in the signed header. It is an annotated Git tag pointing directly
at a commit. Sign the Git tag header (including its exact name and target),
blank line and these UTF-8 lines, each terminated by LF. Use OpenPGP binary
document signatures for both the tag and the separate POST:

```text
spore-publish-v1
registry https://github.com/spore-lang/spore-registry
registration <SHA-256 of the exact registration TOML blob>
source <release SHA-256>
```

Both digests are lowercase hex. Use the [v1 package or tool digest](README.md#what-the-checksum-covers)
for a `type` registration. A `targets` registration signs the [aggregate
release digest](TARGETS.md#digests) under `spore/packages/NAME/vVERSION`,
including when the only target is a tool.
The registry trusts neither the tagger string nor a forge verification badge.
It verifies against only the reviewed public keys, checks the repository and
owner IDs, then reads the signed commit's blobs without a checkout. It checks
role, directory, manifest, version, digest, dependencies and tool pins, not
compilation, safety or ABI compatibility. A new tool cannot lock a yanked or
incompatible dependency. A withdrawal does not invalidate historical locks.

Anyone can copy a public tag. To submit it, sign the following **different**
LF-terminated UTF-8 message with a registered key. `OID` here and in the URL
is the signed **tag object** ID (40 lowercase hex digits), not the commit ID.

```text
spore-submit-v1
registry https://github.com/spore-lang/spore-registry
tag spore/packages/math/v1.2.3
object <OID>
```

POST the detached ASCII-armored signature as `application/pgp-signature`
(1–16384 bytes, with `Content-Length`) to
`https://registry.spore-lang.dev/v1/publish/spore/packages/math/v1.2.3/<OID>`.
Only legacy v1 tools use the `spore/tools/` tag. GET the same URL without a signature.
Do not publish the submission signature in Git or logs.

## Receipts and verification

[worker.mjs](worker.mjs) authorizes the POST with a private `RUNNER` binding.
One SQLite-backed [Durable Object](https://developers.cloudflare.com/durable-objects/)
(`ctx.exports.Submission`) per tag and OID saves the receipt and
schedules its alarm atomically before replying. GET never starts work. The
JSON response contains `oid`, `status` and an optional `message`.

| HTTP | Status | Meaning |
| --- | --- | --- |
| 202 | `accepted` | Saved for verification. Repeating the POST returns the same receipt. |
| 200 | `indexed` | Re-read Git and check the exact active pin before reporting success. |
| 404 | `unpublished` | GET found no receipt. |
| 422 | `rejected` | Invalid submission or failed verification. An unauthorized POST cannot create or replace a receipt. |
| 503 | `unavailable` | Throttled or authorization unavailable. This POST was not accepted. A failed GET says nothing about an earlier POST. |
| 503 | `failed` | Verification retries exhausted. Check Git; a fresh authorized POST can retry. |

The alarm calls the [private Worker](private/worker.mjs) to recheck current policy, both
signatures and the exact source tag. Transient failures get up to three retries
within two hours of acceptance. For a GitHub rate limit the runner returns an
internal `429` with `Retry-After`. The receipt stays `accepted` and saves the
next alarm no earlier than the indicated delay or reset, with a minimum wait
of one minute that doubles on each retry. Neither a restart nor a duplicate
POST renews the budget. If the wait would exhaust it, the receipt becomes
`failed`. Poll with `spore publish --status` instead of resubmitting while
`accepted`.

If the writer succeeded but the reply was lost, replay finds the same immutable
record instead of appending again. A conflicting pin or a yank is never replaced.

## Archive storage

Before deploying either private Worker mode, bind `ARCHIVES` to the private
R2 bucket `spore-registry-archives` in the service account. Keep bucket
listing, public bucket endpoints and expiration rules disabled. The public
Worker forwards only [digest-qualified GET and HEAD requests](TARGETS.md#download-one-target)
to the private runner. Downloads share a rate-limit key separate from
submission and polling. They require no GitHub access and continue during
publication pauses.

For a signed v2 release the runner constructs one archive per target from
verified source blobs. After validating the signature, source digest and
lock, it conditionally creates each object at its download path (without the
leading slash). It checks the stored SHA-256 and byte count before requesting
an index write. A retry can reuse identical objects. Storage failures are
retryable and conflicting objects are never overwritten.

The index commit publishes all targets together. R2 and Git have separate
transactions. An interrupted attempt can leave unreferenced objects readable
by exact digest and filename. A successful download alone cannot establish
publication. Keep objects for withdrawn releases so existing locks can be
restored. Never delete a referenced object during rollback.

## Public Worker

[cloudflare.config.ts](cloudflare.config.ts) configures only the public edge.
From a clean checkout with Node.js 24.11+ LTS and pnpm 12, run:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
```

This lints and tests the Worker, runs `cf deploy --dry-run --no-provision`,
then exercises the built Worker and its SQLite alarm with a local stand-in for
`spore-registry-runner`. No account, keys or live services are needed. A dry run
cannot verify DNS, TLS, branch protection or the real runner.

Reserve distinct rate-limit namespaces before deploying. The public Worker
applies per-location, approximate limits before verification or receipt lookup:
`INGRESS` bounds short bursts (20 requests per 10 seconds per client IP and
method), `POST_INGRESS` bounds sustained submissions per IP (6 POSTs per 60
seconds, keeping a single IP from exhausting the private runner's per-location
allowance), and `GLOBAL_BURST` / `GLOBAL_SUSTAINED` bound aggregate traffic
across IPs per method (600 per 10 seconds and 1500 per 60 seconds). Polls do
not use the POST allowance. Clients behind a shared address share the per-IP
limits; none of these bindings is an identity or a strictly global quota.

Verify the account and zone and provision the private service and writer.
`RUNNER` binds to the Worker
`spore-registry-runner` in the same account, not a public URL. Give that Worker
no public routes, preview URLs or `workers.dev` hostname. Keep signing keys and
Git credentials out of the public Worker. Do not log request bodies.

Only an authorized operator should run `pnpm exec cf deploy` from a reviewed
revision. The custom domain is `registry.spore-lang.dev`; `workers.dev` and
version URLs are disabled. Preview builds are rejected so they cannot share the
production runner. Before activation, check HTTPS: a GET for an unused valid tag
and OID must return a JSON `404 unpublished`, not a routing error. An unsigned
POST must fail without creating a receipt. Monitor runner errors and exhausted
alarms. Rolling back Worker code does not roll back receipts or the Git catalog.

## Local verification

Use [publish.mjs](publish.mjs) with the [review dependencies](README.md#publish-a-release).
Give it a disposable **bare** registry with local `main` and `index` refs and a
repository-local commit identity. This checks the tag, not the HTTP submission.
It never pushes. Public mode reads GitHub anonymously over HTTPS.

```sh
node publish.mjs registry.git tools/calc 1.2.3 "$oid"          # verify only
node publish.mjs registry.git tools/calc 1.2.3 "$oid" --apply  # append locally
```

For a v2 request, use `packages/NAME` for every combination of targets.
Verification alone writes no files. With `--apply` the local runner stages
the same tarballs under `registry.git/v2/archives/<archive-sha256>/`
before updating the index. This mirrors the public URL layout outside the
Git tree and requires no cloud credentials.

Each new record gets one commit recording the policy revision, tag object
and signer. A local Git transaction checks both input refs and advances only
`index`. If either ref raced, refresh and reverify.

For a network-free rehearsal, use disposable repositories and keys. Commit
`publish.toml` with `format = 1` and `registry = "local"` alongside the rules
and `config.toml` in the fixture. Branch `index` from this snapshot and make a
bare clone. Point `SPORE_REGISTRY` at the absolute path of a trusted checkout
of that fixture's `index`. `spore publish` creates a local tag only (`pending`,
exit 3). For a package called `math` at version `1.2.3`:

```sh
oid=$(git -C /path/to/math rev-parse refs/tags/spore/packages/math/v1.2.3)
node publish.mjs registry.git packages/math 1.2.3 "$oid" --local-source /path/to/math --apply
```

Fast-forward the checkout and check `spore publish --status`. Local mode
uses the supplied repository instead of GitHub identity and transport checks.
It cannot sign for, or write into, a public-scope registry.

## Restricted index writer

[The writer](private/writer.mjs) is a module for the trusted verifier, not an
HTTP endpoint. It takes a verified release, not a patch, and renders one new
file. GitHub's `createCommitOnBranch` can replace files, so it checks that the
path is absent at the exact `expectedHeadOid` on `spore-lang/spore-registry:index`.
It checks both tips, the returned parent, the new blob and all sibling object
IDs along its path. A race, error or lost response requires fresh verification,
not an unconditional second write.

[GitHub App grants](private/github.mjs) are limited to this repository. Only
registry API reads use a read grant. The write grant is requested immediately
before the mutation. Neither grant goes to source repositories or raw URLs.

### Changing policy

GitHub's compare-and-swap protects **only `index`**. A final read of `main`
cannot undo a stale write. Distinguish strictly additive registrations from
policy mutations on an active registry:

- **Strictly additive additions** (only adding a brand-new registration whose
  name has no prior releases on `index`, and/or adding new `maintainers/` files
  without altering `publish.toml` or any existing registration or key): review
  and merge on `main` without pausing `index`, then append a same-tree
  `Advance policy` checkpoint pointing at the merged `main` commit.
- **Any mutation, removal, revocation, activation or catalog change**:

  1. Advance `index` by one single-parent, same-tree `Pause publication` commit
     without a `Policy:` line. Require the expected head. If a release wins the
     race, keep it and retry the pause from the new tip. Confirm the pause before
     allowing the policy merge. This invalidates outstanding writes.
  2. Keep the branch paused through review and merge. Never change policy first.
  3. To resume, append a same-tree checkpoint with one `Policy: <main commit>`
     line for the reviewed policy. Each release carries this authorization forward.
     Unrelated `main` changes do not affect it. Never reuse an old checkpoint.

Use [policy.mjs](policy.mjs) to inspect checkpoint state and submit atomic CAS
checkpoints over GitHub GraphQL without touching local branches:

```sh
git fetch origin main index
node policy.mjs status
node policy.mjs advance --dry-run   # after merging an additive registration PR
node policy.mjs pause --dry-run     # before merging a policy mutation or revocation PR
node policy.mjs resume --dry-run    # after merging while paused
```

Omit `--dry-run` to apply with `GITHUB_TOKEN` or `gh auth token`.
Enforce this ordering with protected branches and a trusted merge process.
The release writer cannot create the branch, pause, resume, or withdraw releases.

## Activation and hosting

The public `RUNNER` service binding calls `spore-registry-runner` directly.
[Its config](private/cloudflare.config.ts) has no routes, previews, custom
domains or `workers.dev`. The default build is paused and needs no secrets.
Only `publish` mode declares `WRITER_KEY`: the dedicated GitHub App's PKCS#8
DER private key as base64, supplied as a private runtime secret. Never give it
to CI, public code, a build or a preview. Never log proofs or credentials.

With the public Worker's Vite+ toolchain installed at the repository root,
check both builds without deploying or provisioning anything:

```sh
pnpm --dir private install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm exec vp build private --config ./vite.config.ts
(cd private && ../node_modules/.bin/cf deploy --prebuilt --dry-run --no-provision)
pnpm exec vp build private --config ./vite.config.ts --mode publish
(cd private && ../node_modules/.bin/cf deploy --prebuilt --mode publish --dry-run --no-provision)
node --test private/cloudflare.integration.mjs
```

Both private publication actions verify the detached proof and check the `index` checkpoint.
A pause prevents new acceptance and writes; an already accepted receipt can
exhaust its retries during a pause. Only `publish` reads the exact signed tag
and pinned sources. Missing signature bytes, truncated trees, rate limits and
uncertain writes are retryable, not invalid signatures. A verified conflicting
or withdrawn version is rejected. The service never executes published code.

Enforce ingress limits before enabling writes. The private limiter bounds
well-formed requests before acquiring credentials (12 per minute **per action
and location**, approximate). Reserve its namespace in the account first.
This is not a global quota: anonymous source REST requests share GitHub's IP
budget. The runner also backs off other requests in the same isolate. Monitor
private 429 responses and failed receipts. The service bounds API responses to
2 MiB, each snapshot to 8 MiB of selected blobs, 128 directory listings and
16,384 entries, and a source to 128 files. Check the limits and request latency
against real traffic before activation. These are hosting limits, not new index
fields.

1. Verify that a released client supports the branch switch and POST. Protect
   `index` against deletion and non-fast-forward updates **before** seeding it.
   Restrict updates to the writer and the reviewed maintenance path for pauses,
   checkpoints and one-way withdrawals. Protect `main` from direct writes by
   the App. Require [the policy gate](#changing-policy) on `main`.
2. Seed `index` with the approved format-1 catalog, including yanks. Append
   the same-tree pause and verify `config.toml`, `packages/`, `tools/` and `releases/`
   against `main`. Deploy the reviewed builds with writes paused. Check the
   domain and service binding before enabling the private `publish` build.
3. Review the public key, registrations and `publish.toml` together on `main`.
   The marker contains `format = 1` and
   `registry = "https://github.com/spore-lang/spore-registry"`. Do not change
   the catalog in this PR. The marker switches reads to `index`; writes still
   require the resume checkpoint after main CI passes.
4. Publish dependencies before tools. For the Alpha migration, publish
   `basic-cli` `0.0.1-alpha.2` (historical locks), then `0.0.1-alpha.3`, then
   `semver`, `sprout` and `utf8check` `0.0.1-alpha.2` from their original
   commits. Check each `--status` and the exact pin before continuing. Verify
   [installation and upgrades](README.md#find-and-use-a-package) with a cold
   cache. Older clients that read only `main` must upgrade to see new releases
   and withdrawals.

For transitions, stop writes and fetch the registry branches before running
`node index.mjs --base origin/main` on the committed proposal. CI checks the
base repository's `refs/remotes/origin/index` for a single-parent, same-tree
`Pause publication` commit on active policy changes and transitions. It requires
identical Git trees for `config.toml`, `packages/`, `tools/` and `releases/` at activation,
backfill and marker removal. A PR check alone cannot keep a branch paused after
it runs. Require a trusted gate to hold that pause through merge and main CI;
only then resume on the reviewed policy.

To roll back, keep writes paused. Copy the **entire** catalog from `index` back
to `main` through review, including versions published and then withdrawn after
activation. Remove the marker only after checking equality again. Never rewind
a catalog. An ordinary release PR still cannot introduce a withdrawn version.
