# Signed publication v1

This protocol is opt-in. There is no production switch in the verifier.
The source repository receives a signed request. The registry independently
reconstructs the release and appends it to the index. A tag, webhook, successful
verification or local commit alone does **not** publish a public release.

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
A listed key authorizes new versions of this subject only. Review additions,
removals, transfers and withdrawals by PR. Removing a key or changing the rule
invalidates unprocessed requests under the old rule, not existing pins. Pause
remote writes during emergency revocation. Never grant source maintainers index
write access or put private material here.

## Request a release

Test, update `spore.toml` and commit. For tools commit the registry-only lock
as well. Use the registered Git signing identity in a trusted source checkout:

```sh
spore publish --dry-run
spore publish
spore publish --status --json
```

Pass the project directory for a tool, e.g. `spore publish apps/calc`.
`pending` or `unpublished` exits 3. Check again at the same commit. A retry
may reuse an identical signed tag. Do not replace a tag or retarget a version.
If validation fails, inspect the diagnostic, correct the inputs and use a new
version. Keep the commit reachable after release.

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

## Reconcile requests

Run the reviewed `publish.py` with Python 3.11+, Git and GnuPG in an isolated
runner. Give it a fresh **bare** registry with local `main` and `index` refs,
a commit identity and no write credentials. Never execute the source repository's
code or use its Git configuration. The public mode reads GitHub over HTTPS.

```sh
python3 publish.py registry.git                         # scan, no writes
python3 publish.py registry.git tools/calc 1.2.3         # verify a specific request
python3 publish.py registry.git tools/calc 1.2.3 --apply # append locally only
```

Discovery skips indexed versions so key rotation does not require re-signing
history. An explicit version checks replay: identical identity is a no-op,
a conflicting pin is an error, a yank stays yanked. A scan reports errors and
continues with other tags. Each accepted version adds one commit recording
the policy revision, tag object and signer. A single local Git transaction
checks both input refs and advances only `index`. If either ref raced, refresh
and retry. A nonzero exit can include successful independent appends; do not
blindly push a batch. Reconcile individual requests for promotion.

For a network-free rehearsal, use disposable repositories and keys. Commit
`publish.toml` with `format = 1` and `registry = "local"` alongside the rules
and `config.toml` in the fixture. Branch `index` from this snapshot and make a
bare clone. Point `SPORE_REGISTRY` at the absolute path of a trusted checkout
of that fixture's `index`. `spore publish` creates a local tag only. Run
`python3 publish.py registry.git packages/math --local-source /path/to/math --apply`,
then fast-forward the checkout to check `spore publish --status`. Local mode
uses the supplied repository instead of GitHub identity and transport checks.
It cannot sign for, or write into, a public-scope registry.

## Activation and hosting

1. Ship a client that understands the switch. Seed `index` with the approved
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
   both public reads from `index` and signed requests. Fail closed on missing
   data. To roll back, stop the writer, reconcile **all** accepted records back
   to `main` through review, verify equality, then remove the marker. Never
   rewind a catalog.

The runner need not be GitHub Actions. A [Cloudflare Worker](https://developers.cloudflare.com/workers/)
can authenticate webhook notifications and schedule catch-up scans. Run the
same command in a [Container](https://developers.cloudflare.com/containers/)
for Git, GnuPG and Python. Use disposable disk, resource limits and a separate
short-lived writer. A notification selects a subject and version, never a URL,
key or command. Git remains authoritative; no database or object store is
required. This does not change v1's public GitHub source requirement.
