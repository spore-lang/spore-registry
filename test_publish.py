import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import tomllib
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

import index
import publish
from index import git


class PublicationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.home = Path(tmp.name)
        cls.gpg = cls.home / "keys"
        cls.gpg.mkdir(mode=0o700)
        isolated = patch.dict(
            os.environ, {"GNUPGHOME": str(cls.gpg), "HOME": str(cls.home)}
        )
        isolated.start()
        cls.addClassCleanup(isolated.stop)
        cls.addClassCleanup(
            subprocess.run, ["gpgconf", "--kill", "gpg-agent"], check=True
        )
        for user in ("Owner", "Other"):
            subprocess.run(
                [
                    "gpg",
                    "--batch",
                    "--passphrase",
                    "",
                    "--quick-generate-key",
                    f"{user} <{user}@example.org>",
                    "ed25519",
                    "sign",
                    "1d",
                ],
                check=True,
                capture_output=True,
            )
        keys = subprocess.check_output(
            ["gpg", "--no-auto-check-trustdb", "--with-colons", "--list-keys"]
        ).decode()
        cls.owner, cls.other = [
            s.split(":")[9] for s in keys.splitlines() if s.startswith("fpr:")
        ]

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=self.home)
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.source = root / "source"
        self.policy = root / "policy"
        self.registry = root / "registry.git"
        for repo in (self.source, self.policy):
            repo.mkdir()
            git(repo, "init", "-q", "--template=", "-b", "main")
            self.identity(repo)
        (self.source / "src").mkdir()
        (self.source / "src/value.sp").write_text("static value = 42;\n")
        self.manifest = self.source / "spore.toml"
        self.rule = f'''repository = "example/math"
repository-id = 123
owner-id = 456
type = "package"
[publish]
keys = ["{self.owner}"]
'''
        (self.policy / "config.toml").write_text("format = 1\n")
        (self.policy / "publish.toml").write_text('format = 1\nregistry = "local"\n')
        (self.policy / "publishers/packages").mkdir(parents=True)
        (self.policy / "publishers/packages/math.toml").write_text(self.rule)
        (self.policy / "maintainers").mkdir()
        (self.policy / f"maintainers/{self.owner}.asc").write_bytes(
            subprocess.check_output(["gpg", "--armor", "--export", self.owner])
        )
        self.base = self.commit(self.policy)
        git(self.policy, "branch", "index")
        subprocess.run(
            ["git", "clone", "--bare", "--local", "-q", self.policy, self.registry],
            env={k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
            check=True,
        )
        self.identity(self.registry)

    @staticmethod
    def identity(repo):
        git(repo, "config", "user.name", "Example")
        git(repo, "config", "user.email", "test@example.org")

    @staticmethod
    def commit(repo):
        git(repo, "add", ".")
        git(repo, "commit", "-qm", "fixture")
        return git(repo, "rev-parse", "HEAD")

    def sign(self, version, key=None, scope="local", digest=None, policy=None):
        self.manifest.write_text(
            f'[package]\nname = "math"\nversion = "{version}"\ntype = "package"\n'
        )
        revision = self.commit(self.source).decode().strip()
        path, record = index.describe(
            self.source, "https://github.com/example/math", revision
        )
        registration = hashlib.sha256((policy or self.rule).encode()).hexdigest()
        message = (
            f"spore-publish-v1\nregistry {scope}\nregistration {registration}\n"
            f"source {digest or record['sha256']}\n"
        )
        git(
            self.source,
            "tag",
            "-u",
            key or self.owner,
            "-m",
            message,
            f"spore/packages/math/v{version}",
        )
        return path, record

    def scan(self, *args):
        return subprocess.run(
            [
                sys.executable,
                publish.__file__,
                self.registry,
                "packages/math",
                *args,
                "--local-source",
                self.source,
            ],
            capture_output=True,
            check=False,
        )

    def tip(self):
        return git(self.registry, "rev-parse", "refs/heads/index")

    def test_preview_append_and_replay(self):
        path, expected = self.sign("1.0.0-alpha.1")
        self.manifest.write_text("not the signed manifest")
        self.assertEqual(self.scan().returncode, 0)
        self.assertEqual(self.tip(), self.base)
        result = self.scan("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(git(self.registry, "rev-parse", "index^"), self.base)
        self.assertEqual(git(self.registry, "rev-parse", "main"), self.base)
        self.assertEqual(
            git(self.registry, "diff", "--name-only", "main", "index").decode().strip(),
            path,
        )
        actual = tomllib.loads(git(self.registry, "show", f"index:{path}").decode())
        self.assertEqual({"dependencies": {}, **actual}, expected)
        head = self.tip()
        self.assertEqual(self.scan("1.0.0-alpha.1", "--apply").returncode, 0)
        self.assertEqual(self.tip(), head)

    def test_untrusted_signer_wrong_scope_policy_digest_and_lightweight_tag(self):
        for n, (change, reason) in enumerate(
            (
                ({"key": self.other}, b"unauthorized signature"),
                ({"scope": publish.PUBLIC}, b"wrong registry, registration"),
                ({"policy": self.rule + "\n"}, b"wrong registry, registration"),
                ({"digest": "0" * 64}, b"signed identity differs"),
            )
        ):
            version = f"1.0.{n}"
            self.sign(version, **change)
            result = self.scan(version, "--apply")
            self.assertEqual(result.returncode, 1)
            self.assertIn(reason, result.stderr)
        git(self.source, "tag", "spore/packages/math/v1.1.0")
        self.assertIn(b"signed annotated tag", self.scan("1.1.0", "--apply").stderr)
        self.assertEqual(self.tip(), self.base)

    def test_changed_tag_header_breaks_the_signature(self):
        self.sign("1.0.0")
        ref = "refs/tags/spore/packages/math/v1.0.0"
        signed = git(self.source, "cat-file", "tag", ref)
        altered = signed.replace(b"tagger Example", b"tagger Another")
        oid = git(
            self.source, "hash-object", "-t", "tag", "-w", "--stdin", data=altered
        )
        git(self.source, "update-ref", ref, oid.decode().strip())
        result = self.scan("1.0.0", "--apply")
        self.assertIn(b"unauthorized signature", result.stderr)
        self.assertEqual(self.tip(), self.base)

    def test_conflicting_signed_request_cannot_replace_the_first_pin(self):
        version = "1.0.0"
        self.sign(version)
        result = self.scan("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        prior = self.tip()
        git(self.source, "tag", "-d", f"spore/packages/math/v{version}")
        (self.source / "README.md").write_text("new revision, same package bytes")
        self.sign(version)
        conflict = self.scan(version, "--apply")
        self.assertNotEqual(conflict.returncode, 0)
        self.assertIn(b"immutable release", conflict.stderr)
        self.assertEqual(self.tip(), prior)

    def test_discovery_continues_after_a_rejected_tag(self):
        self.sign("1.0.1", key=self.other)
        path, _ = self.sign("1.0.2")
        self.assertNotEqual(self.scan("--apply").returncode, 0)
        self.assertEqual(
            git(self.registry, "diff", "--name-only", "main", "index").decode().strip(),
            path,
        )

    def test_stale_authorization_cannot_advance_index(self):
        self.sign("1.0.0")
        with chdir(self.registry):
            publisher = publish.registration(
                self.base.decode().strip(), "local", "packages/math"
            )
            new = (
                git(".", "commit-tree", "main^{tree}", "-p", "main", "-m", "re-review")
                .decode()
                .strip()
            )
            git(".", "update-ref", "refs/heads/main", new)
            self.assertEqual(
                publish.reconcile(publisher, "1.0.0", self.source, True), 1
            )
        self.assertEqual(self.tip(), self.base)

    def test_racing_versions_can_retry_without_losing_any_record(self):
        versions = ["1.0.0", "1.0.1"]
        paths = [self.sign(v)[0] for v in versions]
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda v: self.scan(v, "--apply"), versions))
        self.assertIn(0, [result.returncode for result in results])
        result = self.scan("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            git(self.registry, "diff", "--name-only", "main", "index")
            .decode()
            .splitlines(),
            paths,
        )
        self.assertEqual(
            git(self.registry, "rev-list", "--count", "main..index"), b"2\n"
        )


class RepositoryIdentityTests(unittest.TestCase):
    def test_only_registered_public_repository_and_owner(self):
        rule = {"repository": "example/math", "repository-id": 123, "owner-id": 456}
        data = {
            "id": 123,
            "owner": {"id": 456},
            "full_name": "example/math",
            "visibility": "public",
        }

        def check(**change):
            response = io.BytesIO(json.dumps({**data, **change}).encode())
            with patch("urllib.request.urlopen", return_value=response):
                publish.check_origin(rule)

        check()
        for change in (
            {"id": 321},
            {"owner": {"id": 654}},
            {"full_name": "other/math"},
            {"visibility": "private"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check(**change)
