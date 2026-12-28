import unittest
from argent.lantern.core.hybrid_rrf import (
    analyze_query_intent,
    build_contextual_header,
    classify_authority_tier,
    extract_strong_entities,
    fuse_cross_provider_rrf,
)


class TestLanternHybridRRF(unittest.TestCase):
    def test_automatic_digest_authority_is_derived_even_in_events(self):
        for ref, provider, record_id, kind in (
            ("events:sv-digest-batch-20000101T0000-0123456789abcdef-1", "events", "", "episode"),
            ("events:dsh-digest-batch-old", "events", "", "decision"),
            ("", "events", "sv-digest-batch-new", "event"),
        ):
            with self.subTest(ref=ref, record_id=record_id):
                p = classify_authority_tier({
                    "reference": ref, "provider": provider, "record_id": record_id, "type": kind,
                })
                self.assertEqual(p["tier"], "L4_DERIVED_SUMMARY")
                self.assertEqual(p["authority_rank"], 4)

        for item, expected in (
            ({"reference": "events:confirmed-episode", "provider": "events", "type": "episode"}, "L2_CONFIRMED_EVENT"),
            ({"reference": "log:sv-digest-batch-raw", "provider": "raw", "type": "raw"}, "L1_PRIMARY_RAW"),
            ({"reference": "dejavu:card", "provider": "dejavu"}, "L3_BELIEF_CARD"),
            ({"reference": "m2_runtime:episode", "provider": "m2_runtime"}, "L4_DERIVED_SUMMARY"),
        ):
            with self.subTest(item=item):
                self.assertEqual(classify_authority_tier(item)["tier"], expected)

    def test_automatic_digest_fusion_envelope_remains_derived(self):
        ref = "events:sv-digest-batch-test"
        result = fuse_cross_provider_rrf({
            "events": [{"reference": ref, "provider": "events", "type": "episode",
                        "title": "记忆恢复", "score": 0.03}],
        }, "记忆恢复", limit=3)
        item = next(r for r in result["results"] if r["reference"] == ref)
        self.assertEqual(item["provenance"]["tier"], "L4_DERIVED_SUMMARY")

    def test_bug2_events_vs_m2_scale_mismatch_fixed(self):
        query = "VOLITION health-source-migrated health.json blocked"
        buckets = {
            "events": [
                {
                    "reference": "events:demo-volition-health-source-migrated-and-blocked-archived",
                    "provider": "events",
                    "record_id": "demo-volition-health-source-migrated-and-blocked-archived",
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
            "events:demo-volition-health-source-migrated-and-blocked-archived",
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
        # Synthetic CI intentionally does not carry the host's private policy.
        # Exercise both default and per-call stop sets without importing it.
        from unittest.mock import patch
        with patch("argent.lantern.core.hybrid_rrf.HIGH_DF_STOP_SET", frozenset({
            "argent-memory-mcp", "argent-host",
        })):
            ents = extract_strong_entities(
                "检查 argent-memory-mcp 和 argent-host 里 DemoKernel 在 port:7310 的 custom-token",
                opts={"highDfStopSet": ["custom-token"]},
            )
        self.assertNotIn("id:argent-memory-mcp", ents)
        self.assertNotIn("id:argent-host", ents)
        self.assertNotIn("id:custom-token", ents)
        self.assertIn("sym:demokernel", ents)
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
        from argent.lantern.core.hybrid_rrf import build_contextual_header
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


    def test_slot_promotion_chain_order_and_cross_scope_guard(self):
        from argent.lantern.core.hybrid_rrf import recheck_supersession_post_rerank
        # Old fact dominates 2 channels at Rank #1 + Strong Entity; bystanders sit at Rank #2..#4; new fact is buried at Rank #12 in 1 channel
        events_list = [
            {"reference": "events:v1-old", "provider": "events", "type": "decision", "recorded_at": "2026-08-01", "title": "旧配置 port:7100"},
            *[{"reference": f"events:bystander-{i}", "provider": "events", "type": "episode", "recorded_at": "2026-10-01", "title": f"无关日常讨论 {i}"} for i in range(8)],
            {"reference": "events:v2-mid", "provider": "events", "type": "decision", "recorded_at": "2026-10-15", "title": "过渡配置 7200"},
            {"reference": "events:v3-new", "provider": "events", "type": "decision", "recorded_at": "2026-12-10", "title": "最新配置已迁往 7300"},
        ]
        m2_list = [
            {"reference": "events:v1-old", "provider": "m2_runtime", "title": "旧配置 port:7100"},
        ]
        rules = [
            {"old_ref": "events:v1-old", "new_ref": "events:v2-mid", "valid_until": "2026-10-15"},
            {"old_ref": "events:v2-mid", "new_ref": "events:v3-new", "valid_until": "2026-12-10"},
            {"old_ref": "events:priv-protected-scope", "new_ref": "events:pub-group-item", "valid_until": "2026-12-15", "scope": "public:qq_group:999"},
        ]
        events_list.insert(1, {
            "reference": "events:priv-protected-scope",
            "provider": "events",
            "type": "decision",
            "scope": "private_owner",
            "recorded_at": "2026-09-01",
            "title": "私聊专属配置不受公开群规则跨房间覆盖",
        })
        out = fuse_cross_provider_rrf({"events": events_list, "m2_runtime": m2_list}, "旧配置 port:7100 改哪了", limit=15, supersede_rules=rules)
        refs = [r["reference"] for r in out["results"]]
        self.assertEqual(refs[0], "events:v3-new")
        self.assertTrue(out["results"][0].get("slot_promoted"))
        self.assertLess(refs.index("events:v3-new"), refs.index("events:v2-mid"))
        self.assertLess(refs.index("events:v2-mid"), refs.index("events:v1-old"))
        priv_hit = next(r for r in out["results"] if r["reference"] == "events:priv-protected-scope")
        self.assertEqual(priv_hit["provenance"]["lifecycle_status"], "active")

        # Post-rerank low-score new_ref promotion over high-score bystander
        ce_items = [
            {"reference": "events:v1-old", "rerank_score": 0.96, "score": 0.96},
            {"reference": "events:bystander-0", "rerank_score": 0.65, "score": 0.65},
            {"reference": "events:v3-new", "rerank_score": 0.18, "score": 0.18},
        ]
        ce_out = recheck_supersession_post_rerank(ce_items, [{"old_ref": "events:v1-old", "new_ref": "events:v3-new", "valid_until": "2026-12-10"}])
        self.assertEqual(ce_out[0]["reference"], "events:v3-new")

        # public:* rule must NOT supersede an item with no explicit scope
        from argent.lantern.core.hybrid_rrf import normalize_supersede_scope_bucket
        self.assertEqual(normalize_supersede_scope_bucket("private"), "private_owner")
        pub_out = fuse_cross_provider_rrf(
            {"events": [{"reference": "events:no-scope-item", "title": "无 scope 记录", "recorded_at": "2026-10-01"}]},
            "无 scope 记录",
            limit=5,
            supersede_rules=[{"old_ref": "events:no-scope-item", "new_ref": "events:pub-888", "valid_until": "2026-12-15", "audience": "public:qq_group:888"}],
        )
        self.assertEqual(pub_out["results"][0]["provenance"]["lifecycle_status"], "active")

    def test_pack_tail_with_edge_pairs_golden_math_and_guards(self):
        from argent.lantern.core.hybrid_rrf import pack_tail_with_edge_pairs

        items = [
            {"reference": "top:1", "score": 1.0, "supersede_depth": 0, "scope": "private_owner", "title": "锚点一 Alpha"},
            {"reference": "top:2", "score": 0.95, "supersede_depth": 0, "scope": "private_owner", "title": "锚点二 Beta"},
            {"reference": "top:3", "score": 0.92, "supersede_depth": 0, "scope": "private_owner", "title": "锚点三 Gamma"},
            {"reference": "top:4", "score": 0.90, "supersede_depth": 0, "scope": "private_owner", "title": "锚点四 Delta"},
            {"reference": "single:085", "score": 0.85, "supersede_depth": 0, "scope": "private_owner", "title": "孤立高分条 Epsilon"},
            {"reference": "pair:A", "score": 0.81, "supersede_depth": 0, "scope": "private_owner", "title": "相连前句 Zeta"},
            {"reference": "pair:B", "score": 0.64, "supersede_depth": 0, "scope": "private_owner", "title": "相连后句 Eta"},
            {"reference": "cross:pub", "score": 0.88, "supersede_depth": 0, "scope": "public:qq_group:888", "title": "跨房间禁配"},
            {"reference": "sup:old", "score": 0.89, "supersede_depth": 1, "scope": "private_owner", "title": "已废止禁配"},
        ]
        pair_edges = [
            {"from": "pair:A", "to": "pair:B", "kind": "adjacent", "weight": 1.0},
            {"from": "pair:A", "to": "cross:pub", "kind": "adjacent", "weight": 1.0},
            {"from": "pair:A", "to": "sup:old", "kind": "adjacent", "weight": 1.0},
        ]
        packed, links = pack_tail_with_edge_pairs(items, limit=6, pair_edges=pair_edges)
        refs = [r["reference"] for r in packed]
        self.assertEqual(refs, ["top:1", "top:2", "top:3", "top:4", "pair:A", "pair:B"])
        self.assertTrue(any(l["from"] == "pair:A" and l["to"] == "pair:B" and l["won"] for l in links))
        self.assertFalse(any(l["to"] in ("cross:pub", "sup:old") for l in links))

        locked, _ = pack_tail_with_edge_pairs(items, limit=5, pair_edges=pair_edges)
        self.assertEqual([r["reference"] for r in locked], ["top:1", "top:2", "top:3", "top:4", "single:085"])

    def test_monotonic_ppr_bridge_and_authority_floor(self):
        from argent.lantern.core.hybrid_rrf import fuse_cross_provider_rrf

        ppr_row = {"reference": "events:ppr_bridge_1", "title": "二跳桥接节点", "score": 0.18}
        vec_fillers = [
            {"reference": f"m2:filler:{i}", "title": f"无关填充 {i}", "score": 0.5 - i * 0.01}
            for i in range(17)
        ]

        single_res = fuse_cross_provider_rrf(
            {"ppr": [ppr_row]},
            query="测试二跳桥接单调性",
            limit=5,
        )
        dual_res = fuse_cross_provider_rrf(
            {"ppr": [ppr_row], "vector": [*vec_fillers, {"reference": "events:ppr_bridge_1", "title": "二跳桥接节点", "score": 0.25}]},
            query="测试二跳桥接单调性",
            limit=5,
        )

        s_item = next(r for r in single_res["results"] if r["reference"] == "events:ppr_bridge_1")
        d_item = next(r for r in dual_res["results"] if r["reference"] == "events:ppr_bridge_1")
        self.assertTrue(s_item.get("ppr_bridge_normalized"))
        self.assertTrue(d_item.get("ppr_bridge_normalized"))
        self.assertGreater(d_item["score"], s_item["score"])


if __name__ == "__main__":
    unittest.main()
