"""Generate and review Spore index entries without checking out package code."""

import argparse
import graphlib
import hashlib
import json
import os
import re
import subprocess
import tempfile
import tomllib
from pathlib import Path

import policy
from policy import NAME, REPOSITORY, require

ALPHA_RESET_BASE = "b4dd4be9d21a9081de1dbcbfd4f5f706b66028ad"
REMOTE_INDEX = "refs/remotes/origin/index"

NUMBER = r"(?:0|[1-9][0-9]*)"
IDENTIFIER = rf"(?:{NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
VERSION = re.compile(
    rf"{NUMBER}\.{NUMBER}\.{NUMBER}(?:-{IDENTIFIER}(?:\.{IDENTIFIER})*)?"
)


def git(directory, *args, data=None, index_file=None):
    return subprocess.check_output(
        ["git", "-c", "credential.helper=", *args],
        cwd=directory,
        input=data,
        env={
            **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
            "GIT_ALLOW_PROTOCOL": "https",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_NO_REPLACE_OBJECTS": "1",
            **({"GIT_INDEX_FILE": str(index_file)} if index_file else {}),
        },
    )


def validate_pin(url, rev):
    require(REPOSITORY.fullmatch(url), "expected a public GitHub HTTPS repository")
    require(re.fullmatch(r"[a-f0-9]{40}", rev), "expected a full lowercase commit ID")


def check_version(version):
    require(VERSION.fullmatch(version), f"invalid version: {version}")
    require(
        all(int(i) < 2**64 for i in version.split("-", 1)[0].split(".")),
        "version component out of range",
    )


def comparison_key(version):
    core, _, pre = version.partition("-")
    # A release sorts after all prereleases; numeric identifiers have no size limit.
    labels = tuple((0, len(s), s) if s.isdigit() else (1, s) for s in pre.split("."))
    return tuple(map(int, core.split("."))), labels if pre else ((2,),)


def matches(op, actual, bound):
    version, pre = actual
    prefix, minimum = bound
    core = version[: len(prefix)]
    if op == "^":
        fixed = next((i + 1 for i, n in enumerate(prefix) if n), len(prefix))
        return (
            core[:fixed] == prefix[:fixed]
            and core >= prefix
            and (len(prefix) < 3 or core > prefix or pre >= minimum)
        )
    if op == "~":
        return core[:2] == prefix[:2] and (core, pre) >= bound
    equal = (core, pre) == bound
    if op == "=":
        return equal
    if equal:
        return op.endswith("=")
    if len(prefix) < 3 and core == prefix:
        return False
    return (core, pre) > bound if op.startswith(">") else (core, pre) < bound


def check_requirement(req, pinned=None):
    require(isinstance(req, str), "registry dependencies must be strings")
    parts = [] if req == "*" else req.split(",")
    require(len(parts) <= 32, "too many version comparators")
    actual = comparison_key(pinned) if pinned else None
    eligible = not pinned or "-" not in pinned
    for part in parts:
        text = part.strip(" ")
        operator = re.match(r"[<>]=?|[=~^]", text)
        op = operator[0] if operator else "^"
        version = text.removeprefix(op).lstrip(" ")
        if re.fullmatch(rf"{NUMBER}(?:\.{NUMBER})?", version):
            check_version(version + ".0" * (2 - version.count(".")))
        else:
            check_version(version)
        if actual:
            bound = comparison_key(version)
            require(matches(op, actual, bound), f"pin {pinned} does not satisfy {req}")
            eligible |= "-" in version and actual[0] == bound[0]
    require(eligible, f"prerelease {pinned} not opted into by {req}")


