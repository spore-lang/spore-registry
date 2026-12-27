"""Append one verified release from the private runner to the public index."""

import argparse
import fcntl
import os
import re
import subprocess
import sys
import tempfile
import tomllib
from contextlib import chdir
from pathlib import Path

import index
import policy
import publish
from index import git, require
from publish import INDEX, MAIN, PUBLIC

REMOTE = PUBLIC + ".git"


def check_proposal(main, base, commit):
    refs = git(".", "rev-parse", MAIN, INDEX, f"{commit}^@").decode().splitlines()
    require(refs == [main, commit, base], "expected one proposal on the index base")
    policy.check_scope(publish.blob(main, "publish.toml"), PUBLIC)
    message = git(".", "cat-file", "commit", commit).partition(b"\n\n")[2].decode()
    receipt = re.fullmatch(
        rf"Publish (\S+)/([^/\s]+)\.toml\n\nPolicy: {main}\n"
        r"Tag: [0-9a-f]{40}\nSigner: ([A-F0-9]{40})\n",
        message,
    )
    if not receipt:
        raise ValueError("invalid publication receipt")
    subject, version, signer = receipt.groups()
    publisher = publish.registration(main, PUBLIC, subject)
    require(signer in publisher.rule["publish"]["keys"], "unregistered signer")
    index.check_version(version)
    path = f"{subject}/{version}.toml"
    require(not git(".", "ls-tree", "-z", base, "--", path), "release already exists")
    record = tomllib.loads(publish.blob(commit, path).decode())
    index.validate_pin(record["git"], record["rev"])
    require(
        record.keys()
        <= {"version", "git", "rev", "sha256", "directory", "dependencies"}
        and record["version"] == version
        and record["git"] == publisher.url
        and record.get("directory") == publisher.rule.get("directory")
        and re.fullmatch(r"[a-f0-9]{64}", record["sha256"]),
        "invalid release identity",
    )
    deps = record.get("dependencies", {})
    require(isinstance(deps, dict), "invalid dependencies")
    for name, requirement in deps.items():
        require(
            policy.NAME.fullmatch(name) and name != subject.split("/")[1],
            "invalid dependency",
        )
        index.check_requirement(requirement)
    # Rebuild from the checked base so no other tree or mode changes can ride along.
    tree = publish.release_tree(base, path, record)
    require(
        git(".", "rev-parse", f"{commit}^{{tree}}") == f"{tree}\n".encode(),
        "unexpected index changes",
    )


def transport(*args, protocol="https", pass_fds=(), **env):
    return subprocess.check_output(
        ["git", "-c", "http.followRedirects=false", *args],
        stdin=subprocess.DEVNULL,
        pass_fds=pass_fds,
        env={
            "PATH": os.environ["PATH"],
            "GIT_ALLOW_PROTOCOL": protocol,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0",
            **env,
        },
    )


def check_remote(main, tip):
    lines = transport("ls-remote", "--refs", REMOTE, MAIN, INDEX).decode().splitlines()
    require(
        sorted(lines) == sorted([f"{main}\t{MAIN}", f"{tip}\t{INDEX}"]),
        "registry tips changed; refresh and verify again",
    )


def promote(main, base, commit, *, prompt_fds=()):
    for oid in (main, base, commit):
        require(re.fullmatch(r"[0-9a-f]{40}", oid), "expected a full object ID")
    require(
        git(".", "rev-parse", "--is-bare-repository") == b"true\n",
        "expected bare registry",
    )
    lock = Path(os.environ["SPORE_INDEX_LOCK"])
    require(lock.is_absolute(), "expected absolute policy lock path")
    askpass = Path(os.environ["SPORE_INDEX_ASKPASS"])
    require(
        askpass.is_absolute() and askpass.is_file() and os.access(askpass, os.X_OK),
        "expected writer credential helper",
    )
    # Import objects, not the runner's Git config, remotes or hooks.
    source = Path.cwd().as_uri()
    with tempfile.TemporaryDirectory() as repo, chdir(repo):
        transport("init", "-q", "--bare", "--template=", "-b", "main")
        transport(
            "fetch",
            "-q",
            "--no-tags",
            "--depth=2",
            "--no-recurse-submodules",
            source,
            f"{MAIN}:{MAIN}",
            f"{INDEX}:{INDEX}",
            protocol="file",
        )
        check_proposal(main, base, commit)
        # Policy merges must hold this same lock. A Git push alone cannot lock main.
        with lock.open("rb") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            check_remote(main, base)
            transport(
                "-c",
                "credential.username=x-access-token",
                "push",
                "--no-follow-tags",
                "--recurse-submodules=no",
                REMOTE,
                f"{commit}:{INDEX}",
                GIT_ASKPASS=str(askpass),
                pass_fds=prompt_fds,
            )
            check_remote(main, commit)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("main")
    parser.add_argument("base")
    parser.add_argument("commit")
    args = parser.parse_args()
    try:
        promote(args.main, args.base, args.commit)
    except publish.FAILURES as error:
        sys.exit(f"index promotion failed: {error}")
