"""Small synthetic checks for the Git delta planner. No private repository corpus."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import incremental_sync as delta
from argent.weave.core.change_scope import scope as core_scope


class DeltaTests(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.addCleanup(self.t.cleanup)
        self.root = Path(self.t.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@local.invalid")
        self.cursor = self.root / ".memory-sync" / "incremental_cursor.json"

    def git(self, *args):
        x = subprocess.run(["git", *args], cwd=self.root, capture_output=True, text=True)
        if x.returncode:
            raise AssertionError(x.stderr)
        return x.stdout.strip()

    def put(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def save(self, message):
        self.git("add", "-A")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def test_baseline_change_and_ack(self):
        self.put("AGENTS.md", "rule 1")
        self.put("memory/events/event1.json", '{"one":1}')
        self.put("memory/short_term_dsh.md", "recent")
        first = self.save("first")
        initial = delta.tasks(self.root, "HEAD", self.cursor)
        self.assertEqual(initial["mode"], "full_baseline")
        actions = {a["scope"]: a for a in initial["changed_scopes"]}
        self.assertEqual(actions["rules"]["priority"], "P0")
        self.assertEqual(actions["events"]["priority"], "P0")
        self.assertEqual(actions["short_term"]["priority"], "P1")
        self.assertFalse(initial["raw_memory_content_in_output"])
        self.assertNotIn("rule 1", json.dumps(initial))
        ack = delta.acknowledge(self.root, "HEAD", self.cursor, ["rules"])
        self.assertEqual(ack["state"], "cursor_recorded")
        self.assertEqual(set(ack["pending_scopes"]), set(actions) - {"rules"})
        self.assertFalse(ack["independently_verified"])
        saved = json.loads(self.cursor.read_text(encoding="utf-8"))
        self.assertEqual(saved["scope_cursors"], {"rules": first})
        remaining = set(actions) - {"rules"}
        delta.acknowledge(self.root, "HEAD", self.cursor, sorted(remaining))
        self.assertEqual(delta.tasks(self.root, "HEAD", self.cursor)["state"], "up_to_date")

        self.put("memory/long_term_dsh.md", "new long term")
        self.put("private_memories/manifest.json", '{"sources":[]}')
        self.put("docs/notes.md", "new doc")
        later = self.save("second")
        plan = delta.tasks(self.root, "HEAD", self.cursor)
        self.assertEqual(plan["mode"], "incremental")
        self.assertEqual(plan["from"], first)
        self.assertEqual(plan["to"], later)
        self.assertEqual({a["scope"] for a in plan["changed_scopes"]},
                         {"long_term", "private", "other_runtime"})
        self.assertNotIn("new long term", json.dumps(plan))

    def test_missing_history_uses_full_scan(self):
        self.put("memory/episodes/a.md", "record")
        self.save("initial")
        self.cursor.parent.mkdir()
        self.cursor.write_text(json.dumps({"schema": 1, "last_completed_commit": "a" * 40}))
        p = delta.tasks(self.root, "HEAD", self.cursor)
        self.assertEqual(p["mode"], "full_baseline")
        self.assertIn("episodes", {x["scope"] for x in p["changed_scopes"]})

    def test_reject_malformed_cursor(self):
        self.put("AGENTS.md", "rule")
        self.save("first")
        self.cursor.parent.mkdir()
        self.cursor.write_text(json.dumps({"schema": 999, "last_completed_commit": "abc"}))
        with self.assertRaises(ValueError):
            delta.tasks(self.root, "HEAD", self.cursor)

    def test_scope_ack_does_not_advance_unprocessed_scope(self):
        self.put("memory/long_term_dsh.md", "long")
        self.put("memory/short_term_dsh.md", "short")
        commit = self.save("initial")
        plan = delta.tasks(self.root, "HEAD", self.cursor)
        self.assertTrue({"long_term", "short_term"} <=
                        {x["scope"] for x in plan["changed_scopes"]})
        delta.acknowledge(self.root, "HEAD", self.cursor, ["long_term"])
        next_plan = delta.tasks(self.root, "HEAD", self.cursor)
        short = next(x for x in next_plan["changed_scopes"]
                     if x["scope"] == "short_term")
        self.assertIsNone(short["from"])
        self.assertEqual(short["to"], commit)
        self.assertNotIn("long_term", {x["scope"]
                                        for x in next_plan["changed_scopes"]})

    def test_ack_can_record_an_unchanged_scope_after_reprocessing(self):
        self.put("memory/long_term_dsh.md", "long")
        commit = self.save("initial")
        delta.acknowledge(self.root, "HEAD", self.cursor, ["long_term"])
        refreshed = delta.acknowledge(
            self.root, "HEAD", self.cursor, ["long_term"])
        saved = json.loads(self.cursor.read_text(encoding="utf-8"))
        self.assertEqual(refreshed["to"], commit)
        self.assertEqual(saved["scope_cursors"]["long_term"], commit)

    def test_scope_classifier_is_single_weave_core(self):
        self.assertIs(delta.scope, core_scope)

    def test_argent_module_scope_routes_by_owner(self):
        for module in ("polaris", "aegis", "morph"):
            self.assertEqual(delta.scope(f"argent/{module}/core/example.py"), "persona")
        for module in ("atlas", "weave", "lantern", "silverline", "beacon"):
            self.assertEqual(delta.scope(f"argent/{module}/core/example.py"), "sync_runtime")
        for module in ("pulse", "new-module"):
            self.assertEqual(delta.scope(f"argent/{module}/core/example.py"), "other_runtime")
        self.assertEqual(delta.scope("argent/README.md"), "other_runtime")

    def test_argent_only_commit_is_not_false_up_to_date(self):
        self.put("argent/polaris/core/manifest.py", "synthetic")
        self.put("argent/weave/core/change_scope.py", "synthetic")
        self.put("argent/pulse/core/status_probe.py", "synthetic")
        self.save("only modules")
        result = delta.tasks(self.root, "HEAD", self.cursor)
        buckets = {row["scope"]: row for row in result["changed_scopes"]}
        self.assertEqual(result["changed_files_total"], 3)
        self.assertGreater(buckets["persona"]["changed_files"], 0)
        self.assertGreater(buckets["sync_runtime"]["changed_files"], 0)
        self.assertGreater(buckets["other_runtime"]["changed_files"], 0)
        self.assertFalse(result["raw_memory_content_in_output"])

    def test_high_impact_scopes(self):
        self.assertEqual(delta.scope("persona/Privacy_Fence.md"), "persona")
        self.assertEqual(delta.scope("memory/identity/id.json"), "identity")
        self.assertEqual(delta.scope("memory_sync/sync.py"), "sync_runtime")
        self.assertEqual(delta.scope("docs/FILE_COMPONENT_AUTHORING_STANDARD.md"), "rules")
        self.assertEqual(delta.scope("personal_memories/2026/memory.md"), "personal")
        self.assertEqual(delta.scope("memory/short_term_codex.md"), "short_term")
        self.assertIsNone(delta.scope("random.bin"))


if __name__ == "__main__":
    unittest.main()
