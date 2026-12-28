import unittest
from datetime import date

from argent.lantern.core import recall_enrichment as re_mod


class RecallEnrichmentTests(unittest.TestCase):
    def _sample_index(self):
        return {
            "source_records": {k: {"sha256": "a" * 64} for k in ("e1", "e2", "e3", "e4", "old1")},
            "active": [
                {
                    "record_ids": ["e1"],
                    "last_recorded_at": "2026-11-10T10:00:00+08:00",
                    "occurred_at": "2026-11-10",
                    "related_records": ["e3"],
                },
                {
                    "record_ids": ["e2"],
                    "last_recorded_at": "2026-12-03T18:00:00+08:00",
                    "occurred_at": "2026-12-03",
                },
                {
                    "record_ids": ["e3"],
                    "last_recorded_at": "2026-11-12T10:00:00+08:00",
                    "occurred_at": "2026-11-12",
                    "supersedes": ["old1"],
                },
                {
                    "record_ids": ["e4"],
                    "last_recorded_at": "",
                },
            ],
            "history": [
                {
                    "record_ids": ["old1"],
                    "status": "superseded",
                    "superseded_by": ["e3"],
                }
            ],
        }

    def test_temporal_clue_boosts_matching_date_without_dropping_undated(self):
        idx = self._sample_index()
        base = {
            "candidates": [
                {"record_ids": ["e1"], "fused_score": 0.050, "retrieved_by": ["lexical_v1"]},
                {"record_ids": ["e2"], "fused_score": 0.048, "retrieved_by": ["lexical_v1"]},
                {"record_ids": ["e4"], "fused_score": 0.040, "retrieved_by": ["semantic"]},
            ],
            "candidate_only": True,
        }
        out = re_mod.enrich_ranked_candidates(
            idx, base, "昨天 12-03 聊过什么", limit=5, max_graph_extra=0, now_date=date(2026, 12, 4)
        )
        ids = [c["record_ids"][0] for c in out["candidates"]]
        self.assertEqual(ids[0], "e2")
        self.assertIn("e4", ids)
        self.assertEqual(out["enrichment"]["temporal_mode"], "exact_date")
        self.assertIn("temporal_boost", out["candidates"][0]["retrieved_by"])

    def test_bounded_one_hop_expands_active_neighbor_and_never_revives_history(self):
        idx = self._sample_index()
        base = {
            "candidates": [
                {"record_ids": ["e1"], "fused_score": 0.050, "retrieved_by": ["lexical_v1"]},
            ],
            "candidate_only": True,
        }
        out = re_mod.enrich_ranked_candidates(idx, base, "普通查询", limit=5, now_date=date(2026, 12, 4))
        ids = [c["record_ids"][0] for c in out["candidates"]]
        self.assertEqual(ids, ["e1", "e3"])
        self.assertNotIn("old1", ids)
        self.assertEqual(out["candidates"][1]["retrieved_by"], ["graph_1hop"])
        self.assertEqual(out["candidates"][1]["via_seed"], "e1")
        self.assertEqual(out["enrichment"]["graph_1hop_added"], 1)

    def test_relative_yesterday_and_recent_windows(self):
        c1 = re_mod.extract_time_clues("昨晚聊的方案", now_date=date(2026, 12, 4))
        self.assertEqual(c1["mode"], "relative_day")
        self.assertEqual(c1["clues"], ["yesterday"])
        c2 = re_mod.extract_time_clues("最近做的重构", now_date=date(2026, 12, 4))
        self.assertEqual(c2["mode"], "recent_window")
        self.assertEqual(c2["start"], "2026-11-27")


if __name__ == "__main__":
    unittest.main()
