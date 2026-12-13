"""P1-86 Phase 3: binary artifact storage tests (synthetic data only)."""
import json
import math
import struct
import tempfile
import unittest
from pathlib import Path

import semantic_recall
import semantic_store


def make_artifact(dimensions=3):
    records = [
        {"record_ids": ["pet"], "recorded_at": "2026-12-01", "certainty": "explicit",
         "vector": [1.0, 0.0, 0.0]},
        {"record_ids": ["ledger"], "recorded_at": "2026-12-02", "certainty": "explicit",
         "vector": [0.0, -1.0, 0.0]},
        {"record_ids": ["odd", "odd-alias"], "recorded_at": "2026-12-03",
         "certainty": "uncertain", "vector": [1 / 3, math.pi / 7, -0.000001]},
    ]
    return {"schema_version": semantic_recall.SCHEMA,
            "model_fingerprint": "model-test",
            "source_sha256": "a" * 64,
            "source_digest": "b" * 64,
            "source_map": {"pet": "h1", "ledger": "h2", "odd": "h3"},
            "dimensions": dimensions,
            "records": records}


def fake_embed(texts):
    values = []
    for text in texts:
        if "宠物牙齿" in text or "猫咪口腔" in text:
            values.append([3.0, 0.0, 0.0])
        elif "合同台账" in text:
            values.append([0.0, 4.0, 0.0])
        else:
            values.append([0.0, 0.0, 5.0])
    return values


