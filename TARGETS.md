# One package, multiple targets

Each name has one owner, one version history and one signed release per version.
For example, the [Volvox fixture](private/fixtures/volvox) provides two entry points.

```text
inference / library ───► volvox 1.0.0 / library

volvox 1.0.0 / tool ───┬► volvox 1.0.0 / library
                       └► basic-cli 0.0.1-alpha.3 / platform
```

The registry implements verification, publication and audit. The example is a
test vector. It does not register `volvox`. Spore 0.0.1-alpha.4 understands only
[v1](README.md#git-index-v1). A client needs target selection, the lock rules
below and selective Git blob reads to consume these releases.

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
format = 2

[roots.tool.packages.volvox]
version = "1.0.0"
library = "sha256:123b06e16dcc4995c4ff71808c5de3a3caf099c6de7ae7fc114d54ef761e4bee"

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
keys = ["0123456789ABCDEF0123456789ABCDEF01234567"]
```

`targets` authorizes a set of roles. A release may use a subset. Adding a
role outside the set requires review. Sign `spore/packages/volvox/v1.0.0`
and submit the [existing signed request](PUBLISHING.md#what-is-signed).
The tag binds the source commit, registration digest and aggregate digest.

The writer verifies all targets before appending a single immutable
`releases/volvox/1.0.0.toml`. The record contains `format = 2`, `version`,
`git`, `rev`, aggregate `sha256` and one `[targets.KIND]` per declared
target. Each target repeats its source descriptor plus its own `sha256`.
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

## Digests

Use the [v1 byte framing](README.md#what-the-checksum-covers) with the following
domain strings and files. All paths are relative to the repository root.

| Domain | Inputs |
| --- | --- |
| `spore-library-v2` | `target.json` and the library modules |
| `spore-platform-v2` | `target.json` and the platform modules |
| `spore-tool-v2` | `target.json`, `tool.lock.json` and the tool modules |
| `spore-release-v2` | Original `spore.toml` bytes plus one file named for each role containing its 64 lowercase hex digest bytes |

The JSON files are synthetic. Serialize the target table without `sha256`
as `target.json` and the `roots.tool` table as `tool.lock.json`. Recursively sort
object keys in ASCII order. Keep array order. Use compact UTF-8 JSON without
spaces or a trailing newline, with JSON.stringify string escaping. The values
are objects, strings and arrays of strings. For example, the library descriptor
is `{"exposes":["volvox"],"path":"src"}`.

To verify a library, take its descriptor from the trusted record and fetch
only the flat source blobs in its directory at `rev`. A full Git clone can
transfer unrelated files. The [reference reader](private/targets.mjs) uses
directory listings and individual blobs. It needs no tool lock, CLI sources
or platform to verify a library. Source blobs remain in the upstream repository.

Run `node --test private/targets.test.mjs private/index.test.mjs` after
[installing the verifier](README.md#publish-a-release). The tests pin all three
digests for the example, exercise a disconnected library consumer and rehearse
signed publication in disposable Git repositories.
