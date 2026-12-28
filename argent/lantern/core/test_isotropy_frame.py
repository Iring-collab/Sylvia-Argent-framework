#!/usr/bin/env python3
"""Unit tests for LANTERN Wave 2 isotropy_frame (Python & stdlib fallback)."""

import json
import tempfile
import sys
import time
import unittest
from pathlib import Path

CORE_DIR = Path(__file__).resolve().parent
if str(CORE_DIR) not in sys.path:
    sys.path.insert(0, str(CORE_DIR))

import isotropy_frame as iso  # noqa: E402


class TestIsotropyFrame(unittest.TestCase):
    def _make_anisotropic_vectors(self, n: int = 40, dims: int = 32):
        import math
        rng = iso._mulberry32(42)
        vecs = []
        # Create a narrow cone around axis 0
        for _ in range(n):
            v = [0.85 + 0.1 * (rng() - 0.5)] + [0.15 * (rng() - 0.5) for _ in range(dims - 1)]
            norm = math.sqrt(sum(x * x for x in v))
            vecs.append([x / norm for x in v])
        return vecs

    def test_fit_and_reduce_cone_anisotropy(self):
        vecs = self._make_anisotropic_vectors(n=48, dims=32)
        frame = iso.fit_isotropy_frame(vecs, model_fingerprint="fp-test", source_digest="dig-test")
        self.assertEqual(frame["schema"], iso.SCHEMA_FRAME)
        self.assertEqual(frame["dimensions"], 32)
        self.assertGreater(frame["raw_pair_mean"], 0.90)
        self.assertLess(abs(frame["noise_mean"]), 0.25)

        rt = iso.parse_isotropy_frame(frame)
        proj0 = rt.project(vecs[0])
        self.assertEqual(len(proj0), 32)
        self.assertIsInstance(rt.z_score(0.5), float)

    def test_stdlib_fallback_parity(self):
        vecs = self._make_anisotropic_vectors(n=24, dims=16)
        frame_np = iso.fit_isotropy_frame(vecs)
        orig_np = iso.np
        try:
            iso.np = None
            frame_py = iso.fit_isotropy_frame(vecs)
            rt_py = iso.parse_isotropy_frame(frame_py)
            p_py = rt_py.project(vecs[0])
            self.assertEqual(len(p_py), 16)
        finally:
            iso.np = orig_np
        self.assertEqual(frame_np["whiten_k"], frame_py["whiten_k"])
        self.assertAlmostEqual(frame_np["raw_mean_norm"], frame_py["raw_mean_norm"], places=3)
        self.assertAlmostEqual(frame_np["noise_std"], frame_py["noise_std"], delta=0.05)

    def test_synthetic_frame_projection_latency(self):
        # Exercise the packed metadata layout without reading a user's index.
        vectors = self._make_anisotropic_vectors(n=18, dims=768)
        data = {"isotropy_frame": iso.fit_isotropy_frame(vectors, noise_pairs=96)}
        with tempfile.TemporaryDirectory() as root:
            frame_file = Path(root) / "semantic_recall.meta.json"
            frame_file.write_text(json.dumps(data), encoding="utf-8")
            rt = iso.load_isotropy_frame(frame_file)
        self.assertIsNotNone(rt)
        self.assertEqual(rt.dimensions, 768)
        self.assertEqual(len(rt.project(vectors[0])), 768)
        if iso.np is not None:
            vec = iso.np.ones(768, dtype=iso.np.float32) / (768.0 ** 0.5)
            # Warmup
            for _ in range(20):
                rt.project(vec)
            t0 = time.perf_counter()
            iters = 500
            for _ in range(iters):
                rt.project(vec)
            us_per_proj = ((time.perf_counter() - t0) * 1e6) / iters
            self.assertLess(us_per_proj, 50.0, f"projection took {us_per_proj:.2f} us")

    def test_oov_dual_lock(self):
        term_df = {
            "量子": 1,
            "纠缠": 1,
            "端口": 45,
            "服务": 250,
            "quartz": 1,
            "flux": 0,
        }
        # Missing rare terms & OOV -> triggered
        res = iso.compute_oov_dual_lock(
            "量子纠缠 quartz flux 怎么配置",
            [{"content": "今天天气真好，我们去散步吧"}],
            term_df_map=term_df,
            corpus_doc_count=1000,
            top1_z_score=2.1,
        )
        self.assertTrue(res["triggered"])

        # High rerank score exempts OOV abstain
        res_exempt = iso.compute_oov_dual_lock(
            "量子纠缠 quartz flux 怎么配置",
            [{"content": "今天天气真好"}],
            term_df_map=term_df,
            corpus_doc_count=1000,
            top1_z_score=2.1,
            top1_rerank_score=0.85,
        )
        self.assertFalse(res_exempt["triggered"])


if __name__ == "__main__":
    unittest.main()