def describe(directory, url, rev, subdir=None, registry=None, *, expected_type=None):
    require(git(directory, "cat-file", "-t", rev) == b"commit\n", "not a commit")
    tool = subdir is not None
    if tool and subdir != "":
        require(
            re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*", subdir),
            "invalid tool directory",
        )
    root = f"{rev}:{subdir}" if subdir else rev
    inputs = [b"spore.toml", b"spore.lock"] if tool else [b"spore.toml"]
    tree = git(
        directory, "ls-tree", "-rz", root, "--", *(p.decode() for p in inputs), "src/"
    )
    files = {}
    for item in tree.split(b"\0"):
        if not item:
            continue
        header, path = item.split(b"\t", 1)
        if path not in inputs and not re.fullmatch(rb"src/[^/]*\.sp", path):
            continue
        mode, kind, blob = header.split()
        require(
            mode in (b"100644", b"100755") and kind == b"blob",
            f"not a regular file: {path!r}",
        )
        if path not in inputs:
            module = path[4:-3]
            require(
                re.fullmatch(rb"[A-Za-z_][A-Za-z0-9_]*", module)
                and module not in (b"os", b"builtin", b"task"),
                f"invalid module: {module!r}",
            )
        files[path] = git(directory, "cat-file", "blob", blob.decode("ascii"))
        files[path].decode("utf-8")
    require(
        all(p in files for p in inputs) and len(files) > len(inputs),
        "missing manifest, tool lock or modules",
    )
    manifest = tomllib.loads(files[b"spore.toml"].decode())
    package = manifest["package"]
    name, version = package["name"], package["version"]
    require(NAME.fullmatch(name), "invalid package name")
    check_version(version)
    require(package.keys() == {"name", "version", "type"}, "unexpected package fields")
    if expected_type is not None:
        require(package["type"] == expected_type, "unexpected registered package type")
    if tool:
        require(
            package["type"] == "application"
            and manifest.keys() == {"package", "project", "entries", "dependencies"},
            "expected a tool application",
        )
    else:
        require(
            manifest.keys() <= {"package", "dependencies", "project", "platform"},
            "unexpected manifest fields",
        )
        require(
            package["type"] in ("package", "platform"),
            "cannot publish applications as dependencies",
        )
    require(
        (package["type"] == "platform") == ("platform" in manifest),
        "invalid platform declaration",
    )
    deps = manifest.get("dependencies", {})
    require(isinstance(deps, dict), "invalid dependencies")
    for dep, req in deps.items():
        require(NAME.fullmatch(dep) and dep != name, f"invalid dependency: {dep}")
        check_requirement(req)
    if "platform" in manifest:
        fields = {
            "contract-module",
            "adapter-function",
            "host-module",
            "target",
            "exposes",
        }
        platform = manifest["platform"]
        require(
            isinstance(platform, dict)
            and platform.keys() == fields
            and "project" not in manifest,
            "invalid platform fields",
        )
        require(
            all(
                isinstance(platform[k], str) and platform[k]
                for k in fields - {"exposes"}
            ),
            "expected platform names",
        )
        exposed = platform["exposes"]
        host = platform["host-module"]
        contract = platform["contract-module"]
        require(
            isinstance(exposed, list)
            and host != contract
            and host not in exposed
            and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", platform["adapter-function"]),
            "invalid platform exports",
        )
        for module in [host, contract, *exposed]:
            require(
                isinstance(module, str) and f"src/{module}.sp".encode() in files,
                f"missing platform module: {module}",
            )
    if "project" in manifest:
        project = manifest["project"]
        fields = {"platform", "default-entry"} if tool else {"platform"}
        require(
            isinstance(project, dict)
            and project.keys() == fields
            and project["platform"] in deps,
            "expected a direct platform dependency",
        )
    if tool:
        entries = manifest["entries"]
        default = project["default-entry"]
        require(
            isinstance(default, str)
            and default
            and isinstance(entries, dict)
            and entries.keys() == {default},
            "expected one default tool entry",
        )
        entry = entries[default]
        require(
            isinstance(entry, dict)
            and entry.keys() == {"path", "binding"}
            and f"src/{entry['path']}".encode() in files
            and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", entry["binding"]),
            "invalid tool entry",
        )
        lock = tomllib.loads(files[b"spore.lock"].decode())
        require(
            lock.keys() == {"format", "root", "packages"}
            and type(lock["format"]) is int
            and lock["format"] == 1
            and lock["root"] == deps
            and isinstance(lock["packages"], dict),
            "expected a matching registry-only tool lock",
        )
        validate_graph(name, deps, lock["packages"], registry)
    digest = hashlib.sha256(b"spore-tool-v1\0" if tool else b"spore-package-v1\0")
    for path, contents in sorted(files.items()):
        for data in (path, contents):
            digest.update(len(data).to_bytes(8, "big"))
            digest.update(data)
    kind = "tools" if tool else "packages"
    record = {
        "version": version,
        "git": url,
        "rev": rev,
        "sha256": digest.hexdigest(),
        "dependencies": deps,
    }
    if tool:
        record["directory"] = subdir
    return f"{kind}/{name}/{version}.toml", record


