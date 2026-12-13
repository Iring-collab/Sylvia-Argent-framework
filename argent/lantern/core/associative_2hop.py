"""LANTERN Wave 3: Zero-Wordlist Confidence-Cliff Associative 2-Hop
and Multi-Peak Long-Tail Session Diversity.

Pure Python core module (mirrors associative-2hop.mjs).
Zero semantic intent wordlists, zero question-type peeking.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

try:
    from .isotropy_frame import extract_lexical_terms as _extract_iso_lexical_terms
except ImportError:
    try:
        from argent.lantern.core.isotropy_frame import extract_lexical_terms as _extract_iso_lexical_terms
    except ImportError:
        try:
            from isotropy_frame import extract_lexical_terms as _extract_iso_lexical_terms
        except Exception:  # pragma: no cover
            _extract_iso_lexical_terms = None  # type: ignore

_POLICY_PATH = Path(__file__).resolve().parents[2] / "atlas" / "core" / "memory-policy.json"


def _load_policy() -> dict[str, Any]:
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


_POLICY = _load_policy()
HIGH_DF_STOP_SET: frozenset[str] = frozenset(_POLICY.get("high_df_stop_terms") or [])
EXTRA_STOPWORDS: frozenset[str] = frozenset(
    list(_POLICY.get("ascii_stopwords") or []) + list(_POLICY.get("cjk_stop_bigrams") or [])
)

_PROPER_NOUN_RE = re.compile(r"\b[A-Z][a-zA-Z0-9_-]{2,}\b")
_DATE_OR_YEAR_RE = re.compile(
    r"\b(?:\d{4}-\d{2}-\d{2}|\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?)\b",
    re.IGNORECASE,
)
_IDENTIFIER_RE = re.compile(
    r"(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|\b[a-zA-Z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)+\b"
)
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_ASCII_RE = re.compile(r"[a-z0-9][a-z0-9_.-]{1,}")


def _extract_terms(text: str) -> list[str]:
    if _extract_iso_lexical_terms is not None:
        return list(_extract_iso_lexical_terms(text, drop_stopwords=True).get("all_terms") or [])
    raw = str(text or "").lower()
    terms: list[str] = []
    seen: set[str] = set()
    for m in _ASCII_RE.finditer(raw):
        tok = m.group(0).strip("._-")
        if len(tok) >= 2 and tok not in EXTRA_STOPWORDS and tok not in seen:
            seen.add(tok)
            terms.append(tok)
    for m in _CJK_RUN_RE.finditer(raw):
        run = m.group(0)
        for i in range(len(run) - 1):
            bg = run[i : i + 2]
            if bg not in EXTRA_STOPWORDS and bg not in seen:
                seen.add(bg)
                terms.append(bg)
    return terms


def _item_text(item: dict[str, Any]) -> str:
    for key in ("_internal_text", "content", "text", "snippet", "summary", "title"):
        val = item.get(key)
        if val is not None and str(val).strip():
            return str(val).strip()
    return ""


def _item_ref(item: dict[str, Any], idx: int = 0) -> str:
    for key in ("ptr", "reference", "id", "record_id"):
        val = item.get(key)
        if val is not None and str(val).strip():
            return str(val).strip()
    return f"item:{idx}"


def _item_score(item: dict[str, Any]) -> float:
    for key in ("rrf_score", "rrfScore", "score", "raw_score"):
        val = item.get(key)
        if isinstance(val, (int, float)):
            return float(val)
    return 0.0


def _item_z_score(item: dict[str, Any]) -> float | None:
    for key in ("z_score", "zScore"):
        val = item.get(key)
        if isinstance(val, (int, float)):
            return float(val)
    return None


def _item_channels(item: dict[str, Any]) -> list[str]:
    ch = item.get("rrf_channels") or item.get("channels") or item.get("retrieved_by") or []
    return list(ch) if isinstance(ch, (list, tuple, set)) else []


def _item_lex_cov(item: dict[str, Any], query: str) -> float:
    for key in ("lexical_coverage", "lexicalCoverage"):
        val = item.get(key)
        if isinstance(val, (int, float)):
            return float(val)
    q_terms = _extract_terms(query)
    if not q_terms:
        return 0.0
    low = _item_text(item).lower()
    if not low:
        return 0.0
    hits = sum(1 for t in q_terms if t in low)
    return hits / len(q_terms)


def parse_session_key(item: dict[str, Any]) -> str:
    if not isinstance(item, dict):
        return "unknown"
    for key in ("session_key", "sessionKey", "session_id", "session"):
        val = item.get(key)
        if val is not None and str(val).strip():
            return str(val).strip()
    ptr = str(item.get("ptr") or item.get("reference") or "")
    if ptr.startswith("log:") or ptr.startswith("v4log:"):
        body = ptr.split(":", 1)[1]
        if "#" in body:
            return body.split("#", 1)[0]
        parts = body.split(":")
        if len(parts) >= 3:
            return f"{parts[0]}:{parts[1]}"
        if len(parts) >= 2:
            return parts[0]
    date_val = str(item.get("date") or item.get("recorded_at") or item.get("t") or "")[:10]
    if date_val:
        return f"date:{date_val}"
    return "default"


def should_trigger_associative_2hop(
    query: str,
    hop1_results: list[dict[str, Any]],
    *,
    oov_triggered: bool = False,
    query_entities: list[str] | None = None,
) -> dict[str, Any]:
    """Pure probability confidence-cliff & partial-query split detector."""
    if not hop1_results:
        return {"triggered": False, "reason": "empty_hop1", "cliff_score": 0.0}
    q = str(query or "").strip()
    if not q:
        return {"triggered": False, "reason": "empty_query", "cliff_score": 0.0}

    r1 = hop1_results[0]
    r2 = hop1_results[1] if len(hop1_results) > 1 else {}
    r3 = hop1_results[2] if len(hop1_results) > 2 else {}
    r4 = hop1_results[3] if len(hop1_results) > 3 else {}

    z1 = _item_z_score(r1)
    z2 = _item_z_score(r2)
    z3 = _item_z_score(r3)
    z4 = _item_z_score(r4)

    s1 = _item_score(r1)
    s4 = _item_score(r4)
    lex_cov1 = _item_lex_cov(r1, q)
    top1_dual = len(_item_channels(r1)) >= 2

    if oov_triggered or (z1 is not None and z1 < 1.8 and lex_cov1 == 0.0):
        return {"triggered": False, "reason": "oov_or_unrelated_top1", "cliff_score": 0.0}

    q_ents = list(query_entities or [])
    if q_ents:
        matched = r1.get("matched_entities") or r1.get("matchedEntities") or []
        ent_cov = len(matched) / len(q_ents)
        if ent_cov >= 1.0 and (z1 is None or z1 >= 5.5) and lex_cov1 >= 0.75:
            return {"triggered": False, "reason": "strong_symbol_direct_hit", "cliff_score": 0.0}

    strong_top1 = (z1 is not None and z1 >= 2.4) or top1_dual or (z1 is None and s1 > 0)
    z_cliff_13 = (z1 - z3) if (z1 is not None and z3 is not None) else 0.0
    z_cliff_24 = (z2 - z4) if (z2 is not None and z4 is not None) else 0.0
    rrf_ratio_14 = (s1 / max(s4, 1e-6)) if s4 > 0 else 0.0

    if strong_top1 and (z_cliff_13 >= 1.15 or z_cliff_24 >= 0.95 or rrf_ratio_14 >= 1.65):
        return {
            "triggered": True,
            "reason": "confidence_cliff",
            "cliff_score": round(max(z_cliff_13, z_cliff_24, rrf_ratio_14 - 1.0), 4),
        }

    q_terms = [
        t for t in _extract_terms(q)
        if t not in EXTRA_STOPWORDS and t not in HIGH_DF_STOP_SET
    ]
    if len(q_terms) >= 3 and 0.20 <= lex_cov1 <= 0.72:
        top1_text = _item_text(r1).lower()
        uncovered = [t for t in q_terms if t not in top1_text]
        if uncovered:
            session_texts: dict[str, str] = {}
            for item in hop1_results[:3]:
                sk = parse_session_key(item)
                session_texts[sk] = f"{session_texts.get(sk, '')} {_item_text(item).lower()}"
            co_occurs = any(all(t in combined for t in q_terms) for combined in session_texts.values())
            if not co_occurs:
                return {
                    "triggered": True,
                    "reason": "partial_query_split",
                    "cliff_score": round(1.0 - lex_cov1, 4),
                    "uncovered_terms": uncovered,
                }

    return {"triggered": False, "reason": "no_cliff_detected", "cliff_score": 0.0}


def extract_bridge_anchors(
    query: str,
    hop1_top_k: list[dict[str, Any]],
    *,
    term_df_map: dict[str, int] | None = None,
    corpus_doc_count: int = 0,
    max_anchors: int = 6,
) -> dict[str, Any]:
    """Extract low-DF rare bridge anchors from Hop-1 Top-3 absent from original query."""
    q = str(query or "").strip()
    q_lower = q.lower()
    q_terms = set(_extract_terms(q))
    top3 = list(hop1_top_k[:3]) if hop1_top_k else []
    if not top3:
        return {"anchors": [], "bridge_query": q}

    scores: dict[str, tuple[float, int, str]] = {}

    def _add(raw_tok: str, weight: float, is_structured: bool = False) -> None:
        tok = str(raw_tok or "").strip()
        low = tok.lower()
        if len(low) < 2 or low in EXTRA_STOPWORDS or low in HIGH_DF_STOP_SET:
            return
        if low in q_terms or low in q_lower:
            return
        has_df_map = isinstance(term_df_map, dict)
        df = int((term_df_map or {}).get(low, 0))
        if has_df_map and corpus_doc_count >= 50 and not is_structured and df < 1:
            return
        if corpus_doc_count > 0 and df > 0 and (df / corpus_doc_count) > 0.08:
            return
        idf_score = weight / math.log2(2.0 + max(0, df))
        prev = scores.get(low)
        if prev is None or idf_score > prev[0]:
            scores[low] = (idf_score, df, tok)

    for idx, item in enumerate(top3):
        rank_decay = 1.0 if idx == 0 else (0.85 if idx == 1 else 0.72)
        raw_text = _item_text(item)
        if not raw_text:
            continue
        text = re.sub(r"^\[[^\]]*\]\s*(?:\([^)]*\)\s*)?", "", raw_text)
        text = re.sub(r"^[A-Z][a-zA-Z0-9_ -]{1,24}:\s*", "", text).strip()
        if not text:
            continue
        for m in _IDENTIFIER_RE.finditer(text):
            _add(m.group(0), 2.2 * rank_decay, True)
        for m in _DATE_OR_YEAR_RE.finditer(text):
            _add(m.group(0), 1.8 * rank_decay, True)
        for m in _PROPER_NOUN_RE.finditer(text):
            _add(m.group(0), 1.6 * rank_decay, False)
        for t in _extract_terms(text):
            _add(t, 1.0 * rank_decay, False)

    ranked = sorted(scores.items(), key=lambda kv: (-kv[1][0], kv[1][1], kv[0]))[:max_anchors]
    anchors = [kv[1][2] for kv in ranked]
    uncovered = [t for t in _extract_terms(q) if t not in EXTRA_STOPWORDS]
    bridge_parts: list[str] = []
    seen_b: set[str] = set()
    for t in uncovered[:4] + anchors:
        low = t.lower()
        if low not in seen_b:
            seen_b.add(low)
            bridge_parts.append(t)
    return {
        "anchors": anchors,
        "bridge_query": " ".join(bridge_parts).strip() or q,
    }


def fuse_hop1_and_hop2(
    hop1_results: list[dict[str, Any]],
    hop2_results: list[dict[str, Any]],
    *,
    gamma_hop2: float = 0.72,
    resonance_boost: float = 0.45,
    k: int = 60,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    """Merge Hop-1 and Hop-2 candidates with 0.72x damped RRF and Hop-1 core protection."""
    cap = limit if limit is not None else max(len(hop1_results), 15)
    if not hop1_results:
        return [dict(x) for x in hop2_results[:cap]]
    if not hop2_results:
        return [dict(x) for x in hop1_results[:cap]]

    top1_ref = _item_ref(hop1_results[0], 0)
    protect_core = 5 if len(hop1_results) >= 5 else 1
    hop1_by_ref: dict[str, dict[str, Any]] = {}
    hop1_scores: dict[str, float] = {}
    hop2_novel_by_ref: dict[str, dict[str, Any]] = {}
    hop2_scores: dict[str, float] = {}

    for i, row in enumerate(hop1_results):
        item = dict(row)
        ref = _item_ref(item, i)
        base = _item_score(item)
        if base <= 0:
            base = 1.0 / (k + i + 1)
        item["hop1_rank"] = i + 1
        hop1_by_ref[ref] = item
        hop1_scores[ref] = base

    for j, row in enumerate(hop2_results):
        ref = _item_ref(row, j)
        h2_rrf = _item_score(row)
        if h2_rrf <= 0:
            h2_rrf = 1.0 / (k + j + 1)
        if ref in hop1_by_ref:
            hop1_scores[ref] += resonance_boost * h2_rrf
            hop1_by_ref[ref]["hop2_resonance"] = True
        elif ref not in hop2_novel_by_ref:
            item = dict(row)
            item["from_hop2"] = True
            item["hop2_rank"] = j + 1
            hop2_novel_by_ref[ref] = item
            hop2_scores[ref] = gamma_hop2 * h2_rrf

    hop1_ordered = list(hop1_by_ref.keys())
    core_refs = hop1_ordered[:protect_core]
    tail_pool: list[tuple[str, float, dict[str, Any]]] = [
        (r, hop1_scores[r], hop1_by_ref[r]) for r in hop1_ordered[protect_core:]
    ] + [
        (r, hop2_scores[r], hop2_novel_by_ref[r]) for r in hop2_novel_by_ref
    ]
    tail_pool.sort(key=lambda t: (-t[1], t[0]))

    merged: list[dict[str, Any]] = []
    for ref in core_refs:
        item = dict(hop1_by_ref[ref])
        item["score"] = round(hop1_scores[ref], 7)
        merged.append(item)
    for _, sc, raw_item in tail_pool:
        item = dict(raw_item)
        item["score"] = round(sc, 7)
        merged.append(item)

    # Guarantee Hop-1 Rank #1 stays in Top-2
    top1_idx = next((idx for idx, it in enumerate(merged) if _item_ref(it, idx) == top1_ref), -1)
    if top1_idx > 1:
        top1_item = merged.pop(top1_idx)
        merged.insert(1, top1_item)

    return merged[:cap]
