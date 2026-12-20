import tempfile
import unittest
from pathlib import Path

import index

URL = "https://github.com/example/math"
MANIFEST = b'[package]\nname="math"\nversion="0.2.0"\ntype="package"\n'


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        index.git(self.repo, "init", "-q", "--template=")
        (self.repo / "spore.toml").write_bytes(MANIFEST)
        (self.repo / "src").mkdir()
        self.module = self.repo / "src/number.sp"
        self.module.write_bytes(b"pub fn number() -> Int { 1 }\n")

    def commit(self):
        index.git(self.repo, "add", ".")
        index.git(
            self.repo,
            "-c",
            "user.name=Example",
            "-c",
            "user.email=test@example.org",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "fixture",
        )
        return index.git(self.repo, "rev-parse", "HEAD").decode().strip()

    def test_commit_blobs_not_checkout_or_unrelated_files_determine_digest(self):
        rev = self.commit()
        path, first = index.describe(self.repo, URL, rev)
        self.assertEqual(path, "packages/math/0.2.0.toml")
        (self.repo / "README").write_bytes(b"not part of the package")
        _, second = index.describe(self.repo, URL, self.commit())
        self.module.write_bytes(b"pub fn number() -> Int { 2 }\n")
        self.assertEqual(index.describe(self.repo, URL, rev), (path, first))
        _, third = index.describe(self.repo, URL, self.commit())
        self.assertEqual(first["sha256"], second["sha256"])
        self.assertNotEqual(first["sha256"], third["sha256"])

    def test_only_yanking_can_change_a_published_release(self):
        path, record = index.describe(self.repo, URL, self.commit())
        original = {path: record}
        yanked = {path: {**record, "yanked": True}}
        index.validate(yanked, original)
        for changed in (
            {},
            {path: {**record, "rev": "a" * 40}},
            {path: {**record, "yanked": 1}},
        ):
            with self.assertRaises(ValueError):
                index.validate(changed, original)
        with self.assertRaises(ValueError):
            index.validate(original, yanked)
        with self.assertRaises(ValueError):
            index.validate(yanked, {})

    def test_new_records_must_match_the_pinned_sources(self):
        path, record = index.describe(self.repo, URL, self.commit())

        def verify(entries):
            index.validate(
                entries, {}, lambda url, rev: index.describe(self.repo, url, rev)
            )

        verify({path: record})
        for change in (
            {"sha256": "f" * 64},
            {"dependencies": {"other": "*"}},
            {"install": "script"},
        ):
            with self.assertRaises(ValueError):
                verify({path: {**record, **change}})
        with self.assertRaises(ValueError):
            verify({"packages/other/0.2.0.toml": record})

    def test_deny_local_paths_floating_pins_and_linked_sources(self):
        for url, rev in (
            (URL, "main"),
            ("file:///tmp/pkg", "a" * 40),
            (URL + "/..", "a" * 40),
        ):
            with self.assertRaises(ValueError):
                index.validate_pin(url, rev)
        manifest = self.repo / "spore.toml"
        for req in ('{path = ".."}', '"1 || 2"', '"0.1.0-01"'):
            manifest.write_bytes(MANIFEST + f"[dependencies]\nother = {req}\n".encode())
            with self.assertRaises(ValueError):
                index.describe(self.repo, URL, self.commit())
        manifest.write_bytes(MANIFEST)
        self.module.unlink()
        self.module.symlink_to("../spore.toml")
        with self.assertRaises(ValueError):
            index.describe(self.repo, URL, self.commit())