def validate_graph(name, deps, packages, registry):
    seen = set()
    pending = list(deps.items())
    while pending:
        dep, requirement = pending.pop()
        require(
            dep in packages and dep != name and NAME.fullmatch(dep),
            f"invalid tool pin: {dep}",
        )
        pin = packages[dep]
        check_version(pin["version"])
        check_requirement(requirement, pin["version"])
        if dep in seen:
            continue
        seen.add(dep)
        path = f"packages/{dep}/{pin['version']}.toml"
        require(path in registry, f"unregistered tool dependency: {path}")
        expected = {"dependencies": {}, **registry[path]}
        expected.pop("yanked", None)
        require(
            {"dependencies": {}, **pin} == expected, f"tool lock differs from {path}"
        )
        pending.extend(pin.get("dependencies", {}).items())
    require(seen == packages.keys(), "unused tool pins")
    graphlib.TopologicalSorter(
        {k: v.get("dependencies", {}) for k, v in packages.items()}
    ).prepare()


def release(url, rev, subdir=None, registry=None):
    validate_pin(url, rev)
    with tempfile.TemporaryDirectory() as repo:
        git(repo, "init", "--bare", "--template=", ".")
        git(
            repo, "fetch", "--no-tags", "--depth=1", "--no-recurse-submodules", url, rev
        )
        return describe(repo, url, rev, subdir, registry)


def check_history(entries, previous):
    for path, old in previous.items():
        require(path in entries, f"release removed: {path}")
        new = entries[path]
        require(
            new == old
            or (not old.get("yanked", False) and new == {**old, "yanked": True}),
            f"immutable release: {path}",
        )


def validate(entries, previous=None, fetch=release):
    if previous is not None:
        check_history(entries, previous)
    for path, entry in entries.items():
        require(type(entry.get("yanked", False)) is bool, f"invalid yank: {path}")
        if previous is not None:
            if path in previous:
                continue
            require(
                not entry.get("yanked", False), f"new release is already yanked: {path}"
            )
        if path.startswith("tools/"):
            # Historical tools remain verifiable after a dependency is yanked.
            available = entries if previous is None else active(entries)
            expected, record = fetch(
                entry["git"], entry["rev"], entry["directory"], available
            )
        else:
            expected, record = fetch(entry["git"], entry["rev"])
        actual = {"dependencies": {}, **entry}
        actual.pop("yanked", None)
        require(
            path == expected and actual == record,
            f"metadata does not match source: {path}",
        )
        check_dependencies(record, entries)


def check_dependencies(record, entries):
    for dep in record["dependencies"]:
        require(
            any(p.startswith(f"packages/{dep}/") for p in entries),
            f"unregistered dependency: {dep}",
        )


def catalog_tree(commit):
    return git(".", "ls-tree", "-z", commit, "--", "config.toml", "packages", "tools")


def protected_index():
    # Full-history checkout supplies the base repository's branch, not a PR tag.
    commit = git(".", "show-ref", "--verify", "--hash", REMOTE_INDEX).decode().strip()
    check_format(tomllib.loads(git(".", "show", f"{commit}:config.toml").decode()))
    return commit


