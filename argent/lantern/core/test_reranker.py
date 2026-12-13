import json
import os
import socket
import tempfile
import threading
import unittest
from pathlib import Path

from reranker_client import _candidate_passage, calibrate_crag_from_sigmoid, rerank_candidates


class TestLanternRerankerClient(unittest.TestCase):
    def test_calibrate_crag_bands(self):
        low = calibrate_crag_from_sigmoid(0.18)
        self.assertEqual(low["confidence"], "abstain")
        self.assertEqual(low["delivery_mode"], "none")

        mid = calibrate_crag_from_sigmoid(0.42)
        self.assertEqual(mid["confidence"], "ambiguous")
        self.assertEqual(mid["delivery_mode"], "hintOnly")

        hi = calibrate_crag_from_sigmoid(0.84, intent={"has_negation": True})
        self.assertEqual(hi["confidence"], "high")
        self.assertEqual(hi["delivery_mode"], "full")
        self.assertEqual(hi["gate_reason"], "reranker_negation_verified")

    def test_fallback_to_rrf_when_socket_missing(self):
        cands = [
            {"reference": "events:a", "title": "alpha", "score": 0.03, "rrf_rank": 1},
            {"reference": "events:b", "title": "beta", "score": 0.02, "rrf_rank": 2},
        ]
        res = rerank_candidates("test", cands, socket_path="/tmp/nonexistent-lantern-rerank.sock", timeout_s=0.1)
        self.assertFalse(res["reranked"])
        self.assertTrue(res["reason"].startswith("fallback_rrf:"))
        self.assertEqual([r["reference"] for r in res["results"]], ["events:a", "events:b"])

    def test_unix_socket_roundtrip_reorders_and_calibrates_gate(self):
        with tempfile.TemporaryDirectory() as td:
            sock_path = str(Path(td) / "rerank.sock")
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(sock_path)
            srv.listen(1)

            def serve_once():
                conn, _ = srv.accept()
                with conn:
                    raw = conn.recv(65536).decode("utf-8")
                    req = json.loads(raw.strip())
                    # Score passage 2 higher than passage 1
                    assert len(req["passages"]) == 2
                    resp = {"ok": True, "scores": [0.19, 0.89], "logits": [-2.1, 3.1], "elapsed_ms": 12.3}
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                srv.close()

            t = threading.Thread(target=serve_once, daemon=True)
            t.start()

            cands = [
                {"reference": "events:allow", "title": "允许自动推送到群聊", "score": 0.03, "rrf_rank": 1},
                {"reference": "events:forbid", "title": "禁止自动推送到群聊", "score": 0.025, "rrf_rank": 2},
            ]
            res = rerank_candidates(
                "不要自动推送到群聊",
                cands,
                intent={"has_negation": True},
                socket_path=sock_path,
                timeout_s=1.0,
            )
            t.join(timeout=2.0)

            self.assertTrue(res["reranked"])
            self.assertEqual(res["results"][0]["reference"], "events:forbid")
            self.assertEqual(res["results"][0]["rerank_rank"], 1)
            self.assertEqual(res["gate"]["confidence"], "high")
            self.assertEqual(res["gate"]["gate_reason"], "reranker_negation_verified")

    def test_candidate_passage_prioritizes_internal_text_and_dedups(self):
        item = {
            "title": "标题A",
            "_internal_text": "进程内正文摘要",
            "snippet": "标题A",
            "summary": "摘要B",
            "record_id": "rec-1",
        }
        passage = _candidate_passage(item)
        self.assertEqual(passage, "标题A | 进程内正文摘要 | 摘要B | rec-1")

    def test_build_dual_segment_passage_head210_plus_best350(self):
        from reranker_client import build_dual_segment_passage
        head = "首段结论：主服务运行在端口7310。" + ("甲" * 200)
        mid = "乙" * 300
        hit = "关键细节：这里记录了 QUINTON_PRISM 校准参数与恢复步骤。" + ("丙" * 320)
        tail = "丁" * 200
        item = {
            "date": "2026-12-13",
            "type": "decision",
            "title": "校准记录",
            "content": head + mid + hit + tail,
        }
        passage = build_dual_segment_passage(item, "QUINTON_PRISM 校准参数")
        self.assertTrue(passage.startswith("[2026-12-13 | decision | 校准记录] "))
        self.assertIn("首段结论：主服务运行在端口7310。", passage)
        self.assertIn(" … ", passage)
        self.assertIn("QUINTON_PRISM", passage)


if __name__ == "__main__":
    unittest.main()
