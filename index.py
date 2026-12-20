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

ALPHA_RESET_BASE = "b4dd4be9d21a9081de1dbcbfd4f5f706b66028ad"

NAME = re.compile(r"[a-z][a-z0-9_-]*")
NUMBER = r"(?:0|[1-9][0-9]*)"
IDENTIFIER = rf"(?:{NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
VERSION = re.compile(
    rf"{NUMBER}\.{NUMBER}\.{NUMBER}(?:-{IDENTIFIER}(?:\.{IDENTIFIER})*)?"
)
REPOSITORY = re.compile(
    r"https://github\.com/[A-Za-z0-9_-][A-Za-z0-9_.-]*/[A-Za-z0-9_-][A-Za-z0-9_.-]*"
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(directory, *args):
    return subprocess.check_output(
        ["git", "-c", "credential.helper=", *args],
        cwd=directory,
        env={
            **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
            "GIT_ALLOW_PROTOCOL": "https",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_NO_REPLACE_OBJECTS": "1",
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


def check_requirement(req):
    require(isinstance(req, str), "registry dependencies must be strings")
    if req == "*":
        return
    parts = req.split(",")
    require(len(parts) <= 32, "too many version comparators")
    for part in parts:
        version = re.sub(r"^(?:[<>]=?|[=~^]) *", "", part.strip(" "))
        if re.fullmatch(rf"{NUMBER}(?:\.{NUMBER})?", version):
            version += ".0" * (2 - version.count("."))
        check_version(version)


def describe(directory, url, rev, subdir=None, registry=None):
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
            platform.keys() == fields and "project" not in manifest,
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
            isinstance(exposed, list) and host != contract and host not in exposed,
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
            project.keys() == fields and project["platform"] in deps,
            "expected a direct platform dependency",
        )
    if tool:
        entries = manifest["entries"]
        default = project["default-entry"]
        require(
            isinstance(default, str) and default and entries.keys() == {default},
            "expected one default tool entry",
        )
        entry = entries[default]
        require(
            entry.keys() == {"path", "binding"}
            and f"src/{entry['path']}".encode() in files
            and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", entry["binding"]),
            "invalid tool entry",
        )
        lock = tomllib.loads(files[b"spore.lock"].decode())
        require(
            lock.keys() == {"format", "root", "packages"}
            and type(lock["format"]) is int
            and lock["format"] == 1
            and lock["root"] == deps,
            "expected a matching registry-only tool lock",
        )
        validate_graph(name, deps, lock["packages"], registry)
    for dep, req in deps.items():
        require(NAME.fullmatch(dep) and dep != name, f"invalid dependency: {dep}")
        check_requirement(req)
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
    pending = list(deps)
    while pending:
        dep = pending.pop()
        if dep in seen:
            continue
        require(
            dep in packages and dep != name and NAME.fullmatch(dep),
            f"invalid tool pin: {dep}",
        )
        seen.add(dep)
        pin = packages[dep]
        check_version(pin["version"])
        path = f"packages/{dep}/{pin['version']}.toml"
        require(path in registry, f"unregistered tool dependency: {path}")
        expected = {"dependencies": {}, **registry[path]}
        expected.pop("yanked", None)
        require(
            {"dependencies": {}, **pin} == expected, f"tool lock differs from {path}"
        )
        pending.extend(pin.get("dependencies", {}))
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


def validate(entries, previous=None, fetch=release):
    for path, old in (previous or {}).items():
        require(path in entries, f"release removed: {path}")
        new = entries[path]
        require(
            new == old
            or (not old.get("yanked", False) and new == {**old, "yanked": True}),
            f"immutable release: {path}",
        )
    for path, entry in entries.items():
        require(type(entry.get("yanked", False)) is bool, f"invalid yank: {path}")
        if previous is not None:
            if path in previous:
                continue
            require(
                not entry.get("yanked", False), f"new release is already yanked: {path}"
            )
        if path.startswith("tools/"):
            expected, record = fetch(
                entry["git"], entry["rev"], entry["directory"], entries
            )
        else:
            expected, record = fetch(entry["git"], entry["rev"])
        actual = {"dependencies": {}, **entry}
        actual.pop("yanked", None)
        require(
            path == expected and actual == record,
            f"metadata does not match source: {path}",
        )
        for dep in record["dependencies"]:
            require(
                any(p.startswith(f"packages/{dep}/") for p in entries),
                f"unregistered dependency: {dep}",
            )


def comparison_base(ref, entries):
    if ref is None:
        return None
    commit = git(".", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    base = commit.decode().strip()
    previous = read_index(base)
    # Only the exact pre-Alpha withdrawal set may disappear from this commit.
    # Recheck every surviving source instead of trusting the old index.
    if base == ALPHA_RESET_BASE and entries == {
        path: pin for path, pin in previous.items() if not pin.get("yanked")
    }:
        return None
    return previous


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
    data = tomllib.loads(config.read_text(encoding="utf-8"))
    require(
        data == {"format": 1} and type(data["format"]) is int, "invalid index format"
    )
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
            read_index() if args.tool is not None else None,
        )
        deps = entry.pop("dependencies")
        path = Path(name)
        require(
            not any(parent.is_symlink() for parent in path.parents),
            "linked package directory",
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("x", encoding="utf-8") as output:
            for key, value in entry.items():
                print(f"{key} = {json.dumps(value)}", file=output)
            if deps:
                print("\n[dependencies]", file=output)
                for key, req in sorted(deps.items()):
                    print(f"{key} = {json.dumps(req)}", file=output)
        print(name)
    else:
        entries = read_index()
        validate(entries, comparison_base(args.base, entries))
        print(f"checked {len(entries)} release(s)")


if __name__ == "__main__":
    main()
