"""Synthetic tree-diff tests: no private repo memory is needed."""
import unittest

import immutable_diff_guard as guard


class ImmutableDiffGuardTests(unittest.TestCase):
    def test_additive_events_and_code_edits_are_allowed(self):
        diff = (
            "A\tmemory/events/new.json\n"
            "A\tmemory/identity/another.json\n"
            "M\tmemory_sync/sync.py\n"
            "M\tmemory/long_term_memory.md\n"
            "M\tpersonal_memories/README.md\n"
        )
        self.assertEqual(guard.violations(diff), [])

    def test_existing_fact_modification_and_deletion_are_reported(self):
        diff = (
            "M\tmemory/events/old.json\n"
            "D\tmemory/identity/private.json\n"
            "M\tpersonal_memories/2026/record.md\n"
            "D\tmemory/archive/openai_export_filtered.jsonl\n"
        )
        self.assertEqual(guard.violations(diff), ["M", "D", "M", "D"])

    def test_rename_or_type_change_cannot_erase_canonical_path(self):
        diff = (
            "R100\tmemory/events/old.json\tmemory/events/new.json\n"
            "T\tmemory/events/damaged.json\n"
        )
        self.assertEqual(guard.violations(diff), ["R", "T"])

    def test_general_docs_and_code_can_change_on_both_terminals(self):
        diff = (
            "M\tAGENTS.md\n"
            "D\tmemory/short_term_memory.md\n"
            "M\tdocs/design.md\n"
            "M\tmemory/identity/example_profile_index.md\n"
        )
        self.assertEqual(guard.violations(diff), [])

    def test_exact_relocation_only(self):
        old = {"a.json": (b"100644", b"blob", b"a"*40)}
        self.assertEqual(guard.event_tree_violations(old, old, guard.LEGACY, guard.MODULE), [])
        self.assertTrue(guard.event_tree_violations(old, {}, guard.LEGACY, guard.MODULE))
        self.assertTrue(guard.event_tree_violations(old, {**old, "b.json": old["a.json"]},
                                                    guard.LEGACY, guard.MODULE))
        self.assertTrue(guard.event_tree_violations(old, old, guard.MODULE, guard.LEGACY))
        self.assertEqual(guard.event_tree_violations(old, {**old, "b.json": old["a.json"]},
                                                    guard.MODULE, guard.MODULE), [])
        self.assertEqual(guard.event_tree_violations(old, {}, guard.MODULE, guard.MODULE), ["D"])

    def test_reject_malformed_git_change_lines(self):
        with self.assertRaises(ValueError):
            guard.violations("M\n")
        with self.assertRaises(ValueError):
            guard.violations("R100\tmemory/events/old.json\n")


if __name__ == "__main__":
    unittest.main()
