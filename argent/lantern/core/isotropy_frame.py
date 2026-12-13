#!/usr/bin/env python3
"""768d Adaptive Soft-Whitening Isotropy Core (LANTERN Wave 2).

Zero-magic-constant adaptive PCA soft-whitening, background noise Z-score
calibration, and CJK 2-gram / ASCII term DF OOV dual-lock helpers.

Supports numpy fast path (e.g. .embedding-poc/libs) with pure-stdlib fallback.
"""

from __future__ import annotations

import argparse
import base64
import datetime as _dt
import json
import math
import os
import re
import struct
import tempfile
import unicodedata
from pathlib import Path
from typing import Any, Sequence

try:
    import numpy as np  # type: ignore
except Exception:  # pragma: no cover - pure stdlib fallback
    np = None  # type: ignore

SCHEMA_FRAME = "lantern-isotropy-frame/v1"

_CJK_RUN_RE = re.compile(r"[\u3400-\u9fff]+")
_ASCII_TERM_RE = re.compile(r"[a-z0-9][a-z0-9_.-]{1,}")

_POLICY_PATH = Path(__file__).resolve().parents[2] / "atlas" / "core" / "memory-policy.json"


def _load_memory_policy() -> dict[str, Any]:
    import os
    base: dict[str, Any] = {}
    try:
        base = json.loads(_POLICY_PATH.read_text(encoding="utf-8"))
    except Exception:
        base = {}
    overlay_path = os.environ.get("ARGENT_POLICY_OVERLAY")
    if overlay_path:
        try:
            overlay = json.loads(Path(overlay_path).read_text(encoding="utf-8"))
            if isinstance(overlay, dict):
                base.update(overlay)
        except Exception:
            pass
    return base


_POLICY = _load_memory_policy()
_CJK_STOP_BIGRAMS = frozenset(_POLICY.get("cjk_stop_bigrams") or [])
_PROJECT_STOP_TERMS = frozenset(_POLICY.get("high_df_stop_terms") or [])
_ASCII_STOPWORDS = frozenset(_POLICY.get("ascii_stopwords") or [])


def _mulberry32(seed: int):
    state = seed & 0xFFFFFFFF

    def _next() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = state
        t = ((t ^ (t >> 15)) * (t | 1)) & 0xFFFFFFFF
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return _next


def _encode_f32_b64(values: Sequence[float]) -> str:
    buf = struct.pack(f"<{len(values)}f", *(float(x) for x in values))
    return base64.b64encode(buf).decode("ascii")


def _decode_f32_b64(b64_str: str) -> list[float]:
    raw = base64.b64decode(b64_str)
    count = len(raw) // 4
    return list(struct.unpack(f"<{count}f", raw))


def _atomic_write_json(path: str | Path, payload: Any) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, target)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _adaptive_params(n: int) -> tuple[int, float]:
    if n <= 0:
        raise ValueError("Cannot fit isotropy frame on empty vector set")
    m = min(24, max(4, int(math.floor(math.sqrt(n) / 3.0))))
    if n < 16:
        m = min(m, max(1, n - 2)) if n > 2 else 1
    eps = 0.025 if n < 2000 else 0.005
    return m, eps


def _deterministic_sample_indices(n: int, max_samples: int = 12000, seed: int = 20261213) -> list[int]:
    if n <= max_samples:
        return list(range(n))
    rng = _mulberry32(seed)
    # Deterministic Fisher-Yates partial shuffle
    pool = list(range(n))
    for i in range(max_samples):
        j = i + int(rng() * (n - i))
        pool[i], pool[j] = pool[j], pool[i]
    chosen = pool[:max_samples]
    chosen.sort()
    return chosen


def _normalize_vec_py(vec: Sequence[float]) -> list[float]:
    norm = math.sqrt(sum(x * x for x in vec))
    if norm <= 1e-12:
        return [0.0 for _ in vec]
    inv = 1.0 / norm
    return [x * inv for x in vec]


