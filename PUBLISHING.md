# Trusted publication v0.1 (GitHub Actions OIDC)

This protocol is opt-in. Check `main` for [the activation marker](#activation-and-hosting).
A release tag triggers a registered GitHub Actions workflow, which requests a
short-lived GitHub OIDC JWT and submits it to the registry over HTTPS. Only the
protected Git index publishes the release. There is no tag discovery and no
long-lived signing key or API token.

## Register once

Review names, repository ownership, roles and the trusted GitHub Actions workflow
on `main`. For [unified packages](TARGETS.md), register the allowed targets together
under `publishers/packages/`. The single-role v0.1 registration for a library in
`publishers/packages/math.toml` looks like this:

```toml
repository = "example/math"
repository-id = 123
owner-id = 456
type = "package"

[publish]
workflow = "release.yml"
environment = "release" # optional; recommended with deployment protection rules
tag-prefix = "v"        # optional; defaults to "v" (refs/tags/v<version>)
```

These are placeholders. Check the exact GitHub `full_name`, `id`, `owner.id`
and public visibility. A package or platform lives at the repository root;
use `type = "platform"` for the latter. For a tool, use
`publishers/tools/calc.toml`, `type = "application"` and a top-level
`directory = "apps/calc"` (or `""` for the root). Tools in a multi-package
repository can share a workflow file and distinguish releases with distinct
`tag-prefix` values (for example `tag-prefix = "calc-v"` for
`refs/tags/calc-v1.2.3`).

CI validates each registration's workflow filename (`.github/workflows/<workflow>`),
optional `environment` and optional `tag-prefix`, and rejects any legacy
`maintainers/` directory. A registration authorizes only that exact repository,
workflow file, release tag ref and optional GitHub Environment. Review additions,
removals, transfers and withdrawals by PR. [Pause writes](#changing-policy) before
modifying or removing any active registration. Never grant source maintainers
index write access or store secrets in this repository.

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
public commit with a matching `spore.toml`, a working implementation, a usage
example or test, and the planned `.github/workflows/<workflow>` file. Show
control of the repository. Use the time the evidence became complete, not the
time someone opened an issue, created a repository or pushed a tag. Reject
placeholders, bulk reservations, typosquatting and impersonation. Check similar
names and all three catalog directories, including older tools and packages.
Compiler examples qualify only as independently useful, maintained projects,
on the same terms as other applicants.

**Before the first indexed version**, protect the name for 30 days from the
registration merge on `main`. Workflow updates do not restart the clock. There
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
new repository and trusted workflow. Change only future authorization. Never
reassign a published name to an unrelated project or replace historical pins.

Reviewers check eligibility, the 30-day hold and continuity. CI allows the
same literal spelling across versions and cannot tell a handoff from a
reassignment. Document the decision in the PR. If evidence is missing or
contested, keep the existing claim until the dispute is resolved.

## Request a release

Test, update `spore.toml` (and commit `spore.lock` for tools), push the commit
and push the matching release tag (by default `v<version>`, e.g. `v0.0.1-alpha.1`)
to trigger your registered workflow:

```yaml
name: Release
on:
  push:
    tags: ["v*"]

permissions:
  contents: read
  id-token: write

jobs:
  publish:
    runs-on: ubuntu-latest
    environment: release # omit if not set in publishers/*.toml
    steps:
      - name: Publish to Spore Registry
        env:
          VERSION: ${{ github.ref_name }}
        run: |
          version="${VERSION#v}"
          jwt=$(curl -fsSL -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
            "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=https://registry.spore-lang.dev" \
            | jq -r .value)
          curl -fsSL -X POST \
            -H "Authorization: Bearer $jwt" \
            "https://registry.spore-lang.dev/v0.1/publish/packages/<name>/v${version}/${GITHUB_SHA}"
```

Keep the commit reachable under its permanent release tag. Do not move a tag or
retarget a version.

## What is verified

`POST https://registry.spore-lang.dev/v0.1/publish/<subject>/v<version>/<rev>`
carries `Authorization: Bearer <OIDC_JWT>` with an empty body (GET the same URL
without credentials to poll receipt status). The private runner verifies:

1. **OIDC JWT signature and lifetime**: RS256 signature verified via Web Crypto
   against cached GitHub JWKS (`https://token.actions.githubusercontent.com/.well-known/jwks`),
   `iss == "https://token.actions.githubusercontent.com"`,
   `aud == "https://registry.spore-lang.dev"`, valid `exp`/`nbf`/`iat`, and
   short lifetime (<= 15 minutes).
2. **Exact policy match**: `repository`, `repository_id`, `repository_owner_id`,
   `sha === <rev>`, `ref === refs/tags/<tag-prefix><version>`,
   `job_workflow_ref === <repository>/.github/workflows/<workflow>@<ref>`,
   optional `environment`, and valid GitHub `actor`/`actor_id`.
3. **Live tag and source integrity**: GitHub still reports the repository as
   public with unchanged numeric IDs, the release tag still resolves to `<rev>`,
   and the committed source blobs at `<rev>` satisfy manifest, dependency,
   lockfile and checksum rules.

Because GitHub OIDC JWTs expire after a few minutes while Durable Object
retries span up to two hours, `/authorize` exchanges a verified JWT for an
HMAC-SHA256 authorization grant (keyed from `WRITER_KEY` inside the private
runner, bound to `<subject>/v<version>/<rev>`, `workflow`, `environment`, `ref`,
`actor`, `actor_id` and a 2-hour expiry). Every alarm retry re-verifies that
grant against live `main` policy, the protected `index` checkpoint and the
source tag—so pausing publication or modifying `publishers/*.toml` immediately
stops pending retries.

## Receipts and verification

[worker.mjs](worker.mjs) authorizes the POST with a private `RUNNER` binding.
One SQLite-backed [Durable Object](https://developers.cloudflare.com/durable-objects/)
(`ctx.exports.Submission`) per release commit saves the receipt and schedules
its alarm atomically before replying. GET never starts work. The JSON response
contains `rev`, `status` and an optional `message`.

| HTTP | Status | Meaning |
| --- | --- | --- |
| 202 | `accepted` | Saved for verification. Repeating the POST returns the same receipt. |
| 200 | `indexed` | Re-read Git and check the exact active pin before reporting success. |
| 404 | `unpublished` | GET found no receipt. |
| 422 | `rejected` | Invalid submission or failed verification. An unauthorized POST cannot create or replace a receipt. |
| 503 | `unavailable` | Throttled or authorization unavailable. This POST was not accepted. A failed GET says nothing about an earlier POST. |
| 503 | `failed` | Verification retries exhausted. Check Git; a fresh authorized POST can retry. |

The alarm calls the [private Worker](private/worker.mjs) to recheck current policy,
the authorization grant, the release tag and source blobs. Transient failures get
up to three retries within two hours of acceptance. For a GitHub rate limit the
runner returns an internal `429` with `Retry-After`. The receipt stays `accepted`
and saves the next alarm no earlier than the indicated delay or reset, with a
minimum wait of one minute that doubles on each retry. Neither a restart nor a
duplicate POST renews the budget. If the wait would exhaust it, the receipt
becomes `failed`. Poll GET instead of resubmitting while `accepted`.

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

For a v0.2 release the runner constructs one archive per target from
verified source blobs. The combined compressed size of all archives in one
release must stay within `max-archive-bytes` in [limits.toml](limits.toml)
(default `1048576` bytes / 1 MiB). After validating the OIDC claims, tag,
source digest and lock, it conditionally creates each object at its download path (without the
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

For a v0.2 request, use `packages/NAME` for every combination of targets.
Verification alone writes no files. With `--apply` the local runner stages
the same tarballs under `registry.git/v0.2/archives/<archive-sha256>/`
before updating the index. This mirrors the public URL layout outside the
Git tree and requires no cloud credentials.

Each new record gets one commit recording the policy revision, tag object
and signer. A local Git transaction checks both input refs and advances only
`index`. If either ref raced, refresh and reverify.

For a network-free rehearsal, use disposable repositories and keys. Commit
`publish.toml` with `format = 1` and `registry = "local"` alongside the rules
and `config.toml` in the fixture. Branch `index` from this snapshot and make a
bare clone. Point `SPORE_REGISTRY` at the absolute path of a trusted checkout
For a package called `math` at version `1.2.3` tagged at `v1.2.3`:

```sh
rev=$(git -C /path/to/math rev-parse refs/tags/v1.2.3^{commit})
node publish.mjs registry.git packages/math 1.2.3 "$rev" --local-source /path/to/math --apply
```

Local mode uses the supplied repository instead of GitHub identity and OIDC
verification. It cannot write into a public-scope registry.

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
  name has no prior releases on `index`, without altering `publish.toml`,
  `limits.toml`, or any existing registration): review and merge on `main`
  without pausing `index`, then append a same-tree `Advance policy` checkpoint
  pointing at the merged `main` commit.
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
node policy.mjs sync --idempotent --dry-run    # resume if paused, or advance if additive
node policy.mjs pause --idempotent --dry-run   # before merging a policy mutation or revocation PR
node policy.mjs resume --idempotent --dry-run  # after merging while paused
```

Omit `--dry-run` to apply with `GITHUB_TOKEN` or `gh auth token`.

With GitHub Merge Queue enabled on `main` (`max_entries_to_build = 1`) and a
dedicated checkpoint GitHub App (`INDEX_CHECKPOINT_CLIENT_ID` variable +
`INDEX_CHECKPOINT_PRIVATE_KEY` secret, added to `index-writers` independently
of the release writer App):

1. `pull_request` CI runs `node index.mjs --base "$BASE" --allow-unpaused` for
   content review without touching `index`.
2. `merge_group` (`checks_requested`) runs `policy.mjs pause --idempotent` only
   for mutating policy changes (brand-new additive packages skip pause), then
   enforces strict `node index.mjs --base "$BASE"` before merge.
3. If `Verify package index` fails or is cancelled during `merge_group`, the
   `rollback-pause` job in [ci-tests.yml](.github/workflows/ci-tests.yml) runs
   `policy.mjs rollback-pause` under the shared `index-checkpoint` concurrency
   lock to resume `index` back to `origin/main` (and `workflow_dispatch` in
   [cd-registry.yml](.github/workflows/cd-registry.yml) provides a one-click
   `rollback-pause` fallback if a PR is dequeued after passing CI).
4. On `push` to `main`, [cd-registry.yml](.github/workflows/cd-registry.yml)
   re-deploys `spore-registry-runner` (`--mode publish`) then `spore-registry`
   whenever Worker runtime files changed (using `CLOUDFLARE_API_TOKEN` /
   `CLOUDFLARE_ACCOUNT_ID` in the `production` environment, never exposing
   `WRITER_KEY` to CI), verifies the live edge probe, and only then runs
   `policy.mjs sync --idempotent` to resume or advance `index`.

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

Both private publication actions check the `index` checkpoint: `/authorize`
verifies the short-lived GitHub OIDC JWT and mints an HMAC-authenticated grant;
`/publish` verifies that grant against live `main` policy, the release tag and
pinned sources. A pause prevents new acceptance and writes; an already accepted
receipt can exhaust its retries during a pause. Truncated trees, rate limits and
uncertain writes are retryable, not invalid tokens. A verified conflicting or
withdrawn version is rejected. The service never executes published code.

Enforce ingress limits before enabling writes. The private limiter bounds
well-formed requests before acquiring credentials (12 per minute **per action
and location**, approximate). Reserve its namespace in the account first.
This is not a global quota: anonymous source REST requests share GitHub's IP
budget. The runner also backs off other requests in the same isolate. Monitor
private 429 responses and failed receipts. The service bounds API responses to
2 MiB, each snapshot to 8 MiB of selected blobs, 128 directory listings and
16,384 entries, a source to 128 files, and per-release v0.2 archive bytes to
`max-archive-bytes` in [limits.toml](limits.toml). Check the limits and request
latency against real traffic before activation. These are hosting limits, not
new index fields.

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
