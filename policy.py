"""Public registry policy shared by PR review and the isolated verifier."""

import re
import subprocess
import tempfile
import tomllib
from pathlib import Path

PUBLIC = "https://github.com/spore-lang/spore-registry"
NAME = re.compile(r"[a-z][a-z0-9_-]*")
REPOSITORY = re.compile(
    r"https://github\.com/[A-Za-z0-9_-][A-Za-z0-9_.-]*/[A-Za-z0-9_-][A-Za-z0-9_.-]*"
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def check_scope(raw, scope):
    config = tomllib.loads(raw.decode())
    require(
        config == {"format": 1, "registry": scope} and type(config["format"]) is int,
        "wrong publication scope",
    )


def subject_kind(subject):
    kind, _, name = subject.partition("/")
    require(kind in ("packages", "tools") and NAME.fullmatch(name), "invalid subject")
    return kind


def registration(kind, raw):
    rule = tomllib.loads(raw.decode())
    fields = {"repository", "repository-id", "owner-id", "type", "publish"}
    if kind == "tools":
        fields.add("directory")
    require(
        rule.keys() == fields
        and isinstance(rule["publish"], dict)
        and rule["publish"].keys() == {"keys"},
        "invalid registration",
    )
    if kind == "tools":
        require(rule["type"] == "application", "expected tool application")
        require(
            re.fullmatch(r"(?:[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)?", rule["directory"]),
            "invalid tool directory",
        )
    else:
        require(rule["type"] in ("package", "platform"), "invalid package type")
    for key in ("repository-id", "owner-id"):
        require(type(rule[key]) is int and 0 < rule[key] < 2**64, f"invalid {key}")
    url = "https://github.com/" + rule["repository"]
    require(REPOSITORY.fullmatch(url), "invalid repository")
    keys = rule["publish"]["keys"]
    require(
        isinstance(keys, list)
        and keys
        and all(re.fullmatch(r"[A-F0-9]{40}", k) for k in keys),
        "expected OpenPGP primary fingerprints",
    )
    return rule, url


def gpg(home):
    return [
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


def import_key(home, key, public):
    require(
        public.startswith(b"-----BEGIN PGP PUBLIC KEY BLOCK-----"),
        "expected public key",
    )
    result = subprocess.run(
        [*gpg(home), "--status-fd=1", "--import"],
        input=public,
        capture_output=True,
        check=False,
    )
    imported = [
        line.split()[-1]
        for line in result.stdout.splitlines()
        if line.startswith(b"[GNUPG:] IMPORT_OK ")
    ]
    require(
        result.returncode == 0 and imported == [key.encode()],
        f"expected one signing key: {key}",
    )


def read(path):
    # The runner accepts only mode 100644 Git blobs, not links or executables.
    require(
        not path.is_symlink() and path.is_file() and not path.stat().st_mode & 0o100,
        f"invalid {path}",
    )
    return path.read_bytes()


def review():
    marker = Path("publish.toml")
    enabled = marker.exists() or marker.is_symlink()
    if enabled:
        check_scope(read(marker), PUBLIC)
    keys = set()
    root = Path("publishers")
    require(
        not root.is_symlink() and (not root.exists() or root.is_dir()),
        "invalid publishers",
    )
    for path in root.rglob("*"):
        require(not path.is_symlink(), f"linked publisher: {path}")
        if path.is_dir():
            continue
        require(path.suffix == ".toml", f"unexpected publisher: {path}")
        subject = path.relative_to(root).with_suffix("").as_posix()
        rule, _ = registration(subject_kind(subject), read(path))
        keys.update(rule["publish"]["keys"])
    require(not Path("maintainers").is_symlink(), "invalid maintainers")
    for key in sorted(keys):
        path = Path(f"maintainers/{key}.asc")
        require(path.exists(), f"missing public key: {key}")
        with tempfile.TemporaryDirectory() as home:
            import_key(home, key, read(path))
            # GnuPG's uppercase S includes a usable signing subkey on a cert-only primary.
            info = subprocess.check_output([*gpg(home), "--with-colons", "--list-keys"])
            require(
                any(
                    b"S" in row.split(b":")[11]
                    for row in info.splitlines()
                    if row.startswith(b"pub:")
                ),
                f"no signing capability: {key}",
            )
    return enabled
