"""Read-only POLARIS asset pointer contract. Only Git tree or source-archive metadata is inspected."""
import json
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[3]
MODULE = ROOT / "argent" / "polaris"
MANIFEST = MODULE / "core" / "asset-manifest.json"
SCHEMA = MODULE / "core" / "asset-manifest.schema.json"


def git_object_type(relative):
    """Use Git tree metadata in a checkout and lstat in a source archive."""
    if not (ROOT / ".git").exists():
        entry = ROOT
        for part in relative.split("/"):
            if part in {"", ".", ".."} or not entry.is_dir():
                return None
            if part not in {child.name for child in entry.iterdir()}:
                return None
            entry = entry / part
            if entry.is_symlink():
                return None
        if entry.is_file():
            return "blob"
        return "tree" if entry.is_dir() else None
    output = subprocess.run(
        ["git", "ls-tree", "-z", "HEAD", "--", relative],
        cwd=ROOT, capture_output=True, check=True,
    ).stdout
    for row in output.split(b"\0"):
        if not row:
            continue
        head, sep, name = row.partition(b"\t")
        if sep and name.decode("utf-8") == relative:
            values = head.decode("ascii").split(" ")
            if len(values) == 3 and values[0] != "120000":
                return values[1]
    return None


class PolarisAssetManifestTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        cls.schema = json.loads(SCHEMA.read_text(encoding="utf-8"))

    def test_schema_and_module_contract(self):
        self.assertEqual(self.manifest["module"], "POLARIS")
        self.assertEqual(self.manifest["schema_version"], 1)
        self.assertEqual(self.manifest["$schema"], "./asset-manifest.schema.json")
        self.assertEqual(self.schema["properties"]["module"]["const"], "POLARIS")
        self.assertFalse(self.schema["additionalProperties"])
        self.assertFalse(self.schema["$defs"]["asset"]["additionalProperties"])
        self.assertGreaterEqual(len(self.manifest["assets"]), 1)

    def test_unique_assets_and_git_tree_paths_without_file_reads(self):
        assets = self.manifest["assets"]
        self.assertEqual(len({x["asset_id"] for x in assets}), len(assets))
        for asset in assets:
            with self.subTest(asset=asset["asset_id"]):
                raw = asset["path"]
                self.assertRegex(asset["asset_id"], r"^[a-z][a-z0-9._-]+$")
                self.assertRegex(raw, r"^[A-Za-z0-9_-][A-Za-z0-9_./-]*$")
                self.assertNotIn("..", raw.split("/"))
                self.assertNotIn("//", raw)
                is_dir = raw.endswith("/")
                self.assertEqual(git_object_type(raw.rstrip("/")),
                                 "tree" if is_dir else "blob")

    def test_public_examples_are_not_authoritative(self):
        for asset in self.manifest["assets"]:
            self.assertEqual(asset["authority"],"non_authoritative")
            self.assertFalse(asset["source_of_truth"])

    def test_no_private_memory_or_embedded_asset_body(self):
        raw = MANIFEST.read_text(encoding="utf-8")
        self.assertNotIn("private_memories/", raw)
        self.assertNotIn("memory/events/", raw)
        self.assertNotIn("memory/archive/", raw)
        for asset in self.manifest["assets"]:
            self.assertEqual(set(asset),
                             {"asset_id", "path", "kind", "authority", "role", "source_of_truth"})
            self.assertLess(len(asset["path"]), 240)
        self.assertNotIn("raw_payload", raw)


if __name__ == "__main__":
    unittest.main()
