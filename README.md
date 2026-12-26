# Spore Registry

This repository is the Git index for [Spore](https://github.com/spore-lang/spore).
Until [signed publication](PUBLISHING.md) is enabled, a release is published
when its reviewed record lands on `main`. Source stays in the package's Git
repository. Resolving packages needs only Git, not the submission service.

## Find and use a package

Before activation, browse [packages](packages/) and [tools](tools/) on `main`.
Once `main` contains `publish.toml`, new releases and withdrawals appear on
`index` instead. In a fresh clone after activation:

```sh
git ls-tree --name-only origin/index:packages | grep cli
git ls-tree --name-only origin/index:packages/basic-cli
git show origin/index:packages/basic-cli/0.0.1-alpha.3.toml
```

With Spore `0.0.1-alpha.3`, declare the platform dependency in `spore.toml`:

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
sources, not the index.

To review a proposed catalog, set `SPORE_REGISTRY` to the absolute path of a
trusted checkout. Local resolution reads only its committed `HEAD`. After
activation, check out `origin/index` to test the live catalog locally.

## Run a tool

Tools are applications, not project dependencies. On Unix, use
Spore `0.0.1-alpha.3` for `semver`, `sprout` and `utf8check` at `0.0.1-alpha.2`:

```sh
spx --fetch semver compare 1.0.0 2.0.0
spx semver validate 1.0.0-rc.1
spx --fetch --allow-argv-read utf8check@0.0.1-alpha.2 README.md
```

Tool selection does not check the compiler version. If you still use Spore
`0.0.1-alpha.2`, keep `basic-cli = "=0.0.1-alpha.1"` and request
`semver@0.0.1-alpha.1` or `sprout@0.0.1-alpha.1` explicitly. Upgrade Spore for
`utf8check`: the old tool fails type checking with that compiler.

`spx` and `sporex` invoke `spore x`. Review the name and source before
`--fetch`: this both obtains and runs the application. A bare name with
`--fetch` prefers the newest active stable release. If there is none, the Alpha
toolchain selects the newest active prerelease. A successful build sets the
offline default. An exact fetch does not change it. Without `--fetch`, only
prepared versions run, even if the index changes. `@latest` requires `--fetch`.
Put all runner options **before** the name. For a local project use `./name`.

## Moving to the Alpha toolchain

To upgrade from `basic-cli` `0.0.1-alpha.1` or `0.0.1-alpha.2`, install Spore
`0.0.1-alpha.3`, [migrate your source](https://github.com/spore-lang/spore/blob/main/examples/platform/README.md#package-sources)
and set `basic-cli = "=0.0.1-alpha.3"` in `spore.toml`. Keep `spore.lock`.
Run `spore update --dry-run`, review the plan, then run `spore update` and
`spore check`. The index retains both old records because the resolver verifies
the previous pin before upgrading.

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
above with the live index, without the override.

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

With [signed publication](PUBLISHING.md), register a name and its authorized
keys by PR once, then use `spore publish` in the source repository. It pushes
a signed tag and explicitly submits it for verification. The registry never
scans for tags. Check `spore publish --status` if the response is lost.
Only an active record in the Git index confirms publication.

This protocol is not enabled by installing the verifier. Test locally with
`python3 -m unittest` (Python 3.11+, Git, GnuPG with `gpg` and `gpgconf`)
and `node --test worker.test.mjs` (Node.js 22+).

Until activation, submit each version by pull request. From the index root:

```sh
python3 index.py --add https://github.com/OWNER/REPO FULL_COMMIT_ID
python3 index.py --base origin/main
python3 -m unittest
```

For a tool, append `--tool .` or a subdirectory such as `--tool examples/semver`
to `--add`. See the [SemVer tool record](tools/semver/0.0.1-alpha.1.toml).
`--add` creates one record without overwriting a version. Submit that file by PR.
CI checks new records against the pinned sources and compares existing records
with the base commit. `python3 index.py` without arguments rechecks every source
in the working catalog before activation and in `origin/index` afterwards. Fetch
the registry branches first. See [activation and rollback](PUBLISHING.md#activation-and-hosting).
This verifies metadata, not compilation, proof validity or provider compatibility;
test the actual package with the consuming application before submission.

Never remove or replace an existing release. To withdraw a release from new
resolutions, submit a PR setting only the top-level `yanked = true` before any
TOML tables. To fix a release, publish a new version.
