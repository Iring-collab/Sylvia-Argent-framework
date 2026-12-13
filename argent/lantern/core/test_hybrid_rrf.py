import unittest
from hybrid_rrf import (
    analyze_query_intent,
    build_contextual_header,
    classify_authority_tier,
    extract_strong_entities,
    fuse_cross_provider_rrf,
)


class TestLanternHybridRRF(unittest.TestCase):
    def test_bug2_events_vs_m2_scale_mismatch_fixed(self):
        query = "VOLITION health-source-migrated health.json blocked"
        buckets = {
            "events": [
                {
                    "reference": "events:antigravity-20261210-volition-health-source-migrated-and-blocked-archived",
                    "provider": "events",
                    "record_id": "antigravity-20261210-volition-health-source-migrated-and-blocked-archived",
                    "type": "decision",
                    "score": 0.0280488,
                },
                {
                    "reference": "events:dsh-digest-batch-old",
                    "provider": "events",
                    "record_id": "dsh-digest-batch-old",
                    "type": "episode",
                    "score": 0.0261364,
                },
            ],
            "m2_runtime": [
                {
                    "reference": "m2_runtime:short_term_memory-1332",
                    "provider": "m2_runtime",
                    "record_id": "short_term_memory-1332",
                    "kind": "short_term",
                    "score": 98.27,
                },
                {
                    "reference": "m2_runtime:episode-old-180",
                    "provider": "m2_runtime",
                    "record_id": "episode-old-180",
                    "kind": "episodes",
                    "score": 74.30,
                },
            ],
        }
        out = fuse_cross_provider_rrf(buckets, query, limit=4)
        top = out["results"][0]
        self.assertEqual(
            top["reference"],
            "events:antigravity-20261210-volition-health-source-migrated-and-blocked-archived",
        )
        self.assertIn("entity_exact", top["rrf_channels"])
        self.assertEqual(top["provenance"]["tier"], "L2_CONFIRMED_EVENT")
        self.assertEqual(out["gate"]["confidence"], "high")
        self.assertEqual(out["delivery_mode"], "full")
        self.assertLess(top["score"], 0.1)

    def test_p05_authority_normalization_protects_confirmed_decision(self):
        query = "锁定声线 唯一音色"
        buckets = {
            "events": [
                {
                    "reference": "events:decision-voice-line",
                    "provider": "events",
                    "record_id": "decision-voice-line",
                    "type": "decision",
                    "title": "锁定声线唯一音色为银白清冷质感女声",
                    "score": 0.04,
                }
            ],
            "m2_runtime": [
                {
                    "reference": "m2_runtime:casual-chat-1",
                    "provider": "m2_runtime",
                    "record_id": "casual-chat-1",
                    "kind": "short_term",
                    "title": "随便聊聊锁定声线和音色",
                    "score": 55.0,
                }
            ],
        }
        out = fuse_cross_provider_rrf(buckets, query, limit=4)
        self.assertEqual(out["results"][0]["reference"], "events:decision-voice-line")
        self.assertTrue(out["results"][0].get("authority_normalized"))

    def test_p05_cascading_supersede_attenuates_old_raw_dialogue(self):
        query = "服务端口 7310 还是 7320"
        buckets = {
            "events": [
                {
                    "reference": "events:old-port-7310",
                    "provider": "events",
                    "record_id": "old-port-7310",
                    "type": "decision",
                    "recorded_at": "2026-09-01",
                    "title": "服务端口定为 port:7310",
                    "score": 0.048,
                },
                {
                    "reference": "events:new-port-7320",
                    "provider": "events",
                    "record_id": "new-port-7320",
                    "type": "decision",
                    "recorded_at": "2026-12-01",
                    "title": "服务端口迁移到 port:7320",
                    "score": 0.041,
                },
            ],
            "m2_runtime": [
                {
                    "reference": "m2_runtime:old-raw-sept",
                    "provider": "m2_runtime",
                    "record_id": "old-raw-sept",
                    "kind": "episodes",
                    "date": "2026-09-05",
                    "title": "九月聊过服务端口是 7310",
                    "score": 88.0,
                }
            ],
        }
        rules = [
            {
                "old_ref": "events:old-port-7310",
                "new_ref": "events:new-port-7320",
                "valid_until": "2026-12-01",
                "entities": ["port:7310"],
            }
        ]
        out = fuse_cross_provider_rrf(buckets, query, limit=5, supersede_rules=rules)
        self.assertEqual(out["results"][0]["reference"], "events:new-port-7320")
        old_raw = next(r for r in out["results"] if r["reference"] == "m2_runtime:old-raw-sept")
        self.assertTrue(old_raw["provenance"]["cascade_superseded"])

    def test_p05_dual_lock_abstains_on_unrelated_low_signal_hit(self):
        buckets = {
            "events": [
                {
                    "reference": "events:unrelated-1",
                    "provider": "events",
                    "record_id": "unrelated-1",
                    "type": "episode",
                    "title": "今天天气不错去公园散步",
                    "score": 0.02,
                }
            ]
        }
        out = fuse_cross_provider_rrf(buckets, "火星地产合同编号是多少", limit=5)
        self.assertEqual(out["gate"]["confidence"], "abstain")
        self.assertEqual(out["delivery_mode"], "none")

    def test_negation_triggers_ambiguous_hint_only(self):
        buckets = {
            "events": [
                {
                    "reference": "events:rule-group-push",
                    "provider": "events",
                    "record_id": "rule-group-push",
                    "type": "decision",
                    "title": "群聊自动推送规则",
                    "score": 0.04,
                }
            ]
        }
        out = fuse_cross_provider_rrf(buckets, "不要自动推送到群聊", limit=5)
        self.assertEqual(out["gate"]["confidence"], "ambiguous")
        self.assertEqual(out["delivery_mode"], "hintOnly")
        self.assertTrue(out["gate"]["rerank_recommended"])

    def test_empty_returns_abstain(self):
        out = fuse_cross_provider_rrf({"events": [], "m2_runtime": []}, "完全不存在的记忆", limit=5)
        self.assertEqual(out["gate"]["confidence"], "abstain")
        self.assertEqual(out["delivery_mode"], "none")
        self.assertEqual(out["results"], [])

    def test_strong_entity_extraction_and_header(self):
        ents = extract_strong_entities("检查 src/db/echo-windows.mjs 在 v2.6.2 端口 7310 报 ECHO_WINDOW_STALE")
        self.assertIn("file:db/echo-windows.mjs", ents)
        self.assertIn("ver:v2.6.2", ents)
        self.assertIn("port:7310", ents)
        self.assertIn("err:echo_window_stale", ents)
        hdr = build_contextual_header(
            {"recorded_at": "2026-12-10T21:00:00+08:00", "provider": "events", "type": "decision", "topic": "RRF融合"},
            "改成 7320",
        )
        self.assertEqual(hdr, "[2026-12-10 | src:events | type:decision | topic:RRF融合] 改成 7320")

    def test_high_df_project_stop_entities_filtered(self):
        ents = extract_strong_entities(
            "检查 argent-memory-mcp 和 argent-host 里 ArgentKernel 在 port:7310 的 custom-token",
            opts={"highDfStopSet": ["custom-token"]},
        )
        self.assertNotIn("id:argent-memory-mcp", ents)
        self.assertNotIn("id:argent-host", ents)
        self.assertNotIn("id:custom-token", ents)
        self.assertIn("sym:argentkernel", ents)
        self.assertIn("port:7310", ents)

    def test_zero_source_session_collateral_and_companion_protection_with_warning(self):
        query = "port:7310 约定"
        buckets = {
            "events": [
                {
                    "reference": "events:old-port-7310",
                    "provider": "events",
                    "record_id": "old-port-7310",
                    "type": "decision",
                    "recorded_at": "2026-09-01",
                    "title": "session-alpha 服务端口 port:7310",
                    "score": 0.045,
                },
                {
                    "reference": "events:new-port-7320",
                    "provider": "events",
                    "record_id": "new-port-7320",
                    "type": "decision",
                    "recorded_at": "2026-12-01",
                    "title": "服务端口迁移到 port:7320",
                    "score": 0.041,
                },
                {
                    "reference": "events:same-session-promise",
                    "provider": "events",
                    "record_id": "same-session-promise",
                    "type": "promise",
                    "mutability": "append_only",
                    "recorded_at": "2026-09-01",
                    "title": "session-alpha 共同约定永远在一起 port:7310",
                    "score": 0.040,
                },
                {
                    "reference": "events:same-session-other-topic",
                    "provider": "events",
                    "record_id": "same-session-other-topic",
                    "type": "episode",
                    "recorded_at": "2026-09-01",
                    "title": "session-alpha 晚饭吃了抹茶蛋糕",
                    "score": 0.039,
                },
            ]
        }
        rules = [
            {
                "old_ref": "events:old-port-7310",
                "new_ref": "events:new-port-7320",
                "valid_until": "2026-12-01",
                "entities": ["port:7310"],
                "source_session": "session-alpha",
            }
        ]
        out = fuse_cross_provider_rrf(buckets, query, limit=6, supersede_rules=rules)
        by_ref = {r["reference"]: r for r in out["results"]}
        self.assertEqual(by_ref["events:old-port-7310"]["provenance"]["lifecycle_status"], "superseded")
        self.assertIn("已废弃旧约束", by_ref["events:old-port-7310"].get("counterfactual_warning", ""))
        self.assertFalse(by_ref["events:same-session-promise"]["provenance"]["cascade_superseded"])
        self.assertFalse(by_ref["events:same-session-other-topic"]["provenance"]["cascade_superseded"])

    def test_wave2_zscore_oov_dual_lock_and_normative_negative_routing(self):
        from hybrid_rrf import build_contextual_header
        self.assertEqual(build_contextual_header({"recorded_at": "2026-12-13", "provider": "events"}, "纯正文内容", for_embedding=True), "纯正文内容")

        buckets = {
            "events": [
                {
                    "reference": "events:rule-private-only",
                    "provider": "events",
                    "type": "standing_rule",
                    "not_applicable_when": ["群聊", "公开通道"],
                    "title": "私聊专属规则：群聊中不适用",
                    "score": 0.05,
                },
                {
                    "reference": "events:rule-group-ok",
                    "provider": "events",
                    "type": "standing_rule",
                    "not_applicable_when": ["单机离线"],
                    "title": "群聊通道规则：输出脱敏摘要",
                    "score": 0.04,
                },
            ]
        }
        out = fuse_cross_provider_rrf(buckets, "群聊通道规则怎么执行", limit=4)
        self.assertEqual(out["results"][0]["reference"], "events:rule-group-ok")
        by_ref = {r["reference"]: r for r in out["results"]}
        self.assertTrue(by_ref["events:rule-private-only"].get("not_applicable_routed"))

        # OOV dual lock abstain
        oov_out = fuse_cross_provider_rrf(
            {"m2_runtime": [{"reference": "m2:1", "title": "普通日常对话", "z_score": 1.9, "score": 0.03}]},
            "量子纠缠 quinton_flux 怎么配置",
            term_df_map={"量子": 1, "纠缠": 1, "quinton_flux": 0},
            corpus_doc_count=1000,
        )
        self.assertEqual(oov_out["gate"]["confidence"], "abstain")
        self.assertEqual(oov_out["gate"]["gate_reason"], "crag_oov_dual_lock_abstain")


if __name__ == "__main__":
    unittest.main()