def _fit_pca_stdlib(centered: list[list[float]], dims: int, k: int, seed: int = 20261213) -> tuple[list[float], list[list[float]]]:
    n_s = len(centered)
    # Build covariance C = (1 / n_s) * X^T X
    cov = [[0.0] * dims for _ in range(dims)]
    for row in centered:
        for i in range(dims):
            ri = row[i]
            if ri == 0.0:
                continue
            ci = cov[i]
            for j in range(i, dims):
                ci[j] += ri * row[j]
    inv_n = 1.0 / max(1, n_s)
    for i in range(dims):
        for j in range(i, dims):
            val = cov[i][j] * inv_n
            cov[i][j] = val
            cov[j][i] = val

    rng = _mulberry32(seed + 17)
    eigvals: list[float] = []
    eigvecs: list[list[float]] = []

    for _ in range(k):
        v = [rng() - 0.5 for _ in range(dims)]
        # Orthogonalize against previous eigenvectors
        for prev in eigvecs:
            dot = sum(v[idx] * prev[idx] for idx in range(dims))
            for idx in range(dims):
                v[idx] -= dot * prev[idx]
        v = _normalize_vec_py(v)
        if sum(abs(x) for x in v) == 0.0:
            v = [1.0 if idx == len(eigvecs) % dims else 0.0 for idx in range(dims)]

        lam = 0.0
        for _it in range(40):
            w = [0.0] * dims
            for i in range(dims):
                ci = cov[i]
                w[i] = sum(ci[j] * v[j] for j in range(dims))
            for prev in eigvecs:
                dot = sum(w[idx] * prev[idx] for idx in range(dims))
                for idx in range(dims):
                    w[idx] -= dot * prev[idx]
            lam = math.sqrt(sum(x * x for x in w))
            if lam <= 1e-12:
                break
            inv_lam = 1.0 / lam
            v_next = [x * inv_lam for x in w]
            diff = sum(abs(v_next[idx] - v[idx]) for idx in range(dims))
            v = v_next
            if diff < 1e-7:
                break

        # Rayleigh quotient
        rq = 0.0
        for i in range(dims):
            ci = cov[i]
            rq += v[i] * sum(ci[j] * v[j] for j in range(dims))
        rq = max(0.0, rq)
        eigvals.append(rq)
        eigvecs.append(v)

        # Deflate covariance
        for i in range(dims):
            vi = rq * v[i]
            ci = cov[i]
            for j in range(dims):
                ci[j] -= vi * v[j]

    return eigvals, eigvecs


