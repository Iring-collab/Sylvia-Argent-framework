"""Synthetic semantic adapter tests; no user data or real models loaded."""
import contextlib
import io
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import semantic_recall
import semantic_store


def fake_embed(texts):
    values = []
    for text in texts:
        if "宠物牙齿" in text or "猫咪口腔" in text:
            values.append([3.0, 0.0, 0.0])
        elif "合同台账" in text or "协议编号登记" in text:
            values.append([0.0, 4.0, 0.0])
        else:
            values.append([0.0, 0.0, 5.0])
    return values


def counting_embed(inner=None):
    """记录每次调用收到的文本，用来断言只对增量部分做 embedding。"""
    calls = []

    def encode(texts):
        calls.append(list(texts))
        return (inner or fake_embed)(list(texts))

    encode.calls = calls
    return encode


def grown_source(extra=1):
    idx, raw = source()
    for i in range(extra):
        idx["active"].append({"record_ids": [f"added{i}"],
                              "content": f"新增记录：合同台账补充{i}",
                              "certainty": "explicit",
                              "last_recorded_at": "2026-12-06"})
    return idx, json.dumps(idx, ensure_ascii=False).encode("utf-8")


def source():
    idx = {"active": [
        {"record_ids": ["pet"], "content": "此前讨论宠物牙齿护理",
         "certainty": "explicit", "last_recorded_at": "2026-10-25"},
        {"record_ids": ["ledger"], "content": "合同台账登记更新",
         "certainty": "explicit", "last_recorded_at": "2026-10-26"},
        {"record_ids": ["other"], "content": "一次无关会议",
         "certainty": "explicit", "last_recorded_at": "2026-10-27"}]}
    raw = json.dumps(idx, ensure_ascii=False).encode("utf-8")
    return idx, raw


