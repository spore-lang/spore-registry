import fcntl
import os
import subprocess
import tempfile
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

import publish
import writer
from index import git
from publish import INDEX, MAIN, PUBLIC


class PromptTests(unittest.TestCase):
    def test_only_the_github_password_prompt_requests_a_token(self):
        with tempfile.TemporaryDirectory() as directory:
            for host in ("github.com", "github.com.example.org"):
                result = subprocess.run(
                    [
                        "sh",
                        "-c",
                        r"""exec 3<&0 4>&1
printf 'url=https://%s/spore-lang/spore-registry.git\n\n' "$1" |
    git -c credential.username=x-access-token credential fill""",
                        "sh",
                        host,
                    ],
                    check=False,
                    cwd=directory,
                    env={
                        "PATH": os.environ["PATH"],
                        "GIT_CONFIG_NOSYSTEM": "1",
                        "GIT_CONFIG_GLOBAL": os.devnull,
                        "GIT_TERMINAL_PROMPT": "0",
                        "GIT_ASKPASS": str(Path(__file__).parent / "private/askpass"),
                    },
                    input=b"fixture\n",
                    capture_output=True,
                    timeout=5,
                )
                if host == "github.com":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(result.stdout.startswith(b"?"))
                    self.assertIn(b"password=fixture", result.stdout.splitlines())
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, b"")


class WriterTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.lock = root / "policy.lock"
        self.lock.touch()
        self.enterContext(
            patch.dict(
                os.environ,
                HOME=str(root),
                SPORE_INDEX_LOCK=str(self.lock),
                SPORE_INDEX_ASKPASS="/usr/bin/false",
            )
        )
        self.remote = root / "remote"
        self.remote.mkdir()
        git(self.remote, "init", "-q", "-b", "main", "--template=")
        git(self.remote, "config", "user.name", "Registry")
        git(self.remote, "config", "user.email", "registry@example.org")
        (self.remote / "config.toml").write_text("format = 1\n")
        git(self.remote, "add", ".")
        git(self.remote, "commit", "-qm", "seed")
        git(self.remote, "branch", "index")
        self.base = self.tip(INDEX)
        (self.remote / "publish.toml").write_text(f'format=1\nregistry="{PUBLIC}"\n')
        rule = self.remote / "publishers/packages/math.toml"
        rule.parent.mkdir(parents=True)
        signer = "A" * 40
        rule.write_text(f'''repository = "example/math"
repository-id = 123
owner-id = 456
type = "package"
[publish]
keys = ["{signer}"]
''')
        git(self.remote, "add", ".")
        git(self.remote, "commit", "-qm", "register")
        self.main = self.tip(MAIN)
        self.enterContext(chdir(root))
        subprocess.run(
            [
                "git",
                "clone",
                "--bare",
                "--no-single-branch",
                "--template=",
                "--depth=1",
                "-q",
                self.remote.as_uri(),
                "runner.git",
            ],
            check=True,
            env={
                "PATH": os.environ["PATH"],
                "HOME": str(root),
                "GIT_ALLOW_PROTOCOL": "file",
            },
        )
        self.enterContext(chdir("runner.git"))
        git(".", "config", "user.name", "Registry")
        git(".", "config", "user.email", "registry@example.org")
        self.path = "packages/math/1.0.0.toml"
        self.record = {
            "version": "1.0.0",
            "git": "https://github.com/example/math",
            "rev": "b" * 40,
            "sha256": "c" * 64,
        }
        self.receipt = f"Tag: {'d' * 40}\nSigner: {signer}"
        self.commit = publish.append(
            self.main, self.base, self.path, self.record, self.receipt
        )
        transport = writer.transport

        def local(*args, **options):
            args = [self.remote.as_uri() if a == writer.REMOTE else a for a in args]
            options["protocol"] = "file"
            return transport(*args, **options)

        self.enterContext(patch.object(writer, "transport", local))

    def tip(self, ref):
        return git(self.remote, "rev-parse", ref).decode().strip()

    def test_lock_and_replay_do_not_duplicate_a_release(self):
        git(
            ".",
            "config",
            "url.https://invalid.example/.insteadOf",
            self.remote.as_uri(),
        )
        hook = Path("hooks/pre-push")
        hook.parent.mkdir(exist_ok=True)
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o700)
        with self.lock.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                writer.promote(self.main, self.base, self.commit)
            self.assertEqual(self.tip(INDEX), self.base)
        writer.promote(self.main, self.base, self.commit)
        self.assertEqual(self.tip(INDEX), self.commit)
        self.assertEqual(self.tip(MAIN), self.main)
        with self.assertRaisesRegex(ValueError, "tips changed"):
            writer.promote(self.main, self.base, self.commit)
        self.assertEqual(self.tip(INDEX), self.commit)

    def test_changed_or_missing_refs_cannot_be_repaired_by_the_writer(self):
        git(self.remote, "commit", "--allow-empty", "-qm", "policy change")
        with self.assertRaisesRegex(ValueError, "tips changed"):
            writer.promote(self.main, self.base, self.commit)
        self.assertEqual(self.tip(INDEX), self.base)
        git(self.remote, "update-ref", MAIN, self.main)
        git(self.remote, "update-ref", "-d", INDEX)
        with self.assertRaisesRegex(ValueError, "tips changed"):
            writer.promote(self.main, self.base, self.commit)
        self.assertFalse(git(self.remote, "branch", "--list", "index"))

    def test_concurrent_append_after_check_wins_over_a_stale_push(self):
        check = writer.check_remote

        def race(main, base):
            check(main, base)
            git(self.remote, "update-ref", INDEX, self.main, self.base)

        with (
            patch.object(writer, "check_remote", race),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            writer.promote(self.main, self.base, self.commit)
        self.assertEqual(self.tip(INDEX), self.main)

    def test_transport_success_without_a_remote_update_is_not_confirmation(self):
        transport = writer.transport

        def dry_run(*args, **options):
            command = list(args)
            if "push" in command:
                command.insert(command.index("push") + 1, "--dry-run")
            return transport(*command, **options)

        with (
            patch.object(writer, "transport", dry_run),
            self.assertRaisesRegex(ValueError, "tips changed"),
        ):
            writer.promote(self.main, self.base, self.commit)
        self.assertEqual(self.tip(INDEX), self.base)

    def test_cannot_skip_a_parent_or_replace_a_version(self):
        next_commit = publish.append(
            self.main,
            self.commit,
            self.path,
            {**self.record, "rev": "e" * 40},
            self.receipt,
        )
        with self.assertRaisesRegex(ValueError, "index base"):
            writer.promote(self.main, self.base, next_commit)
        with self.assertRaisesRegex(ValueError, "release already exists"):
            writer.promote(self.main, self.commit, next_commit)
        self.assertEqual(self.tip(INDEX), self.base)

    def test_reject_an_extra_file_or_a_malformed_pin(self):
        tree = publish.release_tree(self.commit, "unexpected.toml", self.record)
        message = git(".", "cat-file", "commit", INDEX).partition(b"\n\n")[2]
        extra = (
            git(".", "commit-tree", tree, "-p", self.base, data=message)
            .decode()
            .strip()
        )
        git(".", "update-ref", INDEX, extra)
        with self.assertRaisesRegex(ValueError, "unexpected index changes"):
            writer.promote(self.main, self.base, extra)
        for fields in (
            {"git": "https://github.com/other/math"},
            {"yanked": True},
            {"sha256": "bad"},
        ):
            git(".", "update-ref", INDEX, self.base)
            commit = publish.append(
                self.main, self.base, self.path, {**self.record, **fields}, self.receipt
            )
            with (
                self.subTest(fields=fields),
                self.assertRaisesRegex(ValueError, "release identity"),
            ):
                writer.promote(self.main, self.base, commit)
        self.assertEqual(self.tip(INDEX), self.base)
