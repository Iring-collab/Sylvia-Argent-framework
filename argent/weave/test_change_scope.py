"""WEAVE synthetic classifier contract; no repository or private source access."""
import unittest
from argent.weave.core.change_scope import ACTIONS, ORDER, scope

class WeaveScopeCoreTests(unittest.TestCase):
    def test_existing_path_categories_remain_stable(self):
        paths = {
            "AGENTS.md": "rules", "persona/example.md": "persona",
            "memory/events/example.json": "events", "memory/identity/a.json": "identity",
            "memory_sync/sync.py": "sync_runtime",
            "memory/long_term_dsh.md": "long_term",
            "memory/short_term_memory.md": "short_term",
            "memory/episodes/episode.md": "episodes",
            "memory/archive/old.jsonl": "raw_archive",
            "personal_memories/example.md": "personal",
            "private_memories/example.md": "private",
            ".github/workflows/ci.yml": "other_runtime",
        }
        for path, expected in paths.items():
            with self.subTest(path=path):
                self.assertEqual(scope(path), expected)

    def test_portable_modules_do_not_fall_out_of_change_detection(self):
        for module in ("polaris", "aegis", "morph"):
            self.assertEqual(scope(f"argent/{module}/core/a.py"), "persona")
        for module in ("atlas", "weave", "lantern", "silverline", "beacon"):
            self.assertEqual(scope(f"argent/{module}/core/a.py"), "sync_runtime")
        self.assertEqual(scope("argent/pulse/core/diagnose.py"), "other_runtime")
        self.assertEqual(scope("argent/future-module/README.md"), "other_runtime")
        self.assertEqual(scope("argent/README.md"), "other_runtime")
        self.assertEqual(ACTIONS["persona"][0], "P0")
        self.assertEqual(ACTIONS["sync_runtime"][0], "P0")

    def test_unknown_paths_and_order(self):
        self.assertIsNone(scope("random.bin"))
        self.assertEqual(ORDER, tuple(ACTIONS))
        self.assertIn("refresh_event_index", ACTIONS["events"][1])