class OfflineSemanticTests(unittest.TestCase):
    def test_nonlexical_paraphrase_resolved_to_pointer_only(self):
        idx, raw = source()
        artifact = semantic_recall.build(idx, raw, fake_embed, "model-test")
        hits = semantic_recall.search(artifact, raw, fake_embed,
                                      "model-test", "猫咪口腔")
        self.assertEqual(hits[0]["record_ids"], ["pet"])
        self.assertNotIn("content", str(hits))
        self.assertEqual(hits[0]["similarity"], 1.0)
        self.assertEqual(len(hits), 1)

    def test_serialization_noise_is_not_staleness(self):
        # 2026-12-01：合并每 8 分钟重写一次 index.json，序列化层面的差异
        # （空白、键序）不该让索引失效，否则命令行查询长期不可用。
        idx, raw = source()
        artifact = semantic_recall.build(idx, raw, fake_embed, "model-test")
        hits = semantic_recall.search(artifact, raw + b"\n", fake_embed,
                                      "model-test", "猫咪口腔")
        self.assertEqual(hits[0]["record_ids"], ["pet"])
        reserialized = json.dumps(json.loads(raw), ensure_ascii=False, indent=2).encode()
        self.assertNotEqual(raw, reserialized)
        hits = semantic_recall.search(artifact, reserialized, fake_embed,
                                      "model-test", "猫咪口腔")
        self.assertEqual(hits[0]["record_ids"], ["pet"])

    def test_new_records_within_tolerance_reported_partial(self):
        # 允许落后：产物少收录新记录时仍可用，但必须显式标注 partial 与落后条数。
        idx, raw = source()
        artifact = semantic_recall.build(idx, raw, fake_embed, "model-test")
        grown = json.loads(raw)
        for i in range(3):
            grown["active"].append({"record_ids": [f"new{i}"], "content": f"新增记录{i}",
                                    "certainty": "explicit",
                                    "last_recorded_at": "2026-12-01"})
        grown_raw = json.dumps(grown, ensure_ascii=False).encode()
        meta = {}
        hits = semantic_recall.search(artifact, grown_raw, fake_embed,
                                      "model-test", "猫咪口腔", meta=meta)
        self.assertEqual(hits[0]["record_ids"], ["pet"])
        self.assertTrue(meta["partial"])
        self.assertEqual(meta["lagging"], 3)
        self.assertEqual(meta["indexed"], 3)
        self.assertEqual(meta["current"], 6)

    def test_lag_beyond_tolerance_rejected(self):
        idx, raw = source()
        artifact = semantic_recall.build(idx, raw, fake_embed, "model-test")
        grown = json.loads(raw)
        for i in range(semantic_recall.lag_limit(3) + 1):
            grown["active"].append({"record_ids": [f"bulk{i}"], "content": f"批量{i}",
                                    "certainty": "explicit",
                                    "last_recorded_at": "2026-12-01"})
        with self.assertRaisesRegex(ValueError, "stale"):
            semantic_recall.search(
                artifact, json.dumps(grown, ensure_ascii=False).encode(),
                fake_embed, "model-test", "猫咪口腔")

    def test_diverged_source_and_changed_model_rejected(self):
        idx, raw = source()
        artifact = semantic_recall.build(idx, raw, fake_embed, "model-test")
        # 同一条记录内容变了：向量已经对不上，属于分歧，不是落后。
        changed = json.loads(raw)
        changed["active"][0]["content"] = changed["active"][0]["content"] + "（已更新）"
        with self.assertRaisesRegex(ValueError, "diverged"):
            semantic_recall.search(
                artifact, json.dumps(changed, ensure_ascii=False).encode(),
                fake_embed, "model-test", "猫咪口腔")
        # 产物里有、现行源里没了的记录，同样是分歧。
        removed = json.loads(raw)
        removed["active"].pop()
        with self.assertRaisesRegex(ValueError, "diverged"):
            semantic_recall.search(
                artifact, json.dumps(removed, ensure_ascii=False).encode(),
                fake_embed, "model-test", "猫咪口腔")
        with self.assertRaisesRegex(ValueError, "changed"):
            semantic_recall.search(artifact, raw, fake_embed,
                                   "different-model", "猫咪口腔")

    def test_bad_embedding_fails_instead_of_fabricating_result(self):
        idx, raw = source()
        with self.assertRaises(ValueError):
            semantic_recall.build(idx, raw, lambda t: [[0.0, 0.0]] * len(t),
                                  "zero")
        with self.assertRaises(ValueError):
            semantic_recall.build(idx, raw, lambda t: [[math.nan, 0.0]] * len(t),
                                  "nan")

    def test_model_fingerprint_detects_local_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            model = folder / "config.json"
            model.write_text('{"version":1}', encoding="utf-8")
            one = semantic_recall.model_fingerprint(folder)
            model.write_text('{"version":2}', encoding="utf-8")
            self.assertNotEqual(one, semantic_recall.model_fingerprint(folder))

    def test_offline_encoder_does_not_allow_implicit_download(self):
        record = {}
        class MockModel:
            def __init__(self, name, **kw):
                record.update(kw)
                record["name"] = name
            def encode(self, texts, **kw):
                return [[1.0, 0.0] for _ in texts]
        fake = types.ModuleType("sentence_transformers")
        fake.SentenceTransformer = MockModel
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(sys.modules, {"sentence_transformers": fake}):
                with patch.dict(os.environ, {}, clear=True):
                    encoder = semantic_recall.offline_encoder(tmp)
                    self.assertEqual(encoder(["hello"]), [[1.0, 0.0]])
                    self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
                    self.assertFalse(record["trust_remote_code"])
                    self.assertTrue(record["local_files_only"])

    def test_model_not_installed_fails_with_no_network_fallback(self):
        with self.assertRaises(ValueError):
            semantic_recall.offline_encoder("/non-existent-private-model-for-test")


