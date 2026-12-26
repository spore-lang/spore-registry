import tempfile
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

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

    def test_reset_requires_the_original_commit_and_exact_surviving_pins(self):
        path, pin = index.describe(self.repo, URL, self.commit())
        release = self.repo / path
        release.parent.mkdir(parents=True)
        release.write_text(
            f'version="0.2.0"\ngit="{URL}"\nrev="{pin["rev"]}"\nsha256="{pin["sha256"]}"\n'
        )
        retired = release.with_name("0.1.0.toml")
        retired.write_text('version="0.1.0"\nyanked=true\n')

        def verify(entries):
            previous = index.comparison_base("HEAD", entries, enabled=False)
            index.validate(
                entries, previous, lambda url, rev: index.describe(self.repo, url, rev)
            )

        with chdir(self.repo), patch.object(index, "ALPHA_RESET_BASE", self.commit()):
            current = {path: index.read_index("HEAD")[path]}
            verify(current)
            with self.assertRaisesRegex(ValueError, "release removed"):
                verify({})
            with self.assertRaisesRegex(ValueError, "release removed"):
                verify({path: {**current[path], "yanked": True}})
            (self.repo / "README").write_text("same index, different commit")
            self.commit()
            with self.assertRaisesRegex(ValueError, "release removed"):
                verify(current)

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

    def test_tools_bind_the_project_directory_and_reviewed_lock(self):
        (self.repo / "spore.toml").write_bytes(
            MANIFEST.replace(b'type="package"', b'type="platform"')
            + b"""[platform]
contract-module="number"
adapter-function="connect"
host-module="native"
target="test"
exposes=[]
"""
        )
        (self.repo / "src/native.sp").write_bytes(b"")
        package, record = index.describe(self.repo, URL, self.commit())
        registry = {package: record}
        tool = self.repo / "apps" / "calc"
        (tool / "src").mkdir(parents=True)
        (tool / "src/main.sp").write_bytes(b"fn main() -> Int { 1 }")
        manifest = tool / "spore.toml"
        manifest.write_text("""[package]
name="calc"
version="1.0.0"
type="application"
[project]
platform="math"
default-entry="app"
[entries.app]
path="main.sp"
binding="main"
[dependencies]
math="0.2"
""")
        lock = tool / "spore.lock"
        lock.write_text(f'''format=1
[root]
math="0.2"
[packages.math]
version="0.2.0"
git="{URL}"
rev="{record["rev"]}"
sha256="{record["sha256"]}"
''')
        rev = self.commit()
        path, entry = index.describe(self.repo, URL, rev, "apps/calc", registry)
        self.assertEqual(path, "tools/calc/1.0.0.toml")
        self.assertEqual(entry["directory"], "apps/calc")
        index.validate(
            {**registry, path: entry},
            registry,
            lambda *args: index.describe(self.repo, *args),
        )
        with self.assertRaisesRegex(ValueError, "unregistered tool dependency"):
            index.describe(self.repo, URL, rev, "apps/calc", {})
        withdrawn = {package: {**record, "yanked": True}}
        with self.assertRaisesRegex(ValueError, "unregistered tool dependency"):
            index.validate(
                {**withdrawn, path: entry},
                withdrawn,
                lambda *args: index.describe(self.repo, *args),
            )
        index.validate(
            {**withdrawn, path: entry},
            fetch=lambda *args: index.describe(self.repo, *args),
        )
        with self.assertRaises(ValueError):
            index.validate(
                {**registry, path: {**entry, "directory": "other"}},
                {**registry, path: entry},
            )
        for invalid in ("../calc", "/apps/calc", "apps//calc", "apps:calc"):
            with self.assertRaises(ValueError):
                index.describe(self.repo, URL, rev, invalid, registry)
        lock.write_text(lock.read_text() + "# pinned\n")
        _, changed = index.describe(
            self.repo, URL, self.commit(), "apps/calc", registry
        )
        self.assertNotEqual(changed["sha256"], entry["sha256"])
        lock.write_text(lock.read_text().replace(record["rev"], "0" * 40))
        with self.assertRaisesRegex(ValueError, "lock differs"):
            index.describe(self.repo, URL, self.commit(), "apps/calc", registry)
        lock.unlink()
        with self.assertRaisesRegex(ValueError, "tool lock"):
            index.describe(self.repo, URL, self.commit(), "apps/calc", registry)

    def test_tool_lock_must_satisfy_every_edge_including_shared_dependencies(self):
        math = {"version": "0.2.1-alpha.10"}
        parent = {"version": "1.1.0", "dependencies": {"math": "=0.2.1-alpha.10"}}
        pins = {"math": math, "parent": parent}
        registry = {f"packages/{k}/{v['version']}.toml": v for k, v in pins.items()}
        deps = {"math": ">=0.2.1-alpha.2, <0.3.0", "parent": "~1.1"}
        index.validate_graph("calc", deps, pins, registry)
        for change in (
            {"math": "*"},
            {"math": ">=0.2.0-alpha.2"},
            {"math": "=0.2.1-alpha.2"},
            {"parent": "^0.1"},
            {"parent": "<1.1"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                index.validate_graph("calc", {**deps, **change}, pins, registry)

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
