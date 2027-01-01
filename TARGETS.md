# One package, multiple targets

Each name has one owner, one version history and one signed release per version.
For example, the [Volvox fixture](private/fixtures/volvox) provides two entry points.

```text
inference / library ───► volvox 1.0.0 / library

volvox 1.0.0 / tool ───┬► volvox 1.0.0 / library
                       └► basic-cli 0.0.1-alpha.3 / platform
```

The registry implements verification, archiving, publication, delivery and audit.
The example is a test vector and leaves `volvox` unregistered. Spore
0.0.1-alpha.4 understands only [v1](README.md#git-index-v1). A v0.2 client needs
target selection, the lock rules below and [archive verification](#download-one-target).

## Author a package

[`spore.toml`](private/fixtures/volvox/spore.toml) lives at the source root.

```toml
[package]
name = "volvox"
version = "1.0.0"

[library]
path = "src"
exposes = ["volvox"]

[tool]
entry = "cli/main.sp"
platform = { name = "basic-cli", version = "=0.0.1-alpha.3" }
```

Declare one or more of `library`, `platform` and `tool`, at most once each.
The package header contains only the name and version. Each target can set
`requires-spore` and its own `dependencies` table of library requirements
using [v1 syntax](README.md#git-index-v1). A library using the example writes
`volvox = "^1.0.0"` under `[library.dependencies]`. It inherits only the
selected library's requirements. Resolve one version per name within each root.

- `library.path` selects the library directory. Optional `exposes` lists public
  module names. If present, the names must be unique and exist in that directory.
- `tool.entry` selects a module and its directory. Optional `binding` names the
  entry function (default `main`). `platform` supplies a name and requirement.
  If the package includes its own library, the tool always uses that library
  at exactly this release. It may also explicitly select its own platform.
  Never list the package itself in a dependencies table.
- `platform.path` selects a separate directory with the v1 platform fields
  `contract-module`, `adapter-function`, `host-module`, `target` and `exposes`.
  Use a nonempty printable ASCII target identifier without spaces. The host and
  contract must differ and the host must stay private.

Each source directory is a nonempty repository-relative path with components
matching `[A-Za-z0-9_-]+`. Directories cannot overlap. Include only regular,
flat `*.sp` blobs with valid module names. Apply the same UTF-8 and module rules
as v1. The verifier checks metadata and file membership. The compiler must
enforce imports, binding types, compiler compatibility and platform capabilities.

## Lock a tool

A tool requires a committed [`spore.lock`](private/fixtures/volvox/spore.lock).
The tool root of this example pins both its own library and a v1 platform.

```toml
format = "0.2"

[roots.tool.packages.volvox]
version = "1.0.0"
library = "sha256:6cbdabdc2c51ada08bb4d30dfb4361e3d92f23bc252142a3eb2887808f622d32"

[roots.tool.packages.basic-cli]
version = "0.0.1-alpha.3"
platform = "spore-package-v1:sha256:d9e75a2be04a719e558bad6acfb6c2c3530c35ea363906bc36074cbb8f0048eb"
```

Each `roots.KIND.packages.NAME` pins an exact `version` and a digest for
each reachable role, `library` and/or `platform`. The tool's own digest lives
in the outer record. Compute any same-release library and platform digests
first, then lock the tool. Verify every incoming constraint, including shared
transitive dependencies. Reject cycles, extra or missing pins, mismatched
roles, and withdrawn dependencies on new publication.

The registry identity is implicit. Look up the exact version in the same
snapshot. For v1 packages use the prefixed digest shown above and check the
role in the manifest at the recorded Git commit. This bridge accepts v1
platforms and libraries without a `[project]` platform selection. For an
offline rehearsal the local source Git object database must also contain
the referenced v1 commits.

A tool lock can include separate roots for other declared targets. Check
them independently. Only `roots.tool` travels with the tool. Library and
platform targets publish ranges. Without a tool, the verifier reads no lock.
Library consumers choose their own compatible versions. Tool installers
must leave the caller's project lock alone.

## Register and publish

Use the [name policy](PUBLISHING.md#name-policy) and one reviewed file,
`publishers/packages/volvox.toml`. The following values are placeholders.

```toml
repository = "example/volvox"
repository-id = 123
owner-id = 456
targets = ["library", "tool"]

[publish]
workflow = "release.yml"
```

`targets` authorizes a set of roles. A release may use a subset. Adding a
role outside the set requires review. Push the release tag `v1.0.0` from
the registered repository to trigger `release.yml`, which requests a GitHub
OIDC JWT and submits `POST /v0.1/publish/packages/volvox/v1.0.0/<rev>`
(see [request a release](PUBLISHING.md#request-a-release)). The OIDC claims
and release tag bind the source commit, registration and aggregate digest.

The writer verifies all targets before appending a single immutable
`releases/volvox/1.0.0.toml`. The record contains `format = "0.2"`, `version`,
`git`, `rev`, aggregate `sha256` and one `[targets.KIND]` per declared
target. Each target repeats its source descriptor and adds `sha256` for the
logical contents, `archive-sha256` for the compressed bytes and `archive-size`
for their exact length in bytes. Combined compressed archives for a release must
not exceed `max-archive-bytes` in [limits.toml](limits.toml) (1 MiB by default).
The path supplies the package name. Withdrawing the version sets the
top-level `yanked = true` for all targets. A change to any target requires
a new package version. Choose the version bump that covers the largest
compatibility change across all public targets.

Keep `config.toml` at format 1. Existing readers continue to use `packages/`
and `tools/`. Readers supporting both formats must check all three directories
in one snapshot and reject duplicate name/version pairs. Filter by the requested
role before selecting a version. Preserve v1 pins and their original digests.
For a migration, [pause writes](PUBLISHING.md#changing-policy) and replace the
old registration in the same review. A legacy tool moves from `publishers/tools/`
to `publishers/packages/`. Resume only after the verifier and clients support
the new format. Keep all released source commits reachable.

## Download one target

Take the name, version, role and archive digest from a trusted index snapshot.
For the public registry, use `GET` or `HEAD` at this path with no query.

```text
https://registry.spore-lang.dev/v0.2/archives/<archive-sha256>/<name>-<version>-<role>.tar.gz
```

A successful response serves `application/gzip` with no HTTP content encoding.
A missing object returns 404. Retry throttled or unavailable downloads (429 or
503) with backoff. Each archive contains one top-level directory named after
the file without `.tar.gz`. The fixture produces these two archives.

```text
volvox-1.0.0-library.tar.gz          volvox-1.0.0-tool.tar.gz
└── volvox-1.0.0-library/            └── volvox-1.0.0-tool/
    ├── spore.toml                       ├── spore.toml
    └── src/volvox.sp                    ├── spore.lock
                                         └── cli/main.sp
```

The projected `spore.toml` has only `[package]` and the selected target,
including its dependencies. A platform uses the same layout as a library.
The tool's projected `spore.lock` has `format = "0.2"` and only `[roots.tool]`.
Follow the release record and this lock to resolve siblings. The tool archive
contains neither a copy of the library nor a bundled platform.

1. Bound the download by `archive-size` and verify its length and SHA-256
   before decoding. Use the index values even when the server supplies an ETag.
2. Read only regular files beneath the expected directory. Reject absolute
   paths, traversal, links, duplicate names, extra files and invalid module
   paths. Bound expanded bytes and file count before writing to the cache.
3. Compare the projected identity and descriptor to the selected record.
   Recompute the [logical digest](#digests) from the descriptor, module bytes
   and, for a tool, its lock root. Check every tool pin before use.

A library consumer needs only the library archive and its own dependencies.
A CLI-only fix at a new version changes the versioned archive bytes. The
verified library contents can still be reused by logical digest.

## Digests

Use the [v1 byte framing](README.md#what-the-checksum-covers) with the following
domain strings and files. All paths are relative to the repository root.

| Domain | Inputs |
| --- | --- |
| `spore-library-v0.2` | `target.json` and the library modules |
| `spore-platform-v0.2` | `target.json` and the platform modules |
| `spore-tool-v0.2` | `target.json`, `tool.lock.json` and the tool modules |
| `spore-release-v0.2` | Original `spore.toml` bytes plus one file named for each role containing its 64 lowercase hex digest bytes |

The JSON files are synthetic. Omit the three index-only fields `sha256`,
`archive-sha256` and `archive-size`. Serialize the remaining target descriptor
as `target.json` and the `roots.tool` table as `tool.lock.json`. Recursively sort
object keys in ASCII order. Keep array order. Use compact UTF-8 JSON without
spaces or a trailing newline, with JSON.stringify string escaping. The values
are objects, strings and arrays of strings. For example, the library descriptor
is `{"exposes":["volvox"],"path":"src"}`.

The publisher verifies and pushes the source commit via GitHub Actions OIDC.
The registry [builds archives](private/archive.mjs)
from those same verified projections and binds their exact bytes in the
protected index. Auditing a release rebuilds every archive at the pinned Git
commit and compares both kinds of digest and the compressed sizes.

Archive members are sorted by ASCII path and have mode 0644, zero UID/GID
and epoch timestamps. The pinned TOML and tar encoders serialize the
projection and the pinned gzip encoder uses level 9 with zero timestamp.
Changing an encoder must preserve published bytes. Publishers and consumers
do not need a matching compressor to compute or verify logical contents.

Run `node --test private/targets.test.mjs private/index.test.mjs` after
[installing the verifier](README.md#publish-a-release). The tests pin source and archive
digests for the example, exercise a disconnected library consumer and rehearse
trusted publication in disposable Git repositories.