class IncrementalBuildTests(unittest.TestCase):
    """P1-80 W2-C.1：只对新增/变化条目 embedding，其余复用旧向量。"""

    def test_reuses_unchanged_vectors_and_embeds_only_new(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        grown, grown_raw = grown_source(1)
        embed = counting_embed()
        artifact, stats = semantic_recall.build_incremental(
            grown, grown_raw, embed, "model-test", first)
        self.assertEqual(stats, {"reused": 3, "embedded": 1, "total": 4})
        self.assertEqual(len(embed.calls), 1)
        self.assertEqual(embed.calls[0], ["新增记录：合同台账补充0"])
        self.assertEqual([r["record_ids"][0] for r in artifact["records"]],
                         ["pet", "ledger", "other", "added0"])
        # 复用是原向量本身，没有重算或重复归一。
        self.assertEqual(artifact["records"][0]["vector"],
                         first["records"][0]["vector"])

    def test_unchanged_source_embeds_nothing(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        embed = counting_embed()
        artifact, stats = semantic_recall.build_incremental(
            idx, raw, embed, "model-test", first)
        self.assertEqual(stats, {"reused": 3, "embedded": 0, "total": 3})
        self.assertEqual(embed.calls, [])
        self.assertEqual(artifact, first)

    def test_changed_content_is_reembedded_not_reused(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        changed = json.loads(raw)
        changed["active"][2]["content"] = "合同台账登记更新（改写）"
        changed_raw = json.dumps(changed, ensure_ascii=False).encode()
        embed = counting_embed()
        artifact, stats = semantic_recall.build_incremental(
            changed, changed_raw, embed, "model-test", first)
        self.assertEqual(stats, {"reused": 2, "embedded": 1, "total": 3})
        self.assertEqual(embed.calls, [["合同台账登记更新（改写）"]])
        self.assertNotEqual(artifact["records"][2]["vector"],
                            first["records"][2]["vector"])
        self.assertEqual(artifact["records"][2]["vector"], [0.0, 1.0, 0.0])

    def test_deleted_entry_drops_record_and_source_map(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        shrunk = json.loads(raw)
        shrunk["active"].pop(1)
        shrunk_raw = json.dumps(shrunk, ensure_ascii=False).encode()
        embed = counting_embed()
        artifact, stats = semantic_recall.build_incremental(
            shrunk, shrunk_raw, embed, "model-test", first)
        self.assertEqual(stats, {"reused": 2, "embedded": 0, "total": 2})
        self.assertEqual([r["record_ids"][0] for r in artifact["records"]],
                         ["pet", "other"])
        self.assertNotIn("ledger", artifact["source_map"])
        self.assertEqual(artifact["source_map"],
                         semantic_recall.source_map(shrunk_raw))

    def test_corrupt_previous_vector_is_reembedded(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        for bad in ([math.nan, 0.0, 0.0], [1.0, 0.0], "not-a-vector", [True, 0.0, 0.0]):
            previous = json.loads(json.dumps(first))
            previous["records"][0]["vector"] = bad
            embed = counting_embed()
            artifact, stats = semantic_recall.build_incremental(
                idx, raw, embed, "model-test", previous)
            self.assertEqual(stats["embedded"], 1, msg=repr(bad))
            self.assertEqual(embed.calls, [["此前讨论宠物牙齿护理"]], msg=repr(bad))
            self.assertEqual(len(artifact["records"][0]["vector"]), 3)

    def test_unusable_previous_returns_none(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        broken = [
            ("none", None),
            ("empty", {}),
            ("schema", {**first, "schema_version": semantic_recall.SCHEMA + 1}),
            ("model", {**first, "model_fingerprint": "other-model"}),
            ("dim-zero", {**first, "dimensions": 0}),
            ("dim-negative", {**first, "dimensions": -8}),
            ("dim-bool", {**first, "dimensions": True}),
            ("dim-str", {**first, "dimensions": "768"}),
            ("records", {**first, "records": "not-a-list"}),
            ("source-map", {**first, "source_map": []}),
        ]
        for label, previous in broken:
            self.assertIsNone(
                semantic_recall.build_incremental(idx, raw, fake_embed,
                                                  "model-test", previous),
                msg=label)

    def test_incremental_matches_full_build(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        grown, _ = grown_source(2)
        changed = json.loads(json.dumps(grown))
        changed["active"][1]["content"] = "合同台账登记更新（第二版）"
        changed_raw = json.dumps(changed, ensure_ascii=False).encode()
        incremental, stats = semantic_recall.build_incremental(
            changed, changed_raw, fake_embed, "model-test", first)
        full = semantic_recall.build(changed, changed_raw, fake_embed, "model-test")
        self.assertEqual(stats["embedded"], 3)  # 改写的 ledger + 2 条新增
        for key in ("schema_version", "model_fingerprint", "source_sha256",
                    "source_digest", "source_map", "dimensions"):
            self.assertEqual(incremental[key], full[key], msg=key)
        self.assertEqual([r["record_ids"] for r in incremental["records"]],
                         [r["record_ids"] for r in full["records"]])
        self.assertEqual(len(incremental["records"]), len(full["records"]))
        for left, right in zip(incremental["records"], full["records"]):
            self.assertEqual(left["recorded_at"], right["recorded_at"])
            self.assertEqual(left["certainty"], right["certainty"])
            self.assertEqual(len(left["vector"]), len(right["vector"]))
            for a, b in zip(left["vector"], right["vector"]):
                self.assertAlmostEqual(a, b, delta=1e-9)

    def test_incremental_artifact_is_immediately_fresh(self):
        idx, raw = source()
        first = semantic_recall.build(idx, raw, fake_embed, "model-test")
        grown, grown_raw = grown_source(1)
        artifact, _ = semantic_recall.build_incremental(
            grown, grown_raw, fake_embed, "model-test", first)
        self.assertEqual(semantic_recall.check_freshness(artifact, grown_raw), 0)
        meta = {}
        hits = semantic_recall.search(artifact, grown_raw, fake_embed,
                                      "model-test", "猫咪口腔", meta=meta)
        self.assertEqual(hits[0]["record_ids"], ["pet"])
        self.assertFalse(meta["partial"])
        self.assertEqual(meta["indexed"], 4)
        self.assertEqual(meta["current"], 4)


class IncrementalCliTests(unittest.TestCase):
    """CLI 层：mode/reused/embedded 上报与回退路径。"""

    def _main(self, argv):
        out = io.StringIO()
        with patch.object(sys, "argv", ["semantic_recall.py"] + argv), \
                patch.dict(os.environ, {"ARGENT_TRUSTED_PRIVATE": "1"}), \
                contextlib.redirect_stdout(out):
            code = semantic_recall.main()
        return code, json.loads(out.getvalue())

    def _run(self, root, idx, raw, extra, model_id="model-test"):
        with patch.object(semantic_recall, "read_source", return_value=(idx, raw)), \
                patch.object(semantic_recall, "model_fingerprint",
                             return_value=model_id), \
                patch.object(semantic_recall, "resolve_encoder",
                             return_value=fake_embed):
            return self._main(["--root", str(root), "--model-dir", str(root),
                               "--build"] + extra)

    def test_cli_reports_mode_and_counts(self):
        idx, raw = source()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            code, report = self._run(root, idx, raw, [])
            self.assertEqual(code, 0)
            self.assertEqual(report["mode"], "full")
            self.assertEqual(report["reused"], 0)
            self.assertEqual(report["embedded"], 3)
            self.assertNotIn("fallback_reason", report)

            grown, grown_raw = grown_source(1)
            code, report = self._run(root, grown, grown_raw, ["--incremental"])
            self.assertEqual(code, 0)
            self.assertEqual(report["mode"], "incremental")
            self.assertEqual(report["reused"], 3)
            self.assertEqual(report["embedded"], 1)
            self.assertEqual(report["records"], 4)
            self.assertEqual(report["format"], "binary")
            written = semantic_store.load_artifact(
                root / "memory/merged/semantic_recall.json")
            self.assertEqual(len(written["records"]), 4)
            self.assertEqual(written["_format"], "binary")
            # 默认不再写 72MB 级 JSON；旧 JSON 只在显式 --format json 时出现。
            self.assertFalse(
                (root / "memory/merged/semantic_recall.json").exists())

    def test_cli_falls_back_to_full_when_previous_unusable(self):
        idx, raw = source()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            artifact = root / "memory/merged/semantic_recall.json"

            # 没有旧产物：回退全量，并带上简短原因。
            code, report = self._run(root, idx, raw, ["--incremental", "--format", "json"])
            self.assertEqual(code, 0)
            self.assertEqual(report["mode"], "full")
            self.assertEqual(report["embedded"], 3)
            self.assertIn("fallback_reason", report)

            # 旧产物损坏：同样回退全量，不产出半成品。
            artifact.write_text("{not json", encoding="utf-8")
            code, report = self._run(root, idx, raw, ["--incremental", "--format", "json"])
            self.assertEqual(code, 0)
            self.assertEqual(report["mode"], "full")
            self.assertEqual(report["reused"], 0)
            self.assertIn("fallback_reason", report)

            # 模型变了：旧向量作废，必须回退全量。
            code, report = self._run(root, idx, raw, ["--incremental", "--format", "json"],
                                     model_id="other-model")
            self.assertEqual(code, 0)
            self.assertEqual(report["mode"], "full")
            self.assertIn("fallback_reason", report)
            written = json.loads(artifact.read_text(encoding="utf-8"))
            self.assertEqual(written["model_fingerprint"], "other-model")

            # 同一模型、内容未变：正常走增量。
            code, report = self._run(root, idx, raw, ["--incremental"],
                                     model_id="other-model")
            self.assertEqual(code, 0)
            self.assertEqual(report["mode"], "incremental")
            self.assertEqual(report["reused"], 3)
            self.assertEqual(report["embedded"], 0)


if __name__ == "__main__":
    unittest.main()
