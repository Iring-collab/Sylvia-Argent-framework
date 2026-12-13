import json
import pathlib
import tempfile
import unittest

from core_facts import (
    MAX_CORE_FACTS,
    filter_core_facts,
    format_core_facts_block,
    load_core_facts,
    load_core_facts_with_status,
    main,
    validate_fact_entry,
)


def _sample_fact(idx: int, scope: str = "private_owner", confidence: float = 0.95):
    return {
        "id": f"cf-{idx:02d}",
        "fact": f"Sample verified fact #{idx}",
        "reason": "Verified across multiple sessions",
        "confidence": confidence,
        "source_ref": f"events:fact-{idx:02d}",
        "scope": scope,
        "updated_at": "2026-12-06",
    }


class TestCoreFacts(unittest.TestCase):
    def test_validate_gates(self):
        ok, reason = validate_fact_entry(_sample_fact(1))
        self.assertTrue(ok)
        self.assertEqual(reason, "ok")

        bad_conf = _sample_fact(2, confidence=0.5)
        self.assertEqual(validate_fact_entry(bad_conf), (False, "confidence_out_of_range"))

        bad_scope = _sample_fact(3, scope="global_enabled")
        self.assertEqual(validate_fact_entry(bad_scope), (False, "invalid_scope"))

        no_ref = _sample_fact(4)
        no_ref["source_ref"] = ""
        self.assertEqual(validate_fact_entry(no_ref), (False, "missing_source_ref"))

        secret_fact = _sample_fact(5)
        secret_fact["fact"] = "API key is sk-ant-api03-1234567890abcdef"
        self.assertEqual(validate_fact_entry(secret_fact), (False, "secret_pattern_detected"))

        local_shared = _sample_fact(6, scope="shared_non_sensitive")
        local_shared["source_ref"] = "file:scripts/local_only.py"
        self.assertEqual(validate_fact_entry(local_shared), (False, "non_portable_source_ref_for_shared"))

        local_priv_no_end = _sample_fact(7, scope="private_owner")
        local_priv_no_end["source_ref"] = "session:local-123"
        self.assertEqual(validate_fact_entry(local_priv_no_end), (False, "local_ref_requires_end_tag"))

        local_priv_with_end = _sample_fact(8, scope="private_owner")
        local_priv_with_end["source_ref"] = "session:local-123"
        local_priv_with_end["end"] = "antigravity"
        self.assertEqual(validate_fact_entry(local_priv_with_end), (True, "ok"))

    def test_scope_partitioning(self):
        entries = [
            _sample_fact(1, scope="private_owner"),
            _sample_fact(2, scope="shared_non_sensitive"),
        ]
        public_view = filter_core_facts(entries, allow_private_owner=False)
        self.assertEqual(len(public_view), 1)
        self.assertEqual(public_view[0]["id"], "cf-02")

        private_view = filter_core_facts(entries, allow_private_owner=True)
        self.assertEqual(len(private_view), 2)

    def test_hard_cap_20(self):
        entries = [_sample_fact(i, scope="shared_non_sensitive") for i in range(30)]
        filtered = filter_core_facts(entries, allow_private_owner=True, max_items=50)
        self.assertEqual(len(filtered), MAX_CORE_FACTS)

    def test_load_and_format_with_bom_and_malformed_json(self):
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td) / "core_facts.json"
            payload = {"schema": "argent-core-facts/v1", "facts": [_sample_fact(1, "shared_non_sensitive")]}
            p.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8-sig")
            loaded, status = load_core_facts_with_status(p, allow_private_owner=False)
            self.assertEqual(status, "ok")
            self.assertEqual(len(loaded), 1)
            self.assertEqual(format_core_facts_block(loaded), "- Sample verified fact #1")

            bad = pathlib.Path(td) / "bad.json"
            bad.write_text("{not json", encoding="utf-8")
            bad_facts, bad_status = load_core_facts_with_status(bad, allow_private_owner=True)
            self.assertEqual(bad_status, "invalid_json")
            self.assertEqual(bad_facts, [])
            self.assertEqual(load_core_facts(bad), [])

    def test_cli_emit_hides_private_scope_unless_opted_in(self):
        import contextlib
        import io

        with tempfile.TemporaryDirectory() as td:
            path = pathlib.Path(td) / "core_facts.json"
            path.write_text(
                json.dumps({"facts": [
                    _sample_fact(1, scope="shared_non_sensitive"),
                    _sample_fact(2, scope="private_owner"),
                ]}),
                encoding="utf-8",
            )
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = main(["--file", str(path), "--json"])
            self.assertEqual(code, 0)
            payload = json.loads(buffer.getvalue())
            self.assertEqual(payload["count"], 1)
            self.assertEqual([item["scope"] for item in payload["facts"]],
                             ["shared_non_sensitive"])

            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                main(["--file", str(path), "--json", "--allow-private-owner"])
            payload = json.loads(buffer.getvalue())
            self.assertEqual(payload["count"], 2)


if __name__ == "__main__":
    unittest.main()
