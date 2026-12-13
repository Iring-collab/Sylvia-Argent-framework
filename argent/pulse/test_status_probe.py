"""PULSE host-neutral diagnosis contracts: synthetic dictionaries, no real source reads."""
import json
import unittest

from argent.pulse.core.status_probe import diagnose


class PulseStatusProbeCoreTests(unittest.TestCase):
    def test_counts_and_privacy_of_report(self):
        index = {
            "effective_record_status": {
                "SENSITIVE_ROW_ID_1": "active",
                "SENSITIVE_ROW_ID_2": "superseded",
                "SENSITIVE_ROW_ID_3": "archived",
            },
            "revision_flags_by_id": {"SENSITIVE_ROW_ID_2": ["private hint"]},
            "review": {"supersession_forks": ["SENSITIVE_MARKER"], "unreadable_sources": []},
            "input_count": 3,
            "source_files_seen": 4,
        }
        before = json.dumps(index, sort_keys=True)
        result = diagnose(index)
        self.assertEqual(result["status_counts"], {
            "active": 1, "superseded": 1, "archived": 1})
        self.assertEqual(result["flagged_record_count"], 1)
        self.assertEqual(result["review_counts"], {
            "supersession_forks": 1, "unreadable_sources": 0})
        self.assertEqual(result["files_seen"], 4)
        self.assertEqual(result["source_validation"], "complete_for_readable_sources")
        for secret in ("SENSITIVE_ROW_ID", "SENSITIVE_MARKER", "private hint"):
            self.assertNotIn(secret, json.dumps(result))
        self.assertEqual(json.dumps(index, sort_keys=True), before)

    def test_partial_recovery_is_not_promoted_to_complete(self):
        result = diagnose({
            "effective_record_status": {"private": "active"},
            "revision_flags_by_id": {},
            "review": {"unreadable_sources": ["secret"]},
            "input_count": 1,
            "recovery_status": "partial_preview",
        })
        self.assertEqual(result["source_validation"], "partial_unverified")
        self.assertEqual(result["status_counts"]["active"], 1)
        self.assertNotIn("secret", json.dumps(result))
        self.assertNotIn("private", json.dumps(result))

    def test_invalid_effective_projection_refuses_report(self):
        for bad in (None, [], "not-a-map"):
            with self.subTest(value=bad):
                with self.assertRaisesRegex(ValueError, "Effective revision projection"):
                    diagnose({"effective_record_status": bad})

    def test_minimal_empty_snapshot_uses_existing_compatible_defaults(self):
        result = diagnose({})
        self.assertEqual(result["schema_version"], 1)
        self.assertEqual(result["files_seen"], 0)
        self.assertEqual(result["status_counts"], {
            "active": 0, "superseded": 0, "archived": 0})
        self.assertIn("source directory", result["reminder"])


if __name__ == "__main__":
    unittest.main()
