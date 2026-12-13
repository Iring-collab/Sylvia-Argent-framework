import json
from pathlib import Path
import tempfile
import unittest

import merge


def add_record(root, record_id, content, *, record_type="long_term_preference", status="active",
               certainty="explicit", source=None, supersedes=None, context=None):
    folder = root / "memory" / "events"
    folder.mkdir(parents=True, exist_ok=True)
    record = {
        "record_id": record_id,
        "occurred_at": "2026-10-28",
        "recorded_at": "2026-10-28",
        "type": record_type,
        "source": source or ["test chat"],
        "certainty": certainty,
        "status": status,
        "content": content,
    }
    if supersedes is not None:
        record["supersedes"] = supersedes
    if context is not None:
        record["context"] = context
    (folder / (record_id + ".json")).write_text(
        json.dumps(record, ensure_ascii=False), encoding="utf-8")


class MergeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_exact_duplicates_merge_provenance_without_editing_sources(self):
        add_record(self.root, "a", "自然表达   简体中文", source=["chat A"], context="context A")
        add_record(self.root, "b", "自然表达\n简体中文", source=["chat B"], context="context B")
        before = {p.name: p.read_bytes() for p in (self.root / "memory/events").glob("*.json")}
        index = merge.build_index(self.root)
        self.assertEqual(len(index["active"]), 1)
        self.assertEqual(index["active"][0]["record_ids"], ["a", "b"])
        self.assertEqual(index["active"][0]["sources"], ["chat A", "chat B"])
        result = merge.materialize(self.root)
        self.assertEqual(result["records"], 2)
        after = {p.name: p.read_bytes() for p in (self.root / "memory/events").glob("*.json")}
        self.assertEqual(before, after)
        self.assertTrue((self.root / "memory/merged/index.md").is_file())

    def test_explicit_supersession_moves_old_record_to_history(self):
        add_record(self.root, "old", "旧偏好")
        add_record(self.root, "new", "修正后的偏好", supersedes=["old"])
        index = merge.build_index(self.root)
        self.assertEqual([item["record_ids"] for item in index["active"]], [["new"]])
        self.assertEqual([item["record_ids"] for item in index["history"]], [["old"]])
        self.assertEqual(index["review"]["unresolved_supersedes"], [])
        self.assertEqual(index["effective_record_status"],
                         {"new": "active", "old": "superseded"})
        self.assertEqual(index["revision_flags_by_id"], {})

    def test_different_content_remains_separate_without_explicit_relation(self):
        add_record(self.root, "a", "喜欢简短回答")
        add_record(self.root, "b", "喜欢详细解释")
        index = merge.build_index(self.root)
        self.assertEqual(len(index["active"]), 2)
        self.assertEqual(index["review"]["supersession_forks"], [])

    def test_missing_supersession_target_is_reported(self):
        add_record(self.root, "new", "新条目", supersedes=["missing"])
        index = merge.build_index(self.root)
        self.assertEqual(index["review"]["unresolved_supersedes"], [
            {"record_id": "new", "target": "missing", "reason": "missing_record"}])
        self.assertEqual(index["effective_record_status"]["new"], "active")
        self.assertEqual(index["revision_flags_by_id"]["new"], ["missing_record"])

    def test_voided_edge_stays_auditable_but_cannot_create_a_cycle(self):
        add_record(self.root, "a", "First", supersedes=["b", "missing"])
        add_record(self.root, "b", "Second", supersedes=["a"])
        (self.root / "memory/supersession_adjudications.json").write_text(json.dumps({
            "schema_version": 1, "void_supersessions": [{"from": "a", "to": "b"}],
        }), encoding="utf-8")
        index = merge.build_index(self.root)
        self.assertEqual(index["review"]["unresolved_supersedes"], [
            {"record_id": "a", "target": "missing", "reason": "missing_record"}])
        self.assertEqual(index["review"]["adjudicated_void_supersessions"], [
            {"record_id": "a", "target": "b", "reason": "supersession_voided"}])
        self.assertEqual(index["review"]["supersession_cycles"], [])
        self.assertEqual(index["effective_record_status"], {"a": "superseded", "b": "active"})
        self.assertIn("supersession_voided", index["revision_flags_by_id"]["a"])
        self.assertEqual(index["source_records"]["a"]["original"]["supersedes"], ["b", "missing"])

    def test_competing_corrections_are_reported_as_a_fork(self):
        add_record(self.root, "old", "旧条目")
        add_record(self.root, "new-a", "修正 A", supersedes=["old"])
        add_record(self.root, "new-b", "修正 B", supersedes=["old"])
        index = merge.build_index(self.root)
        self.assertEqual(index["review"]["supersession_forks"], [
            {"record_id": "old", "superseded_by": ["new-a", "new-b"]}])
        self.assertEqual(len(index["active"]), 2)
        self.assertEqual(index["effective_record_status"],
                         {"new-a": "active", "new-b": "active", "old": "superseded"})
        self.assertEqual(index["revision_flags_by_id"], {
            "old": ["competing_successors"],
            "new-a": ["competing_correction"],
            "new-b": ["competing_correction"],
        })

    def test_adjudicated_fork_leaves_the_outstanding_review_list(self):
        add_record(self.root, "old", "旧条目")
        add_record(self.root, "new-a", "修正 A", supersedes=["old"])
        add_record(self.root, "new-b", "修正 B", supersedes=["old"])
        folder = self.root / "memory"
        (folder / "supersession_adjudications.json").write_text(json.dumps({
            "schema_version": 1,
            "adjudications": [{
                "record_id": "old",
                "canonical_successor": "new-b",
                "reason": "B 更完整且时间在后",
                "ruled_by": "test",
                "decided_at": "2026-11-10T02:15:00+08:00",
            }],
        }, ensure_ascii=False), encoding="utf-8")
        index = merge.build_index(self.root)
        self.assertEqual(index["review"]["supersession_forks"], [])
        self.assertEqual(index["review"]["adjudicated_supersession_forks"], [{
            "record_id": "old",
            "superseded_by": ["new-a", "new-b"],
            "canonical_successor": "new-b",
            "reason": "B 更完整且时间在后",
            "decided_at": "2026-11-10T02:15:00+08:00",
            "ruled_by": "test",
        }])
        # The structural fact stays visible; nothing is silently rewritten.
        self.assertIn("adjudicated_supersession", index["revision_flags_by_id"]["old"])
        self.assertIn("competing_successors", index["revision_flags_by_id"]["old"])

    def test_adjudication_naming_a_non_successor_is_ignored(self):
        add_record(self.root, "old", "旧条目")
        add_record(self.root, "new-a", "修正 A", supersedes=["old"])
        add_record(self.root, "new-b", "修正 B", supersedes=["old"])
        folder = self.root / "memory"
        (folder / "supersession_adjudications.json").write_text(json.dumps({
            "schema_version": 1,
            "adjudications": [{"record_id": "old", "canonical_successor": "ghost"}],
        }, ensure_ascii=False), encoding="utf-8")
        # A stale or wrong entry must not hide a real fork.
        index = merge.build_index(self.root)
        self.assertEqual(len(index["review"]["supersession_forks"]), 1)
        self.assertEqual(index["review"]["adjudicated_supersession_forks"], [])

    def test_bootstrap_is_bounded_and_keeps_full_index(self):
        add_record(self.root, "old", "旧事件", record_type="task_state")
        add_record(self.root, "new", "较新的重要进展", record_type="task_state")
        add_record(self.root, "private", "不应在启动卡加载的关系信息",
                   record_type="relationship")
        add_record(self.root, "uncertain", "未经证实的猜测",
                   record_type="episode", certainty="uncertain")
        folder = self.root / "memory/events"
        latest = folder / "new.json"
        entry = json.loads(latest.read_text(encoding="utf-8"))
        entry["recorded_at"] = "2026-10-29"
        latest.write_text(json.dumps(entry, ensure_ascii=False), encoding="utf-8")
        index = merge.build_index(self.root)
        boot = merge.render_bootstrap(index, max_chars=450, max_records=1)
        self.assertNotIn("较新的重要进展", boot)
        self.assertNotIn("旧事件", boot)
        self.assertNotIn("关系信息", boot)
        self.assertNotIn("未经证实", boot)
        self.assertLessEqual(len(boot), 450)
        merge.materialize(self.root)
        self.assertTrue((self.root / "memory/merged/bootstrap.md").is_file())
        self.assertIn("旧事件", (self.root / "memory/merged/index.md").read_text(encoding="utf-8"))

    def test_bootstrap_excludes_superseded_and_does_not_slice_long_fact(self):
        add_record(self.root, "old", "已经被修订的旧事实", record_type="task_state")
        add_record(self.root, "new", "更新后的事实", record_type="task_state",
                   supersedes=["old"])
        add_record(self.root, "large", "长" * 3000, record_type="task_state")
        boot = merge.render_bootstrap(merge.build_index(self.root))
        self.assertNotIn("已经被修订的旧事实", boot)
        self.assertNotIn("更新后的事实", boot)
        self.assertNotIn("长" * 15, boot)
        self.assertLessEqual(len(boot), 2400)

    def test_supersession_cycle_is_reported(self):
        add_record(self.root, "a", "版本 A", supersedes=["b"])
        add_record(self.root, "b", "版本 B", supersedes=["a"])
        index = merge.build_index(self.root)
        self.assertTrue(index["review"]["supersession_cycles"])
        self.assertEqual(index["revision_flags_by_id"], {
            "a": ["revision_cycle"], "b": ["revision_cycle"]})

    def test_partial_index_keeps_healthy_event_but_flags_uncertain_history(self):
        from sync import SyncError
        add_record(self.root, "healthy", "可以恢复的正常记忆")
        (self.root / "memory/events/bad.json").write_text(
            "{not-json", encoding="utf-8")
        with self.assertRaises(SyncError):
            merge.build_index(self.root)
        partial = merge.build_index(self.root, allow_partial=True)
        self.assertEqual([row["record_ids"] for row in partial["active"]],
                         [["healthy"]])
        self.assertEqual(partial["review"]["unreadable_sources"], ["bad"])
        self.assertEqual(partial["source_files_seen"], 2)
        self.assertEqual(partial["recovery_status"],
                         "partial_unverified_supersession")
        self.assertFalse((self.root / "memory/merged/index.json").exists())
        self.assertEqual(partial["effective_record_status"], {"healthy": "active"})
        self.assertNotIn("bad", partial["effective_record_status"])
        self.assertEqual(partial["recovery_status"],
                         "partial_unverified_supersession")

    def test_partial_recovery_preview_never_creates_derived_index(self):
        add_record(self.root, "healthy", "健康的合成记忆")
        (self.root / "memory/events/bad.json").write_text("{not-json", encoding="utf-8")
        preview = merge.materialize(self.root, allow_partial=True)
        self.assertFalse(preview["materialized"])
        self.assertTrue(preview["preview_only"])
        self.assertEqual(preview["unreadable_sources"], ["bad"])
        self.assertEqual(preview["recovery_status"], "partial_unverified_supersession")
        self.assertFalse((self.root / "memory/merged").exists())
        self.assertEqual(
            sorted(p.name for p in (self.root / "memory/events").glob("*.json")),
            ["bad.json", "healthy.json"],
        )

    def test_partial_recovery_cannot_replace_existing_healthy_index(self):
        add_record(self.root, "healthy", "健康的合成记忆")
        merge.materialize(self.root)
        derived = self.root / "memory/merged"
        before = {name: (derived / name).read_bytes()
                  for name in ("index.json", "index.md", "bootstrap.md")}
        (self.root / "memory/events/bad.json").write_text("{not-json", encoding="utf-8")
        preview = merge.materialize(self.root, allow_partial=True)
        self.assertFalse(preview["materialized"])
        self.assertEqual(preview["unreadable_sources"], ["bad"])
        after = {name: (derived / name).read_bytes() for name in before}
        self.assertEqual(after, before)

    def test_partial_flag_is_preview_only_even_when_all_sources_are_valid(self):
        add_record(self.root, "healthy", "健康的合成记忆")
        preview = merge.materialize(self.root, allow_partial=True)
        self.assertTrue(preview["preview_only"])
        self.assertFalse(preview["materialized"])
        self.assertNotIn("unreadable_sources", preview)
        self.assertFalse((self.root / "memory/merged").exists())

    def test_supersession_graph_thousands_deep_no_recursion_error(self):
        edges = {"r" + str(i): {"r" + str(i + 1)}
                 for i in range(1499)}
        edges["r1499"] = {"r0"}
        cycles = merge._cycles(edges)
        self.assertEqual(len(cycles), 1)
        self.assertEqual(len(cycles[0]), 1501)
        self.assertEqual(cycles[0][0], cycles[0][-1])



if __name__ == "__main__":
    unittest.main(verbosity=2)
