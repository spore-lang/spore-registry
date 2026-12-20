# Spore Registry

This repository is the Git index for [Spore](https://github.com/spore-lang/spore).
A release is published when its reviewed record lands on `main`. Source stays
in the package's Git repository. There is no upload service, database, install
script or native plugin here.

## Find and use a package

Browse [packages](packages/) or search a checkout, for example with
`git ls-tree --name-only HEAD:packages | grep cli`. To list the versions of
`basic-cli`, inspect `HEAD:packages/basic-cli`. Read a single release with
`git show HEAD:packages/basic-cli/0.2.0.toml`.

With a registry-aware `spore`, declare a dependency in `spore.toml`:

```toml
[dependencies]
basic-cli = "=0.2.0"
```

Or run `spore add basic-cli@=0.2.0` in an application that does not already
have that dependency. Adding a package does not select a platform or grant
permissions. The current Unix provider requires exactly `basic-cli` 0.2.0.

`spore fetch` resolves missing locks; commit `spore.lock` with the application.
`spore fetch --locked` restores the reviewed graph without consulting the index.
`spore update` re-resolves explicitly. Checks, tests, builds and runs use local
sources, not the index. For a review before merge, point `SPORE_REGISTRY` at
the absolute path of a trusted index checkout. Only its committed `HEAD` counts.

## Git index v1

- Fetch `refs/heads/main` from `https://github.com/spore-lang/spore-registry`.
  Read one tree, never a mix of revisions. [config.toml](config.toml) declares
  `format = 1`. Unknown formats are errors.
- `packages/<name>/<version>.toml` is the lookup key. Names match
  `[a-z][a-z0-9_-]*`. Versions are SemVer with unsigned 64-bit core components,
  optional prerelease and no build metadata. See the [first record](packages/basic-cli/0.2.0.toml).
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

## Publish by pull request

Use Python 3.11+ and Git. From the index root:

```sh
python3 index.py --add https://github.com/OWNER/REPO FULL_COMMIT_ID
python3 index.py --base origin/main
python3 -m unittest
```

`--add` creates one record without overwriting a version. Submit that file by PR.
CI checks new records against the pinned sources and compares existing records
with the base commit. `python3 index.py` without arguments rechecks every source.
This verifies metadata, not compilation, proof validity or provider compatibility;
test the actual package with the consuming application before submission.

Never remove or replace an existing release. To withdraw a release from new
resolutions, submit a PR setting only the top-level `yanked = true` before any
TOML tables. To fix a release, publish a new version.
