import json
from pathlib import Path
import tempfile
import unittest
from write_event import publish, validate_all
from sync import SyncError


class WriteEventTests(unittest.TestCase):
    def test_rejects_bad_candidates_before_publication(self):
        base = dict(record_id='candidate', occurred_at='2026-10-29', recorded_at='2026-10-29',
                    type='task_state', source=['synthetic test'], certainty='explicit',
                    status='active', content='synthetic validation probe')
        for changes in ({'type': 'preference'}, {'type': 'temporary_experiment'}, {'privacy': 'private'},
                        {'source': []}, {'recorded_at': '2026-02-30'}):
            with self.subTest(changes=changes), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                candidate = root / 'candidate.json'
                candidate.write_text(json.dumps(dict(base, **changes)), encoding='utf-8')
                with self.assertRaises((SyncError, ValueError)):
                    publish(root, candidate)
                self.assertFalse((root / 'memory/events/candidate.json').exists())

    def test_public_schema_matches_runtime_decision_and_user_words(self):
        schema_path = Path(__file__).resolve().parents[1] / "memory/memory_record.schema.json"
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        self.assertIn("decision", schema["properties"]["type"]["enum"])
        self.assertIn("user_words", schema["properties"])
        self.assertIn({"format": "date-time"},
                      schema["properties"]["recorded_at"]["anyOf"])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            candidate = root / "decision.json"
            candidate.write_text(json.dumps(dict(
                record_id="decision", occurred_at="2026-11-03",
                recorded_at="2026-11-03T09:00:00+08:00", type="decision",
                source=["synthetic source"], certainty="explicit",
                status="active", content="synthetic decision", user_words="yes"
            )), encoding="utf-8")
            self.assertEqual(publish(root, candidate), "created")

    def test_publish_is_idempotent_and_cannot_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            candidate = root / 'candidate.json'
            data = dict(record_id='candidate', occurred_at='2026-10-29', recorded_at='2026-10-29',
                        type='task_state', source=['synthetic test'], certainty='explicit',
                        status='active', content='synthetic validation probe')
            candidate.write_text(json.dumps(data), encoding='utf-8')
            self.assertEqual(publish(root, candidate), 'created')
            self.assertEqual(publish(root, candidate), 'unchanged')
            data['content'] = 'different'
            candidate.write_text(json.dumps(data), encoding='utf-8')
            with self.assertRaises(SyncError):
                publish(root, candidate)
            self.assertEqual(validate_all(root), 1)


    def test_recorded_at_cannot_pass_by_date_prefix(self):
        """A legacy reader's first-ten-character date is not a new-write permit."""
        base = dict(record_id="candidate", occurred_at="2026-11-18",
                    recorded_at="2026-11-18", type="task_state",
                    source=["synthetic source"], certainty="explicit",
                    status="active", content="synthetic validation probe")
        bad = (
            "2026-11-18garbage",
            "2026-11-18T09:00:00",
            "2026-11-18X09:00:00+08:00",
            "2026-11-18T09:00:00+08:00extra",
            "2026-11-18T09:00+08:00",
            "2026-11-18T09:00:00+25:00",
            "2026-11-18T25:00:00+08:00",
        )
        for value in bad:
            with self.subTest(recorded_at=value), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                candidate = root / "candidate.json"
                candidate.write_text(json.dumps(dict(base, recorded_at=value)), encoding="utf-8")
                with self.assertRaises(SyncError):
                    publish(root, candidate)
                self.assertFalse((root / "memory/events/candidate.json").exists())

    def test_recorded_at_accepts_canonical_date_and_timezone(self):
        for value in ("2026-11-18", "2026-11-18T09:00:00+08:00",
                      "2026-11-18T01:00:00Z",
                      "2026-11-18T09:00:00.123+08:00",
                      "2026-11-18T09:00:00.123456789Z"):
            with self.subTest(recorded_at=value), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                candidate = root / "candidate.json"
                candidate.write_text(json.dumps(dict(
                    record_id="candidate", occurred_at="2026-11-18",
                    recorded_at=value, type="task_state",
                    source=["synthetic source"], certainty="explicit",
                    status="active", content="synthetic validation probe"
                )), encoding="utf-8")
                self.assertEqual(publish(root, candidate), "created")

    def test_non_json_candidate_cannot_silently_escape_sync_glob(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            candidate = root / 'candidate.txt'
            candidate.write_text('{}', encoding='utf-8')
            with self.assertRaises(SyncError):
                publish(root, candidate)
            self.assertFalse((root / 'memory/events').exists())