class BinaryStoreTests(unittest.TestCase):
    def test_roundtrip_preserves_float32_bits(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            report = semantic_store.write_binary(make_artifact(), artifact_file)
            meta_path, data_path = semantic_store.paths(artifact_file)
            self.assertTrue(meta_path.is_file())
            self.assertTrue(data_path.is_file())
            self.assertEqual(report["bytes"], 3 * 3 * 4)
            self.assertGreater(report["meta_bytes"], 0)

            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(loaded["_format"], "binary")
            self.assertEqual(loaded["dimensions"], 3)
            self.assertEqual([r["record_ids"] for r in loaded["records"]],
                             [["pet"], ["ledger"], ["odd", "odd-alias"]])
            for original, row in zip(make_artifact()["records"], loaded["records"]):
                expected = b"".join(struct.pack("<f", float(x)) for x in original["vector"])
                actual = b"".join(struct.pack("<f", float(x)) for x in
                                  semantic_store.artifact_vector(loaded, row))
                self.assertEqual(expected, actual)

    def test_legacy_json_still_readable(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            artifact_file.write_text(json.dumps(make_artifact()), encoding="utf-8")
            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(loaded["_format"], "json")
            self.assertEqual(loaded["records"][0]["vector"], [1.0, 0.0, 0.0])

    def test_missing_artifact_raises_for_bm25_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                semantic_store.load_artifact(Path(tmp) / "semantic_recall.json")

    def test_corrupt_binary_falls_back_to_legacy_then_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            semantic_store.write_binary(make_artifact(), artifact_file)
            meta_path, data_path = semantic_store.paths(artifact_file)
            data_path.write_bytes(data_path.read_bytes()[:-4])

            # 没有旧 JSON 时，坏二进制必须报不可用，交给上层降级 BM25。
            with self.assertRaises(ValueError):
                semantic_store.load_artifact(artifact_file)

            # 有旧 JSON 时优先用完整的 JSON，而不是半截二进制。
            artifact_file.write_text(json.dumps(make_artifact()), encoding="utf-8")
            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(loaded["_format"], "json")
            self.assertEqual(len(loaded["records"]), 3)

    def test_corrupt_meta_falls_back_to_legacy(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            semantic_store.write_binary(make_artifact(), artifact_file)
            meta_path, _ = semantic_store.paths(artifact_file)
            meta_path.write_text("{broken", encoding="utf-8")
            artifact_file.write_text(json.dumps(make_artifact()), encoding="utf-8")
            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(loaded["_format"], "json")

    def test_put_vector_updates_one_record_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            semantic_store.write_binary(make_artifact(), artifact_file)
            _, data_path = semantic_store.paths(artifact_file)
            before_size = data_path.stat().st_size

            report = semantic_store.put_vector(
                artifact_file, ["ledger"], [0.0, 0.0, 1.0],
                content_hash="h2-new")
            self.assertEqual(report["state"], "updated")
            self.assertEqual(report["slot"], 1)
            self.assertEqual(report["count"], 3)
            self.assertEqual(data_path.stat().st_size, before_size)

            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(list(semantic_store.artifact_vector(loaded, loaded["records"][1])),
                             [0.0, 0.0, 1.0])
            self.assertEqual(loaded["source_map"]["ledger"], "h2-new")
            self.assertEqual(loaded["records"][1]["certainty"], "explicit")

    def test_put_vector_appends_one_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            semantic_store.write_binary(make_artifact(), artifact_file)
            _, data_path = semantic_store.paths(artifact_file)
            before_size = data_path.stat().st_size

            report = semantic_store.put_vector(
                artifact_file, ["new"], [0.0, 1.0, 0.0], recorded_at="2026-12-07",
                certainty="explicit", content_hash="h4")
            self.assertEqual(report["state"], "appended")
            self.assertEqual(report["count"], 4)
            self.assertEqual(data_path.stat().st_size, before_size + 3 * 4)

            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(len(loaded["records"]), 4)
            self.assertEqual(loaded["records"][-1]["record_ids"], ["new"])
            self.assertEqual(list(semantic_store.artifact_vector(loaded, loaded["records"][-1])),
                             [0.0, 1.0, 0.0])

    def test_search_reads_binary_artifact(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            artifact_file = root / "memory/merged/semantic_recall.json"
            source = {"active": [
                {"record_ids": ["pet"], "content": "此前讨论宠物牙齿护理",
                 "certainty": "explicit", "last_recorded_at": "2026-10-25"},
                {"record_ids": ["ledger"], "content": "合同台账登记更新",
                 "certainty": "explicit", "last_recorded_at": "2026-10-26"}]}
            raw = json.dumps(source, ensure_ascii=False).encode("utf-8")
            artifact = semantic_recall.build(source, raw, fake_embed, "model-test")
            semantic_store.write_binary(artifact, artifact_file)
            loaded = semantic_store.load_artifact(artifact_file)
            hits = semantic_recall.search(loaded, raw, fake_embed,
                                          "model-test", "猫咪口腔")
            self.assertEqual(hits[0]["record_ids"], ["pet"])
            self.assertEqual(hits[0]["similarity"], 1.0)

    def test_build_incremental_reuses_binary_vectors(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "memory/merged/semantic_recall.json"
            source = {"active": [
                {"record_ids": ["pet"], "content": "此前讨论宠物牙齿护理",
                 "certainty": "explicit", "last_recorded_at": "2026-10-25"},
                {"record_ids": ["ledger"], "content": "合同台账登记更新",
                 "certainty": "explicit", "last_recorded_at": "2026-10-26"}]}
            raw = json.dumps(source, ensure_ascii=False).encode("utf-8")
            first = semantic_recall.build(source, raw, fake_embed, "model-test")
            semantic_store.write_binary(first, artifact_file)
            previous = semantic_store.load_artifact(artifact_file)

            grown = {"active": source["active"] + [
                {"record_ids": ["new"], "content": "新增记录",
                 "certainty": "explicit", "last_recorded_at": "2026-12-07"}]}
            grown_raw = json.dumps(grown, ensure_ascii=False).encode("utf-8")
            calls = []

            def counting(texts):
                calls.append(list(texts))
                return fake_embed(texts)

            artifact, stats = semantic_recall.build_incremental(
                grown, grown_raw, counting, "model-test", previous)
            self.assertEqual(stats, {"reused": 2, "embedded": 1, "total": 3})
            self.assertEqual(calls, [["新增记录"]])

    def test_migrate_keeps_original_json_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            original = json.dumps(make_artifact(), ensure_ascii=False).encode("utf-8")
            artifact_file.write_bytes(original)

            report = semantic_store.migrate(artifact_file)
            self.assertEqual(report["state"], "migrated")
            self.assertTrue(report["float32_bits_equal"])
            self.assertFalse(artifact_file.exists())
            backup = Path(report["backup"])
            self.assertTrue(backup.is_file())
            self.assertEqual(backup.read_bytes(), original)

            loaded = semantic_store.load_artifact(artifact_file)
            self.assertEqual(loaded["_format"], "binary")
            self.assertEqual(len(loaded["records"]), 3)

    def test_second_migration_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            artifact_file.write_text(json.dumps(make_artifact()), encoding="utf-8")
            semantic_store.migrate(artifact_file)
            artifact_file.write_text(json.dumps(make_artifact()), encoding="utf-8")
            with self.assertRaises(ValueError):
                semantic_store.migrate(artifact_file)

    def test_bad_vectors_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact_file = Path(tmp) / "semantic_recall.json"
            bad = make_artifact()
            bad["records"][0]["vector"] = [math.nan, 0.0, 0.0]
            with self.assertRaises(ValueError):
                semantic_store.write_binary(bad, artifact_file)
            bad = make_artifact()
            bad["records"][0]["vector"] = [1.0, 0.0]
            with self.assertRaises(ValueError):
                semantic_store.write_binary(bad, artifact_file)


if __name__ == "__main__":
    unittest.main()
