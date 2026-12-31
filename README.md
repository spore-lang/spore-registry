# Spore Registry

This repository is the Git index for [Spore](https://github.com/spore-lang/spore).
Until [signed publication](PUBLISHING.md) is enabled, a release is published
when its reviewed record lands on `main`. Git holds the index and upstream
source history. V1 readers fetch source from Git. The [v0.2 delivery protocol](TARGETS.md#download-one-target)
provides a separate `.tar.gz` source archive for each target.

## Find and use a package

Use Spore `0.0.1-alpha.4` for the examples below. Run `spore search` to see
one active version per kind and name, or `spore search cli --json` to inspect
sources and dependencies without downloading the packages.

`spore add` selects libraries and platforms. `spore install` and `spx` select
tools. Each name belongs to [one project](PUBLISHING.md#name-policy) across
all three roles. Check the requested role and source. Search omits unpublished
registrations and withdrawn releases, which can still hold a name.

The registry verifier also supports [one package with multiple targets](TARGETS.md).
The `volvox` example there covers a portable library and a same-name CLI.
Alpha.4 clients read the v1 records below. They cannot publish or consume
the new `releases/` records.

To see **all** versions in a fresh clone, run
`git ls-tree --name-only origin/main:packages/basic-cli` before activation.
Once `origin/main` contains `publish.toml`, use `origin/index:packages/basic-cli`
instead. Only `index` gets new releases and withdrawals after the switch.

When `basic-cli` `0.0.1-alpha.3` is available, declare it in `spore.toml`:

```toml
[dependencies]
basic-cli = "=0.0.1-alpha.3"
```

If `[project]` already selects `platform = "basic-cli"` but the dependency is
missing, `spore add basic-cli@=0.0.1-alpha.3` adds it. A bare `spore add basic-cli`
does not opt into prereleases. An application cannot select a second platform.

`spore fetch` resolves missing locks; commit `spore.lock` with the application.
`spore fetch --locked` restores the reviewed graph without consulting the index.
`spore update` re-resolves explicitly. Checks, tests, builds and runs use local
sources, not the index. For a review before merge, point `SPORE_REGISTRY` at
the absolute path of a trusted index checkout. Only its committed `HEAD` counts.
After activation, check out `origin/index` to review the live catalog locally.

## Run a tool

Tools are applications with their own locks, not project dependencies.
On Unix, check that `semver`, `sprout` and `utf8check` have reached
`0.0.1-alpha.2`. Their `0.0.1-alpha.1` sources use the old branch syntax.
Selection does not check compiler compatibility.

```sh
spore search semver --json
spore install semver
spx semver compare 1.0.0 2.0.0  # less, offline
spore install utf8check@0.0.1-alpha.2
spx --allow-argv-read utf8check@0.0.1-alpha.2 README.md
```

`spore install NAME` fetches, verifies and builds without executing the tool
or editing `PATH`. Repeat it to upgrade the offline default. It prefers the
latest active stable version, then the newest active prerelease. An exact
install or a failed build leaves the default alone.

`spx` and `sporex` invoke `spore x`. Without `--fetch`, only prepared versions
run. Review the source before `spx --fetch NAME`: this fetches **and runs**
the application. Put runner options before the name. Use `./name` for a local project.

### Projects still on Spore `0.0.1-alpha.2`

Keep `basic-cli = "=0.0.1-alpha.1"` and pin the tools to the same version.
This compiler has no `spore install` command. After reviewing the source,
run `spx --fetch semver@0.0.1-alpha.1 compare 1.0.0 2.0.0` to prepare the
tool and print `less`. Omit `--fetch` on subsequent offline runs.
For Sprout, use `sprout@0.0.1-alpha.1`. Upgrade Spore before running
`utf8check` because its first Alpha release fails type checking on this compiler.

## Moving to the Alpha toolchain

For projects locked to `basic-cli` `0.0.1-alpha.1` or `0.0.1-alpha.2`,
[migrate your source](https://github.com/spore-lang/spore/blob/main/examples/platform/README.md#package-sources)
and set `basic-cli = "=0.0.1-alpha.3"` in `spore.toml`. Keep `spore.lock`.
Run `spore update --dry-run --json`, review the plan, then run `spore update`
and `spore check`. The index must contain both the old and new pins. If a
pin is missing, report it rather than deleting the lock. On a new project
already locked to the requested version, an empty plan is expected.

### Older 0.2.0 locks

The index starts at `0.0.1-alpha.1`. A one-time reset removed four yanked
records: `basic-cli` 0.2.0 and `semver`, `sprout` and `utf8check` 0.1.0.
They remain in Git history. Later yanks do not permit deletion.

An existing 0.2.0 lock still works with `spore fetch --locked`, but `spore update`
checks the old pin against the index. To migrate, install the Alpha toolchain
and set `basic-cli = "=0.0.1-alpha.1"` in `spore.toml`. Keep `spore.lock` and
preview the change against the last index containing both versions:

```sh
registry=$(mktemp -d)
git clone https://github.com/spore-lang/spore-registry "$registry"
git -C "$registry" switch --detach b4dd4be9d21a9081de1dbcbfd4f5f706b66028ad
SPORE_REGISTRY="$registry" spore update --dry-run
```

Review the plan, then run `SPORE_REGISTRY="$registry" spore update` in the same
shell. Commit the manifest and lock together. Then follow the Alpha upgrade
above against the live index without the override.

## Git index v1

- Fetch `refs/heads/main` from `https://github.com/spore-lang/spore-registry`.
  Only a reviewed `publish.toml` switches compatible clients to `refs/heads/index`.
  Read one release tree, never a mix of revisions. [config.toml](config.toml) declares
  `format = 1`. Unknown formats are errors.
- `packages/<name>/<version>.toml` is the lookup key. Names match
  `[a-z][a-z0-9_-]*`. Versions are SemVer with unsigned 64-bit core components,
  optional prerelease and no build metadata. See [basic-cli](packages/basic-cli/0.0.1-alpha.1.toml).
- Each record contains `version`, `git` (public GitHub HTTPS repository),
  `rev` (40 lowercase hex digits naming a **commit**), `sha256` (64 lowercase
  hex digits), optional `yanked` (default false), and optional `[dependencies]`
  mapping package names to requirement strings. Names, versions and dependency
  strings must match the source manifest. Published packages cannot use path
  dependencies or private Git pins.
- Requirements follow Cargo comparison rules. `"0.2.0"` admits compatible
  releases below 0.3.0, `"0.1"` means `>=0.1.0, <0.2.0`, and `"=0.2.0"`
  pins a version. Use `*`, a numeric prefix, `^`, `~`, `=`, `<`, `>`, `<=`,
  `>=` or a comma-separated intersection. Prereleases require an explicit
  prerelease comparator with the same major, minor and patch.
- A source manifest may set `requires-spore` in `[package]` using the same
  requirement syntax, for example `requires-spore = ">=0.0.1-alpha.3"`.
  The registry validates the syntax and hashes the original manifest. The CLI
  checks its version when loading the source. The index and lockfile formats
  stay unchanged, so version selection still uses package constraints alone.
- Resolve one version per name. Try names in lexical order and compatible
  versions in descending order; backtrack on conflicts and cycles. New
  resolutions exclude yanked versions. Existing locks still work after a yank.
  Reject a name shared by registry and path or Git sources.

### What the checksum covers

Read the regular Git blobs `spore.toml` and **flat** `src/*.sp` in ascending
byte order of their repository-relative paths. Use UTF-8 bytes exactly as stored,
including line endings. Do not check out, run filters or follow symbolic links.
For each file append two fields, path then contents. A field is its byte length
as an unsigned 64-bit big-endian integer followed by its bytes. Hash the ASCII
prefix `spore-package-v1` followed by one zero byte and all these fields with
SHA-256. Modes, documentation, generated code and unrelated files are excluded.

The digest detects substituted contents, not a malicious reviewer or a replaced
lockfile. Review the upstream ownership, source changes and any platform boundary
before adopting a package. The index does not mirror source: keep commits
reachable, ideally under a permanent release tag.

### Tool records

`tools/<name>/<version>.toml` has the same fields as a package, plus a
required `directory` relative to the pinned Git tree. Use `""` for the root;
otherwise each slash-separated component matches `[A-Za-z0-9_-]+`. Only an
application with one default entry, a direct platform dependency and a
committed registry-only `spore.lock` can be a tool. The lock must refer to
reviewed package pins. A tool cannot satisfy a library requirement.

Hash `spore.lock`, `spore.toml` and flat `src/*.sp` relative to that directory
using the framing above but the prefix `spore-tool-v1` and a zero byte.
The lock is part of the release, not regenerated against the caller's project.
The CLI also checks the locked version constraints, the platform and the
program. A new fetch requires active releases for both tool and dependencies.
Neither a lock nor a record grants file, terminal or subprocess access.

## Publish a release

With [GitHub Actions OIDC trusted publication](PUBLISHING.md), follow the
[name policy](PUBLISHING.md#name-policy) to register a name and its trusted
workflow by PR once (no GPG keys or long-lived tokens). Then push a release tag
(e.g. `v0.1.0`) to trigger your workflow, which exchanges a short-lived GitHub
OIDC JWT with `registry.spore-lang.dev`. The registry never scans for tags.
Only an active record in the Git index confirms publication.

Installing the verifier does not activate publication. Review and publication
share the same TOML 1.1, SemVer, manifest, dependency and checksum rules. Use
UTF-8 without a BOM for TOML. From the index root with Git, Node.js 24.11+ LTS
and pnpm 12:

```sh
pnpm --dir private install --frozen-lockfile --ignore-scripts
node --test worker.test.mjs private/*.test.mjs
```

Before activation, the legacy v1 workflow accepts each version by pull request:

```sh
node index.mjs --add https://github.com/OWNER/REPO FULL_COMMIT_ID
# Review and commit the new file, then check the committed proposal.
node index.mjs --base origin/main
```

For a tool, append `--tool .` or a subdirectory such as `--tool examples/semver`
to `--add`. See the [SemVer tool record](tools/semver/0.0.1-alpha.1.toml).
`--add` creates one record without overwriting a version. Submit that file by PR.
CI checks new records against the pinned sources and compares existing records
with the base commit. `node index.mjs` without arguments rechecks every source
in the committed catalog before activation and in `origin/index` afterwards. Fetch
the registry branches first. See [activation and rollback](PUBLISHING.md#activation-and-hosting).
This verifies metadata, not compilation, proof validity or provider compatibility;
test the actual package with the consuming application before submission.

Never remove or replace an existing release. A withdrawal sets only the
top-level `yanked = true` before any TOML tables. Submit it by PR before
activation; after activation use the reviewed withdrawal process on `index`.
To fix a release, publish a new version.
