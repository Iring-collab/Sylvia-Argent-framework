import unittest

from citation_metadata import (
    format_citations_block,
    normalize_citation,
    normalize_many,
)


class TestCitationMetadata(unittest.TestCase):
    def test_memory_event_normalization_and_last_recorded_at(self):
        raw = {
            "provider": "events",
            "record_id": "evt-2026-12-06-p181",
            "reference": "events:evt-2026-12-06-p181",
            "title": "P1-81 拆除 private_window",
            "last_recorded_at": "2026-12-06T01:15:00Z",
            "content": "Owner 决定拆除 private_window，保留基础鉴权边界。",
        }
        cit = normalize_citation(raw)
        self.assertIsNotNone(cit)
        self.assertEqual(cit["source_type"], "memory")
        self.assertEqual(cit["ref"], "events:evt-2026-12-06-p181")
        self.assertEqual(cit["occurred_at"], "2026-12-06T01:15:00Z")
        self.assertIn("拆除 private_window", cit["snippet"])

    def test_past_chat_normalization(self):
        raw = {
            "conversation_id": "conv-88a",
            "message_id": "msg-42",
            "title": "关于 ARGENT 架构讨论",
            "created_at": "2026-10-15T12:00:00Z",
            "snippet": "我们当时讨论了把日常对话回忆下沉到 FTS5。",
        }
        cit = normalize_citation(raw)
        self.assertIsNotNone(cit)
        self.assertEqual(cit["source_type"], "past_chat")
        self.assertEqual(cit["ref"], "shared_history:conv-88a:msg-42")
        self.assertEqual(cit["occurred_at"], "2026-10-15T12:00:00Z")

    def test_file_normalization_with_line(self):
        raw = {
            "path": "repo/argent/morph/core/affect-state.mjs",
            "line": 182,
            "excerpt": "export function projectAffectSummary(state, now = Date.now())",
        }
        cit = normalize_citation(raw)
        self.assertIsNotNone(cit)
        self.assertEqual(cit["source_type"], "file")
        self.assertEqual(cit["ref"], "file:repo/argent/morph/core/affect-state.mjs#L182")

    def test_fail_closed_when_missing_ref(self):
        self.assertIsNone(normalize_citation({"title": "no ref", "snippet": "hello"}))
        self.assertIsNone(normalize_citation("not-a-dict"))  # type: ignore[arg-type]

    def test_secret_redaction_extended_patterns(self):
        secrets = [
            "sk-ant-api03-abcdef1234567890_XYZ",
            "brz_livekey99887766",
            "xoxb-1234567890-abcdef1234",
            "AIzaSyD1234567890abcdefghijklmnopqrstuvwxyz",
            "https://example.com/x?api_key=supersecret123",
        ]
        for s in secrets:
            cit = normalize_citation({"ref": "events:sec-1", "title": "t", "snippet": f"val={s}"})
            self.assertIsNotNone(cit)
            self.assertIn("[REDACTED_SECRET]", cit["snippet"], f"Missed redaction for {s}")
            self.assertNotIn(s, cit["snippet"])

    def test_ref_with_secret_fails_closed(self):
        bad_refs = [
            "file:/tmp/sk-ant-api03-abcdef1234567890",
            "file:/cfg?api_key=secret123",
            "events:brz_abcd1234efgh",
            "events:xoxb-1234567890-abcdef",
            "events:AIzaSyD1234567890abcdefghijklmnopqrstuvwxyz",
            "events:token=mysecretvalue123",
        ]
        for r in bad_refs:
            self.assertIsNone(normalize_citation({"ref": r, "title": "t", "snippet": "ok"}), f"Ref not blocked: {r}")

    def test_dedupe_prefers_richer_snippet(self):
        items = [
            {"ref": "events:a", "title": "A", "snippet": "short"},
            {"ref": "events:a", "title": "A", "occurred_at": "2026-12-06", "snippet": "much longer snippet content"},
            {"ref": "events:b", "title": "B", "snippet": "second"},
        ]
        out = normalize_many(items)
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0]["snippet"], "much longer snippet content")
        self.assertEqual(out[0]["occurred_at"], "2026-12-06")

    def test_format_citations_block(self):
        cits = normalize_many(
            [
                {"ref": "events:1", "title": "E1", "occurred_at": "2026-12-06", "snippet": "hello"},
                {"conversation_id": "c1", "message_id": "m1", "title": "Chat1", "snippet": "world"},
            ]
        )
        block = format_citations_block(cits, max_items=5, max_chars=500)
        self.assertIn("[memory] E1 @ 2026-12-06 (events:1): hello", block)
        self.assertIn("[past_chat] Chat1 (shared_history:c1:m1): world", block)


if __name__ == "__main__":
    unittest.main()