def comparison_base(ref, entries, *, enabled):
    commit = git(".", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    base = commit.decode().strip()
    previous = read_index(base)
    was_enabled = bool(git(".", "ls-tree", "-z", base, "--", "publish.toml"))
    if enabled or was_enabled:
        remote = protected_index()
        live = read_index(remote)
        check_history(live, previous)
        tree = catalog_tree("HEAD")
        changed = entries != previous or tree != catalog_tree(base)
        if not was_enabled:
            require(not changed, "activate separately from catalog changes")
        if enabled != was_enabled or changed:
            require(
                entries == live and tree == catalog_tree(remote),
                "catalog must match the protected index",
            )
            # Releases copied back from the index are historical, including their yanks.
            return live
        return previous
    # Only the exact pre-Alpha withdrawal set may disappear from this commit.
    # Recheck every surviving source instead of trusting the old index.
    if base == ALPHA_RESET_BASE and entries == {
        path: pin for path, pin in previous.items() if not pin.get("yanked")
    }:
        return None
    return previous


def check_format(data):
    require(
        data == {"format": 1} and type(data["format"]) is int, "invalid index format"
    )


def read_index(base=None):
    if base:
        paths = (
            git(".", "ls-tree", "-rz", "--name-only", base, "--", "packages", "tools")
            .decode()
            .split("\0")
        )
        return {
            p: tomllib.loads(git(".", "show", f"{base}:{p}").decode())
            for p in paths
            if p
        }
    config = Path("config.toml")
    require(not config.is_symlink() and config.is_file(), "invalid config.toml")
    check_format(tomllib.loads(config.read_text(encoding="utf-8")))
    entries = {}
    for root in (Path("packages"), Path("tools")):
        require(not root.is_symlink(), f"invalid {root} directory")
        if root.name == "packages" or root.exists():
            entries.update(read_records(root))
    return entries


def read_records(root):
    entries = {}
    for directory in root.iterdir():
        require(
            not directory.is_symlink()
            and directory.is_dir()
            and NAME.fullmatch(directory.name),
            f"invalid package: {directory}",
        )
        for path in directory.iterdir():
            require(
                not path.is_symlink()
                and path.is_file()
                and path.suffix == ".toml"
                and VERSION.fullmatch(path.stem),
                f"invalid release: {path}",
            )
            entries[path.as_posix()] = tomllib.loads(path.read_text(encoding="utf-8"))
    return entries


def active(entries):
    return {path: pin for path, pin in entries.items() if not pin.get("yanked")}


def render(entry):
    lines = [
        f"{key} = {json.dumps(value)}"
        for key, value in entry.items()
        if key != "dependencies"
    ]
    if deps := entry.get("dependencies"):
        lines.extend(["", "[dependencies]"])
        lines.extend(f"{key} = {json.dumps(req)}" for key, req in sorted(deps.items()))
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--base", help="compare against this Git commit and verify only new sources"
    )
    parser.add_argument(
        "--add", nargs=2, metavar=("URL", "COMMIT"), help="create an entry for review"
    )
    parser.add_argument(
        "--tool",
        metavar="DIR",
        help="index an application directory with --add (use . for the root)",
    )
    args = parser.parse_args()
    if args.tool is not None and not args.add:
        parser.error("--tool requires --add")
    if args.add:
        name, entry = release(
            *args.add,
            "" if args.tool == "." else args.tool,
            active(read_index()) if args.tool is not None else None,
        )
        path = Path(name)
        require(
            not any(parent.is_symlink() for parent in path.parents),
            "linked package directory",
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("x", encoding="utf-8") as output:
            output.write(render(entry))
        print(name)
    else:
        enabled = policy.review()
        if args.base is None:
            entries = read_index(protected_index() if enabled else None)
            validate(entries)
        else:
            entries = read_index()
            validate(entries, comparison_base(args.base, entries, enabled=enabled))
        print(f"checked {len(entries)} release(s)")


if __name__ == "__main__":
    main()