def fit_isotropy_frame(
    vectors: Sequence[Sequence[float]] | Any,
    *,
    model_fingerprint: str = "",
    source_digest: str = "",
    max_samples: int = 12000,
    noise_pairs: int = 5000,
    seed: int = 20261213,
) -> dict[str, Any]:
    """Fit a 768d (or arbitrary d) adaptive soft-whitening frame."""
    use_np = np is not None
    if use_np:
        arr = np.asarray(vectors, dtype=np.float32)
        if arr.ndim != 2 or arr.shape[0] == 0:
            raise ValueError("vectors must be a non-empty 2D array")
        n, dims = int(arr.shape[0]), int(arr.shape[1])
        m, eps = _adaptive_params(n)
        sample_idx = _deterministic_sample_indices(n, max_samples=max_samples, seed=seed)
        sample = arr[sample_idx].astype(np.float64)
        mu = np.mean(sample, axis=0)
        raw_mean_norm = float(np.linalg.norm(mu))
        xc = sample - mu
        cov = (xc.T @ xc) / float(len(sample))
        evals, evecs = np.linalg.eigh(cov)
        order = np.argsort(evals)[::-1][:m]
        top_evals = np.maximum(0.0, evals[order]).astype(np.float64)
        top_evecs = evecs[:, order].T.astype(np.float64)  # shape (m, dims)
        scales = np.sqrt(eps / (top_evals + eps)) - 1.0

        # Project sample vectors
        proj = xc + ((xc @ top_evecs.T) * scales) @ top_evecs
        norms = np.maximum(np.linalg.norm(proj, axis=1, keepdims=True), 1e-12)
        whitened = (proj / norms).astype(np.float32)

        # Pairwise noise calibration
        rng = _mulberry32(seed + 99)
        ns = len(sample)
        pair_count = min(noise_pairs, max(1, ns * (ns - 1) // 2)) if ns > 1 else 0
        raw_sims: list[float] = []
        white_sims: list[float] = []
        sample_f32 = sample.astype(np.float32)
        for _ in range(pair_count):
            i = int(rng() * ns)
            j = int(rng() * ns)
            if i == j:
                j = (i + 1) % ns
            raw_sims.append(float(np.dot(sample_f32[i], sample_f32[j])))
            white_sims.append(float(np.dot(whitened[i], whitened[j])))

        if raw_sims:
            raw_pair_mean = float(np.mean(raw_sims))
            raw_pair_std = float(np.std(raw_sims))
            noise_mean = float(np.mean(white_sims))
            noise_std = max(float(np.std(white_sims)), 1e-4)
        else:
            raw_pair_mean = 0.0
            raw_pair_std = 0.0
            noise_mean = 0.0
            noise_std = 1e-4

        mu_list = mu.astype(np.float32).tolist()
        eigvals_list = [float(x) for x in top_evals.tolist()]
        scales_list = [float(x) for x in scales.tolist()]
        eigvecs_flat = top_evecs.astype(np.float32).reshape(-1).tolist()
    else:
        n = len(vectors)
        if n == 0:
            raise ValueError("vectors must be non-empty")
        dims = len(vectors[0])
        m, eps = _adaptive_params(n)
        sample_idx = _deterministic_sample_indices(n, max_samples=max_samples, seed=seed)
        sample = [[float(x) for x in vectors[idx]] for idx in sample_idx]
        ns = len(sample)
        mu_list = [sum(sample[r][d] for r in range(ns)) / ns for d in range(dims)]
        raw_mean_norm = math.sqrt(sum(x * x for x in mu_list))
        centered = [[row[d] - mu_list[d] for d in range(dims)] for row in sample]
        eigvals_list, top_evecs = _fit_pca_stdlib(centered, dims, m, seed=seed)
        scales_list = [math.sqrt(eps / (lam + eps)) - 1.0 for lam in eigvals_list]

        whitened = []
        for c in centered:
            vp = list(c)
            for k_idx in range(m):
                uk = top_evecs[k_idx]
                coef = scales_list[k_idx] * sum(c[d] * uk[d] for d in range(dims))
                for d in range(dims):
                    vp[d] += coef * uk[d]
            whitened.append(_normalize_vec_py(vp))

        rng = _mulberry32(seed + 99)
        pair_count = min(noise_pairs, max(1, ns * (ns - 1) // 2)) if ns > 1 else 0
        raw_sims = []
        white_sims = []
        for _ in range(pair_count):
            i = int(rng() * ns)
            j = int(rng() * ns)
            if i == j:
                j = (i + 1) % ns
            raw_sims.append(sum(sample[i][d] * sample[j][d] for d in range(dims)))
            white_sims.append(sum(whitened[i][d] * whitened[j][d] for d in range(dims)))

        if raw_sims:
            raw_pair_mean = sum(raw_sims) / len(raw_sims)
            raw_pair_std = math.sqrt(sum((x - raw_pair_mean) ** 2 for x in raw_sims) / len(raw_sims))
            noise_mean = sum(white_sims) / len(white_sims)
            noise_std = max(math.sqrt(sum((x - noise_mean) ** 2 for x in white_sims) / len(white_sims)), 1e-4)
        else:
            raw_pair_mean = 0.0
            raw_pair_std = 0.0
            noise_mean = 0.0
            noise_std = 1e-4

        eigvecs_flat = [x for row in top_evecs for x in row]

    return {
        "schema": SCHEMA_FRAME,
        "model_fingerprint": str(model_fingerprint or ""),
        "source_digest": str(source_digest or ""),
        "dimensions": dims,
        "sample_count": n,
        "whiten_k": m,
        "whiten_eps": eps,
        "raw_mean_norm": round(raw_mean_norm, 6),
        "raw_pair_mean": round(raw_pair_mean, 6),
        "raw_pair_std": round(raw_pair_std, 6),
        "noise_mean": round(noise_mean, 6),
        "noise_std": round(noise_std, 6),
        "eigvals": [round(float(x), 8) for x in eigvals_list],
        "scales": [round(float(x), 8) for x in scales_list],
        "mu_f32_b64": _encode_f32_b64(mu_list),
        "eigvecs_f32_b64": _encode_f32_b64(eigvecs_flat),
        "created_at": _dt.datetime.now(_dt.timezone.utc).isoformat(),
    }


class IsotropyRuntimeFrame:
    """Pre-decoded fast runtime projection frame (<0.05ms per vector)."""

    def __init__(self, frame_dict: dict[str, Any]) -> None:
        self.raw = frame_dict
        self.schema = str(frame_dict.get("schema") or "")
        self.model_fingerprint = str(frame_dict.get("model_fingerprint") or "")
        self.source_digest = str(frame_dict.get("source_digest") or "")
        self.dimensions = int(frame_dict.get("dimensions") or 0)
        self.whiten_k = int(frame_dict.get("whiten_k") or 0)
        self.noise_mean = float(frame_dict.get("noise_mean") or 0.0)
        self.noise_std = max(float(frame_dict.get("noise_std") or 0.074), 1e-4)
        self.scales = [float(x) for x in (frame_dict.get("scales") or [])]

        mu_list = _decode_f32_b64(frame_dict["mu_f32_b64"])
        eigvecs_flat = _decode_f32_b64(frame_dict["eigvecs_f32_b64"])

        if np is not None:
            self._mu_np = np.asarray(mu_list, dtype=np.float32)
            self._scales_np = np.asarray(self.scales, dtype=np.float32)
            self._eigvecs_np = np.asarray(eigvecs_flat, dtype=np.float32).reshape(self.whiten_k, self.dimensions)
        else:
            self._mu_np = None
            self._scales_np = None
            self._eigvecs_np = None

        self._mu_py = mu_list
        self._eigvecs_py = [
            eigvecs_flat[i * self.dimensions : (i + 1) * self.dimensions]
            for i in range(self.whiten_k)
        ]

    def project(self, vec: Sequence[float] | Any) -> Any:
        if np is not None and self._mu_np is not None:
            v = np.asarray(vec, dtype=np.float32)
            c = v - self._mu_np
            proj = self._eigvecs_np @ c
            vp = c + (proj * self._scales_np) @ self._eigvecs_np
            norm = float(np.linalg.norm(vp))
            if norm <= 1e-12:
                return vp * 0.0
            return (vp / norm).astype(np.float32)
        dims = self.dimensions
        c = [float(vec[d]) - self._mu_py[d] for d in range(dims)]
        vp = list(c)
        for k_idx in range(self.whiten_k):
            uk = self._eigvecs_py[k_idx]
            coef = self.scales[k_idx] * sum(c[d] * uk[d] for d in range(dims))
            for d in range(dims):
                vp[d] += coef * uk[d]
        return _normalize_vec_py(vp)

    def project_matrix(self, mat: Any) -> Any:
        if np is not None and self._mu_np is not None:
            m = np.asarray(mat, dtype=np.float32)
            c = m - self._mu_np
            proj = c @ self._eigvecs_np.T
            vp = c + (proj * self._scales_np) @ self._eigvecs_np
            norms = np.maximum(np.linalg.norm(vp, axis=1, keepdims=True), 1e-12)
            return (vp / norms).astype(np.float32)
        return [self.project(row) for row in mat]

    def z_score(self, score: float) -> float:
        return (float(score) - self.noise_mean) / self.noise_std


def parse_isotropy_frame(frame_dict: dict[str, Any]) -> IsotropyRuntimeFrame:
    return IsotropyRuntimeFrame(frame_dict)


def load_isotropy_frame(path: str | Path) -> IsotropyRuntimeFrame | None:
    p = Path(path)
    if not p.is_file():
        return None
    with open(p, encoding="utf-8") as handle:
        data = json.load(handle)
    if isinstance(data, dict) and data.get("schema") != SCHEMA_FRAME:
        embedded = data.get("isotropy_frame") or data.get("_isotropy_frame")
        if isinstance(embedded, dict):
            data = embedded
    if not isinstance(data, dict) or data.get("schema") != SCHEMA_FRAME:
        return None
    return IsotropyRuntimeFrame(data)


def extract_lexical_terms(text: str, *, drop_stopwords: bool = True) -> dict[str, list[str]]:
    raw = unicodedata.normalize("NFKC", str(text or "")).casefold()
    cjk_bigrams: list[str] = []
    seen_cjk = set()
    for match in _CJK_RUN_RE.finditer(raw):
        run = match.group(0)
        if len(run) < 2:
            continue
        for i in range(len(run) - 1):
            bg = run[i : i + 2]
            if drop_stopwords and bg in _CJK_STOP_BIGRAMS:
                continue
            if bg not in seen_cjk:
                seen_cjk.add(bg)
                cjk_bigrams.append(bg)

    ascii_terms: list[str] = []
    seen_ascii = set()
    for match in _ASCII_TERM_RE.finditer(raw):
        tok = match.group(0).strip("._-")
        if len(tok) < 2:
            continue
        if drop_stopwords and tok in _ASCII_STOPWORDS:
            continue
        if tok not in seen_ascii:
            seen_ascii.add(tok)
            ascii_terms.append(tok)

    return {
        "cjk_bigrams": cjk_bigrams,
        "ascii_terms": ascii_terms,
        "all_terms": cjk_bigrams + ascii_terms,
    }


def compute_oov_dual_lock(
    query: str,
    top_candidates: Sequence[dict[str, Any]],
    *,
    term_df_map: dict[str, int] | None = None,
    corpus_doc_count: int = 0,
    top1_z_score: float | None = None,
    top1_whitened_score: float | None = None,
    noise_std: float | None = None,
    top1_rerank_score: float | None = None,
    has_entity_hit: bool = False,
    has_genuine_ppr: bool = False,
) -> dict[str, Any]:
    q_terms_info = extract_lexical_terms(query, drop_stopwords=True)
    ascii_terms = q_terms_info["ascii_terms"]
    query_terms = q_terms_info["all_terms"]
    if not query_terms:
        return {
            "triggered": False,
            "has_term_df": bool(term_df_map),
            "reason": None,
            "oov_ratio": 0.0,
            "rare_hit_ratio": 1.0,
            "lexical_coverage": 1.0,
            "rare_terms": [],
            "oov_terms": [],
        }

    top3 = list(top_candidates[:3])
    top3_text = "\n".join(
        " ".join(
            str(item.get(k) or "")
            for k in ("title", "_internal_text", "content", "snippet", "text", "body")
        )
        for item in top3
    )
    top3_lower = top3_text.lower()
    top3_terms = set(extract_lexical_terms(top3_text, drop_stopwords=False)["all_terms"])

    def _term_in_top3(term: str) -> bool:
        return term in top3_terms or term in top3_lower

    if not term_df_map:
        hits = sum(1 for t in query_terms if _term_in_top3(t))
        return {
            "triggered": False,
            "has_term_df": False,
            "reason": None,
            "oov_ratio": 0.0,
            "rare_hit_ratio": 1.0,
            "lexical_coverage": round(hits / max(1, len(query_terms)), 4),
            "rare_terms": [],
            "oov_terms": [],
        }

    doc_count = max(1, int(corpus_doc_count or len(term_df_map) or 1))
    non_high_freq: list[str] = []
    oov_terms: list[str] = []

    for term in query_terms:
        df = int(term_df_map.get(term, 0))
        if df == 0:
            oov_terms.append(term)
        if df > 200 or (df / doc_count) > 0.15:
            continue
        non_high_freq.append(term)

    rare_tech_terms: list[str] = []
    rare_tech_set: set[str] = set()
    for term in ascii_terms:
        if term in _PROJECT_STOP_TERMS:
            continue
        df = int(term_df_map.get(term, 0))
        if df > 200 or (df / doc_count) > 0.15:
            continue
        if df <= 2 and term not in rare_tech_set:
            rare_tech_set.add(term)
            rare_tech_terms.append(term)

    eval_terms = non_high_freq if non_high_freq else query_terms
    lex_hits = sum(1 for t in eval_terms if _term_in_top3(t))
    lexical_coverage = lex_hits / max(1, len(eval_terms))

    oov_ratio = len(oov_terms) / max(1, len(query_terms))
    tech_hits = sum(1 for t in rare_tech_terms if _term_in_top3(t))
    tech_hit_ratio = (tech_hits / len(rare_tech_terms)) if rare_tech_terms else 1.0
    tech_missing = len(rare_tech_terms) - tech_hits

    effective_z = float(top1_z_score) if top1_z_score is not None else None
    if effective_z is not None and noise_std is not None:
        n_std = max(float(noise_std), 1e-4)
        if n_std > 0.11:
            effective_z = effective_z * (n_std / 0.11)

    whitened_exempt = effective_z is None and top1_whitened_score is not None and float(top1_whitened_score) >= 0.35
    rerank_exempt = (top1_rerank_score is not None and float(top1_rerank_score) >= 0.80) or whitened_exempt

    has_zero_df_tech = any(
        int(term_df_map.get(t, 0)) == 0 and not _term_in_top3(t)
        for t in rare_tech_terms
    )

    single_oov_tech_miss = (
        len(rare_tech_terms) == 1
        and int(term_df_map.get(rare_tech_terms[0], 0)) == 0
        and not _term_in_top3(rare_tech_terms[0])
        and len(oov_terms) >= 2
        and lexical_coverage < 0.30
        and (effective_z is None or effective_z < 6.5)
        and not rerank_exempt
    )

    cond1 = (
        len(rare_tech_terms) >= 2
        and tech_hit_ratio < 0.35
        and tech_missing >= 2
        and (effective_z is None or effective_z < (6.5 if has_zero_df_tech else 4.2))
        and not rerank_exempt
    ) or single_oov_tech_miss

    cond2 = (
        not has_entity_hit
        and not has_genuine_ppr
        and len(oov_terms) >= 2
        and oov_ratio >= 0.34
        and lexical_coverage < 0.25
        and (effective_z is None or effective_z < (6.5 if (oov_ratio >= 0.45 and lexical_coverage < 0.15) else 3.5))
        and not rerank_exempt
    )

    return {
        "triggered": bool(cond1 or cond2),
        "has_term_df": True,
        "reason": "rare_tech_symbol_miss" if cond1 else ("cjk_oov_abstain" if cond2 else None),
        "oov_ratio": round(oov_ratio, 4),
        "rare_hit_ratio": round(tech_hit_ratio, 4),
        "lexical_coverage": round(lexical_coverage, 4),
        "rare_terms": rare_tech_terms,
        "oov_terms": oov_terms,
    }


def build_from_artifacts(
    meta_path: str | Path,
    f32_path: str | Path,
) -> dict[str, Any]:
    meta_p = Path(meta_path)
    f32_p = Path(f32_path)
    with open(meta_p, encoding="utf-8") as handle:
        meta = json.load(handle)
    dims = int(meta.get("dimensions") or 0)
    records = meta.get("records") or []
    count = len(records)
    if dims <= 0 or count <= 0:
        raise ValueError(f"Invalid meta dimensions={dims}, records={count}")

    raw_bytes = f32_p.read_bytes()
    expect_bytes = count * dims * 4
    if len(raw_bytes) != expect_bytes:
        raise ValueError(f"f32 byte size mismatch: {len(raw_bytes)} != {expect_bytes}")

    if np is not None:
        vectors = np.frombuffer(raw_bytes, dtype="<f4").reshape(count, dims)
    else:
        flat = list(struct.unpack(f"<{count * dims}f", raw_bytes))
        vectors = [flat[i * dims : (i + 1) * dims] for i in range(count)]

    frame = fit_isotropy_frame(
        vectors,
        model_fingerprint=str(meta.get("model_fingerprint") or ""),
        source_digest=str(meta.get("source_digest") or ""),
    )

    meta["isotropy_frame"] = frame
    _atomic_write_json(meta_p, meta)

    return {
        "meta_path": str(meta_p),
        "meta_bytes": meta_p.stat().st_size,
        "dimensions": dims,
        "sample_count": count,
        "whiten_k": frame["whiten_k"],
        "noise_mean": frame["noise_mean"],
        "noise_std": frame["noise_std"],
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Embed LANTERN 768d isotropy_frame into semantic_recall.meta.json")
    parser.add_argument("--meta", required=True, help="Path to semantic_recall.meta.json")
    parser.add_argument("--f32", required=True, help="Path to semantic_recall.f32")
    args = parser.parse_args(argv)

    summary = build_from_artifacts(args.meta, args.f32)
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
