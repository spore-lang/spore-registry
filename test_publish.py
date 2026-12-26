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
import runner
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
        cls.owner = cls.generate_key("Owner", "sign")
        cls.other = cls.generate_key("Other", "sign")

    @staticmethod
    def generate_key(user, usage):
        result = subprocess.check_output(
            [
                "gpg",
                "--batch",
                "--passphrase",
                "",
                "--status-fd=1",
                "--quick-generate-key",
                f"{user} <{user}@example.org>",
                "ed25519",
                usage,
                "1d",
            ],
            stderr=subprocess.PIPE,
        )
        return next(
            line.split()[-1].decode()
            for line in result.splitlines()
            if line.startswith(b"[GNUPG:] KEY_CREATED ")
        )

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

    def oid(self, version):
        return (
            git(self.source, "rev-parse", f"refs/tags/spore/packages/math/v{version}")
            .decode()
            .strip()
        )

    def verify(self, version, *args, oid=None):
        return subprocess.run(
            [
                sys.executable,
                publish.__file__,
                self.registry,
                "packages/math",
                version,
                oid or self.oid(version),
                *args,
                "--local-source",
                self.source,
            ],
            capture_output=True,
            check=False,
        )

    def tip(self):
        return git(self.registry, "rev-parse", "refs/heads/index")

    def review(self, base, *, error=None):
        result = subprocess.run(
            [sys.executable, index.__file__, "--base", base],
            cwd=self.policy,
            capture_output=True,
            text=True,
            check=False,
        )
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)

    def legacy(self):
        (self.policy / "publish.toml").unlink()
        path, record = self.sign("1.0.0")
        entry = self.policy / path
        entry.parent.mkdir(parents=True)
        entry.write_text(index.render(record))
        return self.commit(self.policy).decode().strip()

    def test_review_checks_the_registered_primary_key_even_before_activation(self):
        base = self.legacy()
        self.review(base)
        key = self.policy / f"maintainers/{self.owner}.asc"
        key.unlink()
        self.commit(self.policy)
        self.review(base, error="missing public key")
        for users in ([self.other], [self.owner, self.other]):
            key.write_bytes(
                subprocess.check_output(["gpg", "--armor", "--export", *users])
            )
            self.commit(self.policy)
            self.review(base, error="expected one signing key")
        key.write_bytes(
            subprocess.check_output(["gpg", "--armor", "--export", self.owner])
        )
        rule = self.policy / "publishers/packages/math.toml"
        rule.write_text(self.rule.replace("owner-id = 456", "owner-id = 0"))
        self.commit(self.policy)
        self.review(base, error="invalid owner-id")

    def test_a_certification_key_needs_a_signing_subkey(self):
        base = self.legacy()
        key = self.generate_key("Publisher", "cert")
        rule = self.policy / "publishers/packages/math.toml"
        rule.write_text(self.rule.replace(self.owner, key))
        public = self.policy / f"maintainers/{key}.asc"
        public.write_bytes(subprocess.check_output(["gpg", "--armor", "--export", key]))
        self.commit(self.policy)
        self.review(base, error="no signing capability")
        subprocess.run(
            [
                "gpg",
                "--batch",
                "--passphrase",
                "",
                "--quick-add-key",
                key,
                "ed25519",
                "sign",
                "1d",
            ],
            check=True,
        )
        public.write_bytes(subprocess.check_output(["gpg", "--armor", "--export", key]))
        self.commit(self.policy)
        self.review(base)

    def test_switch_and_rollback_require_the_protected_catalog_including_yanks(self):
        base = self.legacy()
        marker = self.policy / "publish.toml"
        marker.write_text('format = 1\nregistry = "local"\n')
        self.commit(self.policy)
        self.review(base, error="wrong publication scope")
        marker.write_text(f'format = 1\nregistry = "{publish.PUBLIC}"\n')
        active = self.commit(self.policy).decode().strip()
        remote = "refs/remotes/origin/index"
        self.review(base, error=remote)
        git(self.policy, "update-ref", remote, "index")
        self.review(base, error="release removed")
        git(self.policy, "update-ref", remote, base)
        self.review(base)

        # An accepted release can be withdrawn before its first appearance on main.
        git(self.policy, "switch", "-qc", "accepted", base)
        path, pin = self.sign("1.1.0")
        record = self.policy / path
        record.write_text(index.render(pin))
        self.commit(self.policy)
        record.write_text(index.render({**pin, "yanked": True}))
        self.commit(self.policy)
        git(self.policy, "update-ref", remote, "HEAD")
        git(self.policy, "switch", "-q", "main")
        self.review(base, error="match the protected index")
        self.review(active)
        record.write_text(index.render(pin))
        self.commit(self.policy)
        self.review(active, error="match the protected index")
        record.unlink()
        marker.unlink()
        self.commit(self.policy)
        self.review(active, error="match the protected index")
        record.write_text(index.render(pin))
        self.commit(self.policy)
        self.review(active, error="match the protected index")
        record.write_text(index.render({**pin, "yanked": True}) + "# changed\n")
        self.commit(self.policy)
        self.review(active, error="match the protected index")
        git(self.policy, "restore", f"--source={remote}", "--", path)
        git(self.policy, "restore", f"--source={active}", "--", "publish.toml")
        backfill = self.commit(self.policy).decode().strip()
        self.review(active)
        marker.unlink()
        retired = self.commit(self.policy).decode().strip()
        self.review(backfill)
        # The ordinary legacy path still forbids adding an already withdrawn pin.
        self.review(base, error="new release is already yanked")
        record.write_text(index.render(pin))
        self.commit(self.policy)
        self.review(retired, error="immutable release")

    def test_preview_append_and_replay(self):
        version = "1.0.0-alpha.1"
        path, expected = self.sign(version)
        self.manifest.write_text("not the signed manifest")
        self.assertEqual(self.verify(version).returncode, 0)
        self.assertEqual(self.tip(), self.base)
        result = self.verify(version, "--apply")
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
        self.assertEqual(self.verify(version, "--apply").returncode, 0)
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
            result = self.verify(version, "--apply")
            self.assertEqual(result.returncode, 1)
            self.assertIn(reason, result.stderr)
        git(self.source, "tag", "spore/packages/math/v1.1.0")
        self.assertIn(b"signed annotated tag", self.verify("1.1.0", "--apply").stderr)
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
        result = self.verify("1.0.0", "--apply")
        self.assertIn(b"unauthorized signature", result.stderr)
        self.assertEqual(self.tip(), self.base)

    def test_conflicting_signed_request_cannot_replace_the_first_pin(self):
        version = "1.0.0"
        self.sign(version)
        result = self.verify(version, "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        prior = self.tip()
        git(self.source, "tag", "-d", f"spore/packages/math/v{version}")
        (self.source / "README.md").write_text("new revision, same package bytes")
        self.sign(version)
        conflict = self.verify(version, "--apply")
        self.assertNotEqual(conflict.returncode, 0)
        self.assertIn(b"immutable release", conflict.stderr)
        self.assertEqual(self.tip(), prior)

    def test_only_the_submitted_tag_object_can_be_indexed(self):
        self.sign("1.0.1")
        path, _ = self.sign("1.0.2")
        without_version = subprocess.run(
            [
                sys.executable,
                publish.__file__,
                self.registry,
                "packages/math",
                "--local-source",
                self.source,
                "--apply",
            ],
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(without_version.returncode, 0)
        moved = self.verify("1.0.2", "--apply", oid=self.oid("1.0.1"))
        self.assertIn(b"tag moved", moved.stderr)
        self.assertEqual(self.tip(), self.base)
        self.assertEqual(self.verify("1.0.2", "--apply").returncode, 0)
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
            with self.assertRaises(subprocess.CalledProcessError):
                publish.process(
                    publisher, "1.0.0", self.oid("1.0.0"), self.source, True
                )
        self.assertEqual(self.tip(), self.base)

    def test_racing_versions_can_retry_without_losing_any_record(self):
        versions = ["1.0.0", "1.0.1"]
        paths = [self.sign(v)[0] for v in versions]
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda v: self.verify(v, "--apply"), versions))
        self.assertIn(0, [result.returncode for result in results])
        for version in versions:
            result = self.verify(version, "--apply")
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

    def test_public_submission_needs_a_private_intent_and_rechecks_policy(self):
        version = "1.0.0"
        path, _ = self.sign(version, scope=publish.PUBLIC)
        oid = self.oid(version)
        tag = f"spore/packages/math/v{version}"
        (self.policy / "publish.toml").write_text(
            f'format=1\nregistry="{publish.PUBLIC}"\n'
        )
        main = self.commit(self.policy)
        signature = subprocess.check_output(
            ["gpg", "--armor", "--detach-sign", "--local-user", self.owner],
            input=f"spore-submit-v1\nregistry {publish.PUBLIC}\ntag {tag}\nobject {oid}\n".encode(),
        )
        writer = self.home / "promote"
        writer.write_text(f"""#!/bin/sh
set -e
test "$1" = {main.decode().strip()}
test "$2" = {self.base.decode().strip()}
test "$3" = "$(git rev-parse index)"
git push -q '{self.policy}' "$3:refs/heads/index"
""")
        writer.chmod(0o700)

        def fetch(repo, url, *refs):
            source = {
                publish.PUBLIC: self.policy,
                "https://github.com/example/math": self.source,
            }[url]
            git(repo, "init", "--bare", "-q", "--template=", ".")
            self.identity(repo)
            subprocess.run(
                ["git", "fetch", "--depth=1", "--no-tags", source.as_uri(), *refs],
                cwd=repo,
                check=True,
                capture_output=True,
            )

        def post(action, proof=signature, object_id=oid):
            response = []
            data = runner.application(
                {
                    "REQUEST_METHOD": "POST",
                    "wsgi.multithread": False,
                    "wsgi.input": io.BytesIO(proof),
                    "CONTENT_LENGTH": str(len(proof)),
                    "PATH_INFO": f"/{action}/{tag}/{object_id}",
                },
                lambda code, _: response.append(code),
            )
            return int(response[0].split()[0]), b"".join(data)

        with (
            patch.object(publish, "fetch", fetch),
            patch.object(publish, "check_origin"),
            patch.dict(os.environ, SPORE_INDEX_WRITER=str(writer)),
        ):
            public_proof = git(self.source, "cat-file", "tag", oid).split(b"\n\n", 1)[1]
            self.assertEqual(
                post("authorize", public_proof[public_proof.index(b"-----BEGIN") :])[0],
                422,
            )
            self.assertEqual(post("publish", object_id="0" * 40)[0], 422)
            self.assertEqual(post("authorize"), (204, b""))
            self.assertEqual(git(self.policy, "rev-parse", "index"), self.base)
            # The push can succeed even if the runner never receives confirmation.
            with writer.open("a") as script:
                script.write("exit 1\n")
            with self.assertRaises(subprocess.CalledProcessError):
                post("publish")
            tip = git(self.policy, "rev-parse", "index")
            self.assertEqual(
                git(self.policy, "diff", "--name-only", "index^", "index")
                .decode()
                .strip(),
                path,
            )
            self.assertEqual(post("publish"), (204, b""))
            self.assertEqual(git(self.policy, "rev-parse", "index"), tip)
            (self.policy / "publishers/packages/math.toml").write_text(
                self.rule.replace(self.owner, self.other)
            )
            (self.policy / f"maintainers/{self.other}.asc").write_bytes(
                subprocess.check_output(["gpg", "--armor", "--export", self.other])
            )
            self.commit(self.policy)
            self.assertEqual(post("publish")[0], 422)
            self.assertEqual(git(self.policy, "rev-parse", "index"), tip)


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
        with (
            patch("urllib.request.urlopen", return_value=io.BytesIO(b"not JSON")),
            self.assertRaises(OSError),
        ):
            publish.check_origin(rule)
        for change in (
            {"id": 321},
            {"owner": {"id": 654}},
            {"full_name": "other/math"},
            {"visibility": "private"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check(**change)
