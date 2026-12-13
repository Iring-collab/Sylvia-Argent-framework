import unittest

from associative_2hop import (
    extract_bridge_anchors,
    fuse_hop1_and_hop2,
    parse_session_key,
    should_trigger_associative_2hop,
)


class TestAssociative2Hop(unittest.TestCase):
    def test_fast_path_bypass_on_oov_and_strong_symbol(self):
        oov_res = should_trigger_associative_2hop(
            "completely unknown token",
            [{"reference": "log:s1#1", "z_score": 1.2, "lexical_coverage": 0.0, "score": 0.01}],
        )
        self.assertFalse(oov_res["triggered"])
        self.assertEqual(oov_res["reason"], "oov_or_unrelated_top1")

        sym_res = should_trigger_associative_2hop(
            "check lantern-kernel.mjs",
            [{
                "reference": "events:1",
                "z_score": 6.1,
                "lexical_coverage": 0.85,
                "matched_entities": ["file:lantern-kernel.mjs"],
                "score": 0.05,
            }],
            query_entities=["file:lantern-kernel.mjs"],
        )
        self.assertFalse(sym_res["triggered"])
        self.assertEqual(sym_res["reason"], "strong_symbol_direct_hit")

    def test_confidence_cliff_and_partial_split_trigger(self):
        cliff = should_trigger_associative_2hop(
            "What happened after Caroline visited the museum?",
            [
                {"reference": "log:c0:D1:1", "z_score": 3.5, "score": 0.045, "rrf_channels": ["fts", "vec"]},
                {"reference": "log:c0:D1:2", "z_score": 3.1, "score": 0.041},
                {"reference": "log:c0:D2:1", "z_score": 2.2, "score": 0.025},
                {"reference": "log:c0:D2:2", "z_score": 2.0, "score": 0.021},
            ],
        )
        self.assertTrue(cliff["triggered"])
        self.assertEqual(cliff["reason"], "confidence_cliff")

        split = should_trigger_associative_2hop(
            "Caroline pottery workshop certification",
            [
                {"reference": "log:c0:D1:3", "z_score": 2.3, "score": 0.03, "lexical_coverage": 0.5, "_internal_text": "Caroline joined the pottery class"},
                {"reference": "log:c0:D2:4", "z_score": 2.2, "score": 0.028, "_internal_text": "pottery studio hours"},
                {"reference": "log:c0:D3:1", "z_score": 2.1, "score": 0.027, "_internal_text": "weekend schedule"},
            ],
        )
        self.assertTrue(split["triggered"])
        self.assertEqual(split["reason"], "partial_query_split")

    def test_extract_bridge_anchors_filters_stopwords_and_high_df(self):
        res = extract_bridge_anchors(
            "Caroline pottery class",
            [
                {"_internal_text": "Caroline met Melanie at Sunrise Studio in 2023-05-14 using kiln_alpha"},
                {"_internal_text": "agent pottery glaze note"},
            ],
            term_df_map={"glaze": 500, "kiln_alpha": 2, "sunrise": 3, "melanie": 4},
            corpus_doc_count=1000,
            max_anchors=4,
        )
        anchors_low = [a.lower() for a in res["anchors"]]
        self.assertIn("kiln_alpha", anchors_low)
        self.assertNotIn("glaze", anchors_low)
        self.assertNotIn("agent", anchors_low)
        self.assertNotIn("caroline", anchors_low)

    def test_fuse_hop1_and_hop2_preserves_hop1_top1_in_top2(self):
        hop1 = [
            {"reference": "log:c0:D1:1", "score": 0.04, "_internal_text": "hop1 top1"},
            {"reference": "log:c0:D1:2", "score": 0.02, "_internal_text": "hop1 second"},
        ]
        hop2 = [
            {"reference": "log:c0:D5:9", "score": 0.09, "_internal_text": "hop2 strong new"},
            {"reference": "log:c0:D6:1", "score": 0.08, "_internal_text": "hop2 another"},
        ]
        merged = fuse_hop1_and_hop2(hop1, hop2, limit=4)
        top2_refs = [m["reference"] for m in merged[:2]]
        self.assertIn("log:c0:D1:1", top2_refs)
        self.assertTrue(any(m.get("from_hop2") for m in merged))

    def test_fuse_hop1_and_hop2_locks_top5_order(self):
        hop1 = [
            {"reference": f"log:c0:D1:{i}", "score": 0.10 - i * 0.01, "_internal_text": f"hop1 #{i}"}
            for i in range(1, 7)
        ]
        hop2 = [
            {"reference": "log:c0:D1:6", "score": 0.90, "_internal_text": "hop1 #6 boosted"},
            {"reference": "log:c0:D9:1", "score": 0.80, "_internal_text": "hop2 novel"},
        ]
        merged = fuse_hop1_and_hop2(hop1, hop2, limit=8)
        self.assertEqual(
            [m["reference"] for m in merged[:5]],
            [f"log:c0:D1:{i}" for i in range(1, 6)],
        )
        self.assertEqual(merged[5]["reference"], "log:c0:D9:1")
        self.assertEqual(merged[6]["reference"], "log:c0:D1:6")
        self.assertTrue(merged[6].get("hop2_resonance"))


if __name__ == "__main__":
    unittest.main()
