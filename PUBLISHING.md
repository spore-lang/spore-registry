# Signed publication v1

This protocol is opt-in and not active on the public registry. A signed Git tag
identifies the release. A separately signed POST asks the registry to verify
it. Only the protected Git index publishes it. There is no tag discovery.

## Register once

Review names, repository ownership, roles and public keys on `main`. For
example, `publishers/packages/math.toml` could contain:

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
CI checks the registration and imports each referenced file in isolation, even
before activation. It must contain just the named primary key, with signing
capability on the primary or a subkey. A listed key authorizes new versions
of this subject only. Review additions, removals, transfers and withdrawals
by PR. Removing a key or changing the rule
invalidates unprocessed requests under the old rule, not existing pins. Pause
remote writes during emergency revocation. Never grant source maintainers index
write access or put private material here.

## Request a release

Test, update `spore.toml` and commit. For tools commit the registry-only lock
as well. Use Git, `gpg`, `curl` and the registered OpenPGP signing identity in
a trusted source checkout. Point `origin` at the registered repository:

```sh
spore publish --dry-run
spore publish
spore publish --status --json
```

Pass the project directory for a tool, e.g. `spore publish apps/calc`.
After acceptance the CLI waits up to 30 seconds for verification. Check
`--status` in the same checkout at the same commit. It looks for the exact
active pin first, then uses the local annotated tag to query the receipt.

- `published` (exit 0) confirms the pin. A `preview` also exits 0 but submits nothing.
- `accepted` (exit 3) is a durable receipt, not a release. `unpublished` (exit 3)
  means no matching pin and no receipt found or no local tag to query.
- A failed connection, explicit refusal or uncertain result exits 1. After a
  timeout or interrupted reply (`unknown`), check status before retrying.
  Repeating `spore publish` reuses the same tag and signs a new POST. On
  `rejected`, inspect the reason. If the inputs change, use a new version.

Keep the commit reachable. Do not move a tag or retarget a version.

## What is signed

The tag is `spore/packages/math/v1.2.3` or `spore/tools/calc/v1.2.3`, without
`refs/tags/` in the signed header. It is an annotated Git tag pointing directly
at a commit. Sign the Git tag header (including its exact name and target),
blank line and these UTF-8 lines, each terminated by LF, using OpenPGP:

```text
spore-publish-v1
registry https://github.com/spore-lang/spore-registry
registration <SHA-256 of the exact registration TOML blob>
source <v1 package or tool SHA-256>
```

Both digests are lowercase hex. See the [v1 framing](README.md#what-the-checksum-covers).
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
Use the tool tag instead for tools. GET the same URL without a signature.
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
| 503 | `unavailable` | Authorization service unavailable. This POST was not accepted. |
| 503 | `failed` | Verification retries exhausted. Check Git; a fresh authorized POST can retry. |

The alarm calls [runner.py](runner.py) to recheck current policy, both
signatures and the exact source tag. Transient failures get up to three retries.
If the writer succeeded but the reply was lost, replay finds the same immutable
record instead of appending again. A conflicting pin or a yank is never replaced.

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

Before deploying, verify the account and zone, provision the private service
and writer, and enforce ingress rate limits. `RUNNER` binds to the Worker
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

Run [publish.py](publish.py) with Python 3.11+, Git and GnuPG. Give it a fresh
**bare** registry with local `main` and `index` refs, a commit identity and no
write credentials. This command verifies the tag, not the HTTP submission.
It never pushes. Public mode reads GitHub over HTTPS.

```sh
python3 publish.py registry.git tools/calc 1.2.3 "$oid"          # verify only
python3 publish.py registry.git tools/calc 1.2.3 "$oid" --apply  # append locally
```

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
python3 publish.py registry.git packages/math 1.2.3 "$oid" --local-source /path/to/math --apply
```

Fast-forward the checkout and check `spore publish --status`. Local mode
uses the supplied repository instead of GitHub identity and transport checks.
It cannot sign for, or write into, a public-scope registry.

## Activation and hosting

The private Worker must forward `/authorize/…` and `/publish/…` POSTs with the
original signature bytes and `Content-Length` to a single-threaded WSGI process
(`runner:application`). Preserve the status and response body. Use disposable
storage and a Git commit identity. Limit CPU, memory and execution time.
Never run source code or expose writer credentials to verification. Only the
trusted `SPORE_INDEX_WRITER` executable may promote a proposal. It runs from the
bare repository with three arguments: policy SHA, index base SHA and proposed
commit SHA. Exit 0 only after confirming the remote write.

1. Ship a client supporting both the switch and POST. Seed `index` with the approved
   format-1 catalog, including yanks and no pending proposals. Verify the pins
   against `main`. Keep that legacy catalog available for older clients; they
   cannot discover new releases or withdrawals on `index` and should upgrade.
2. Protect `index` against deletion and non-fast-forward updates. Allow only a
   dedicated writer to append. Keep review on `main`. Coordinate policy changes
   with that writer: the local transaction cannot lock a remote `main`. Check
   both remote tips again before a normal fast-forward push of `index` alone;
   discard stale proposals and reverify. Apply reviewed one-way yanks through
   the same protected writer. This repository does not provision that writer.
3. Only after the runner and writer are ready, review a `main:publish.toml`
   containing `format = 1` and
   `registry = "https://github.com/spore-lang/spore-registry"`. This activates
   both public reads from `index` and signed requests. Do not change the catalog
   in the activation PR.

For transitions, stop writes and fetch the registry branches before running
`python3 index.py --base origin/main` on the committed proposal. CI uses the
base repository's `refs/remotes/origin/index`. It requires identical Git trees
for `config.toml`, `packages/` and `tools/` at activation, backfill and marker
removal. It cannot verify branch protection or stop a concurrent writer.

To roll back, keep writes paused. Copy the **entire** catalog from `index` back
to `main` through review, including versions published and then withdrawn after
activation. Remove the marker only after checking equality again. Never rewind
a catalog. An ordinary release PR still cannot introduce a withdrawn version.
