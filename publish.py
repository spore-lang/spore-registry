"""Reconcile signed source tags into an isolated bare registry. Never push."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import tomllib
import urllib.request
from contextlib import chdir
from dataclasses import dataclass
from pathlib import Path

import index
from index import git, require

MAIN = "refs/heads/main"
INDEX = "refs/heads/index"
PUBLIC = "https://github.com/spore-lang/spore-registry"
FAILURES = (ValueError, OSError, KeyError, TypeError, subprocess.CalledProcessError)


@dataclass(frozen=True)
class Publisher:
    main: str
    scope: str
    subject: str
    rule: dict
    digest: str
    url: str


def blob(commit, path):
    entry = git(".", "ls-tree", "-z", commit, "--", path)
    require(entry.startswith(b"100644 blob "), f"missing or invalid {path}")
    return git(".", "cat-file", "blob", f"{commit}:{path}")


def registration(main, scope, subject):
    kind, _, name = subject.partition("/")
    require(
        kind in ("packages", "tools") and index.NAME.fullmatch(name), "invalid subject"
    )
    raw = blob(main, f"publishers/{subject}.toml")
    rule = tomllib.loads(raw.decode())
    fields = {"repository", "repository-id", "owner-id", "type", "publish"}
    if kind == "tools":
        fields.add("directory")
        require(rule["type"] == "application", "expected tool application")
        require(
            re.fullmatch(r"(?:[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)?", rule["directory"]),
            "invalid tool directory",
        )
    else:
        require(rule["type"] in ("package", "platform"), "invalid package type")
    require(
        rule.keys() == fields
        and isinstance(rule["publish"], dict)
        and rule["publish"].keys() == {"keys"},
        "invalid registration",
    )
    for key in ("repository-id", "owner-id"):
        require(type(rule[key]) is int and rule[key] > 0, f"invalid {key}")
    url = "https://github.com/" + rule["repository"]
    require(index.REPOSITORY.fullmatch(url), "invalid repository")
    keys = rule["publish"]["keys"]
    require(
        isinstance(keys, list)
        and keys
        and all(re.fullmatch(r"[A-F0-9]{40}", k) for k in keys),
        "expected OpenPGP primary fingerprints",
    )
    return Publisher(main, scope, subject, rule, hashlib.sha256(raw).hexdigest(), url)


def check_origin(rule):
    with urllib.request.urlopen(
        "https://api.github.com/repos/" + rule["repository"], timeout=15
    ) as response:
        repo = json.load(response)
    require(
        type(repo["id"]) is int
        and repo["id"] == rule["repository-id"]
        and type(repo["owner"]["id"]) is int
        and repo["owner"]["id"] == rule["owner-id"]
        and repo["full_name"] == rule["repository"]
        and repo["visibility"] == "public",
        "registered GitHub repository or owner changed",
    )


def verify(main, keys, tag, signed, signature):
    # Use only the registration's reviewed public keys, not the runner's keyring.
    with tempfile.TemporaryDirectory() as home:
        gpg = [
            "gpg",
            "--no-options",
            "--homedir",
            home,
            "--batch",
            "--no-auto-key-retrieve",
            "--no-auto-key-import",
            "--no-auto-check-trustdb",
            "--no-autostart",
        ]
        for key in keys:
            public = blob(main, f"maintainers/{key}.asc")
            require(
                public.startswith(b"-----BEGIN PGP PUBLIC KEY BLOCK-----"),
                "expected public key",
            )
            subprocess.run(
                [*gpg, "--import"], input=public, check=True, capture_output=True
            )
        path = Path(home) / "signature.asc"
        path.write_bytes(signature)
        result = subprocess.run(
            [*gpg, "--status-fd=1", "--verify", path, "-"],
            input=signed,
            check=False,
            capture_output=True,
        )
        statuses = [line.split() for line in result.stdout.decode().splitlines()]
        valid = [
            parts[-1] for parts in statuses if parts[:2] == ["[GNUPG:]", "VALIDSIG"]
        ]
        require(
            result.returncode == 0
            and len(valid) == 1
            and valid[0] in keys
            and any(parts[:2] == ["[GNUPG:]", "GOODSIG"] for parts in statuses),
            f"unauthorized signature for {tag}",
        )
        return valid[0]


def request(repo, oid, tag, publisher):
    require(
        git(repo, "cat-file", "-t", oid) == b"tag\n", "expected a signed annotated tag"
    )
    raw = git(repo, "cat-file", "tag", oid)
    marker = b"-----BEGIN PGP SIGNATURE-----\n"
    signed, sep, armor = raw.partition(marker)
    require(sep and marker not in armor, "expected one OpenPGP signature")
    header, _, body = signed.partition(b"\n\n")
    match = re.fullmatch(
        rb"object ([0-9a-f]{40})\ntype commit\ntag ([^\n]+)\ntagger [^\n]+", header
    )
    if match is None or match[2] != tag.encode():
        raise ValueError("tag name or target does not match")
    prefix = f"spore-publish-v1\nregistry {publisher.scope}\nregistration {publisher.digest}\nsource ".encode()
    require(
        body.startswith(prefix)
        and re.fullmatch(b"[0-9a-f]{64}\n", body[len(prefix) :]),
        "wrong registry, registration or request format",
    )
    signer = verify(
        publisher.main, publisher.rule["publish"]["keys"], tag, signed, sep + armor
    )
    return match[1].decode(), body[len(prefix) : -1].decode(), signer


def append(main, base, path, record, receipt):
    with tempfile.TemporaryDirectory() as tmp:

        def stage(*args):
            return git(".", *args, index_file=Path(tmp) / "index")

        stage("read-tree", base)
        oid = (
            git(".", "hash-object", "-w", "--stdin", data=index.render(record).encode())
            .strip()
            .decode()
        )
        stage("update-index", "--add", "--cacheinfo", f"100644,{oid},{path}")
        tree = stage("write-tree").decode().strip()
        message = f"Publish {path}\n\nPolicy: {main}\n{receipt}"
        commit = (
            git(".", "commit-tree", tree, "-p", base, "-m", message).decode().strip()
        )
        # Two independent writers must re-evaluate both policy and pins after a race.
        git(
            ".",
            "update-ref",
            "--stdin",
            data=(f"verify {MAIN} {main}\nupdate {INDEX} {commit} {base}\n").encode(),
        )
        return commit


def accept(repo, oid, publisher, version, apply):
    tag = f"spore/{publisher.subject}/v{version}"
    rule, url = publisher.rule, publisher.url
    rev, digest, signer = request(repo, oid, tag, publisher)
    base = git(".", "rev-parse", "--verify", INDEX).decode().strip()
    index.check_format(tomllib.loads(blob(base, "config.toml").decode()))
    entries = index.read_index(base)
    path = f"{publisher.subject}/{version}.toml"
    if path in entries:
        old = entries[path]
        require(
            old["git"] == url
            and old["rev"] == rev
            and old["sha256"] == digest
            and old.get("directory") == rule.get("directory"),
            f"immutable release: {path}",
        )
        return "yanked" if old.get("yanked") else "published"
    actual, record = index.describe(
        repo,
        url,
        rev,
        rule.get("directory"),
        index.active(entries),
        expected_type=rule["type"],
    )
    require(
        actual == path and digest == record["sha256"],
        "signed identity differs from source",
    )
    index.check_dependencies(record, entries)
    if not apply:
        return "verified"
    if publisher.scope == PUBLIC:
        check_origin(rule)
    return append(publisher.main, base, path, record, f"Tag: {oid}\nSigner: {signer}")


def reconcile(publisher, version, local, apply):
    subject, url = publisher.subject, publisher.url
    if version:
        index.check_version(version)
    prefix = f"refs/tags/spore/{subject}/v"
    pattern = prefix + (version or "*")
    if local:
        refs = git(
            local, "for-each-ref", "--format=%(objectname)%09%(refname)", pattern
        )
    else:
        check_origin(publisher.rule)
        refs = git(".", "ls-remote", "--refs", url, pattern)
    require(refs or not version, "release tag not found")
    # Discovery should not require old releases to be re-signed after key rotation.
    known = index.read_index(INDEX) if refs and not version else {}
    failures = 0
    for line in refs.splitlines():
        try:
            oid, ref = line.decode().split("\t")
            release = ref.removeprefix(prefix)
            index.check_version(release)
            require(
                ref.startswith(prefix) and (not version or release == version),
                "wrong release ref",
            )
            if f"{subject}/{release}.toml" in known:
                continue
            index.validate_pin(url, oid)
            if local:
                result = accept(local, oid, publisher, release, apply)
            else:
                with tempfile.TemporaryDirectory() as tmp:
                    git(tmp, "init", "-q", "--bare", "--template=", ".")
                    git(
                        tmp,
                        "fetch",
                        "--depth=1",
                        "--no-tags",
                        "--no-recurse-submodules",
                        url,
                        ref,
                    )
                    require(
                        git(tmp, "rev-parse", "FETCH_HEAD").decode().strip() == oid,
                        "tag moved",
                    )
                    result = accept(tmp, oid, publisher, release, apply)
            print(f"{subject}@{release}: {result}")
        except FAILURES as error:
            print(f"{line!r}: {error}", file=sys.stderr)
            failures += 1
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "registry", type=Path, help="bare registry with main and index refs"
    )
    parser.add_argument(
        "subject", nargs="?", help="packages/NAME or tools/NAME (default: all)"
    )
    parser.add_argument(
        "version", nargs="?", help="default: reconcile all release tags"
    )
    parser.add_argument(
        "--local-source", type=Path, help="trusted local fixture (local registry only)"
    )
    parser.add_argument(
        "--apply", action="store_true", help="append to the local index ref"
    )
    args = parser.parse_args()
    local = args.local_source.resolve(strict=True) if args.local_source else None
    with chdir(args.registry):
        require(
            git(".", "rev-parse", "--is-bare-repository") == b"true\n",
            "expected a bare registry",
        )
        policy = git(".", "rev-parse", "--verify", MAIN).decode().strip()
        scope = "local" if local else PUBLIC
        config = tomllib.loads(blob(policy, "publish.toml").decode())
        require(
            config == {"format": 1, "registry": scope}
            and type(config["format"]) is int,
            "wrong publication scope",
        )
        if args.subject:
            subjects = [args.subject]
        else:
            require(not local, "a local source requires exactly one subject")
            paths = git(
                ".", "ls-tree", "-rz", "--name-only", policy, "--", "publishers/"
            )
            subjects = [
                p.removeprefix("publishers/").removesuffix(".toml")
                for p in paths.decode().split("\0")
                if p.endswith(".toml")
            ]
        failures = 0
        for name in subjects:
            try:
                publisher = registration(policy, scope, name)
                failures += reconcile(publisher, args.version, local, args.apply)
            except FAILURES as error:
                print(f"{name!r}: {error}", file=sys.stderr)
                failures += 1
        require(not failures, f"{failures} failed publication(s)")


if __name__ == "__main__":
    try:
        main()
    except FAILURES as error:
        sys.exit(f"publication failed: {error}")
