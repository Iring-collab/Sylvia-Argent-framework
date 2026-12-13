"""LANTERN P1-B: Non-blocking Unix-socket client for ONNX INT8 Cross-Encoder reranker.

Fail-open to RRF: any socket error, resource gate refusal, or timeout returns
`reranked=False` so memory_recall_mcp/service.py transparently keeps P0.5 RRF order.
When reranking succeeds, calibrates CRAG three-state gate from Sigmoid scores:
  - top_score < 0.25 -> abstain / none
  - 0.25 <= top_score < 0.55 -> ambiguous / hintOnly
  - top_score >= 0.55 -> high / full
"""

from __future__ import annotations

import json
import os
import socket
import time
from typing import Any

try:
    from .isotropy_frame import extract_lexical_terms
except ImportError:
    try:
        from argent.lantern.core.isotropy_frame import extract_lexical_terms
    except ImportError:
        try:
            from isotropy_frame import extract_lexical_terms
        except Exception:  # pragma: no cover
            extract_lexical_terms = None  # type: ignore

DEFAULT_RERANKER_SOCKET = "/run/argent-reranker/sock"
DEFAULT_TIMEOUT_S = float(os.environ.get("LANTERN_RERANK_TIMEOUT_S", "2.8"))
MAX_RERANK_CANDIDATES = 5


def build_dual_segment_passage(item: dict[str, Any], query: str = "") -> str:
    """Head-120 + Best-160 (<=280 chars) Dual-Segment passage builder for ONNX Cross-Encoder."""
    date_val = str(item.get("date") or item.get("recorded_at") or item.get("created_at") or "").strip()[:10]
    kind_val = str(item.get("type") or item.get("kind") or item.get("provider") or item.get("source") or "").strip()
    title_val = str(item.get("title") or "").strip()
    meta_parts = [p for p in (date_val, kind_val, title_val) if p]
    header = f"[{' | '.join(meta_parts)}]"[:60] if meta_parts else ""

    body = ""
    for key in ("_internal_text", "content", "snippet", "text", "body", "summary"):
        val = item.get(key)
        if val is not None and str(val).strip():
            body = str(val).strip()
            break
    if not body:
        body = str(item.get("reference") or item.get("record_id") or "").strip()

    if len(body) <= 280:
        selected = body
    else:
        header_len = len(header) + 1 if header else 0
        body_budget = max(80, 280 - header_len)
        head_len = min(120, body_budget // 2 - 2)
        head = body[:head_len]
        tail_region = body[head_len:]
        terms: list[str] = []
        if query and extract_lexical_terms is not None:
            terms = extract_lexical_terms(query, drop_stopwords=True)["all_terms"]
        elif query:
            terms = [t for t in str(query).lower().split() if len(t) >= 2]

        win_len = min(160, max(40, body_budget - head_len - 3))
        if len(tail_region) <= win_len:
            best_window = tail_region
        else:
            best_score = (-1, 0)
            best_start = 0
            for pos in range(0, max(1, len(tail_region) - win_len + 1), 20):
                win = tail_region[pos : pos + win_len]
                win_lower = win.lower()
                hits = sum(1 for t in terms if t in win_lower) if terms else 0
                first_off = min((win_lower.find(t) for t in terms if t in win_lower), default=win_len)
                sc = (hits, -first_off)
                if sc > best_score:
                    best_score = sc
                    best_start = pos
            best_window = tail_region[best_start : best_start + win_len]
        selected = f"{head} … {best_window}"

    combined = f"{header} {selected}".strip() if header else selected
    return combined[:280]


def _candidate_passage(item: dict[str, Any]) -> str:
    raw_parts = [
        item.get("title"),
        item.get("_internal_text"),
        item.get("snippet"),
        item.get("text"),
        item.get("summary"),
        item.get("record_id"),
    ]
    parts: list[str] = []
    seen: set[str] = set()
    for p in raw_parts:
        s = str(p).strip() if p is not None else ""
        if s and s not in seen:
            seen.add(s)
            parts.append(s)
    text = " | ".join(parts)
    return text[:1600] if text else str(item.get("reference") or "")


def calibrate_crag_from_sigmoid(
    top_score: float,
    intent: dict[str, Any] | None = None,
) -> dict[str, Any]:
    s = float(top_score)
    if s < 0.25:
        return {
            "confidence": "abstain",
            "delivery_mode": "none",
            "gate_reason": "reranker_sigmoid_below_abstain_floor",
            "rerank_recommended": False,
            "reranker_top_score": round(s, 6),
        }
    if s < 0.55:
        return {
            "confidence": "ambiguous",
            "delivery_mode": "hintOnly",
            "gate_reason": "reranker_sigmoid_ambiguous_band",
            "rerank_recommended": False,
            "reranker_top_score": round(s, 6),
        }
    return {
        "confidence": "high",
        "delivery_mode": "full",
        "gate_reason": (
            "reranker_negation_verified"
            if (intent and intent.get("has_negation"))
            else "reranker_sigmoid_high_confidence"
        ),
        "rerank_recommended": False,
        "reranker_top_score": round(s, 6),
    }


def rerank_candidates(
    query: str,
    candidates: list[dict[str, Any]],
    *,
    intent: dict[str, Any] | None = None,
    socket_path: str | None = None,
    timeout_s: float | None = None,
    temperature: float = 1.5,
) -> dict[str, Any]:
    """Rerank top candidates via local ONNX INT8 Cross-Encoder socket with strict timeout fallback."""
    t0 = time.monotonic()
    if len(candidates) < 2:
        return {
            "reranked": False,
            "reason": "too_few_candidates",
            "results": list(candidates),
            "gate": None,
            "elapsed_ms": 0.0,
        }

    sock_path = socket_path or os.environ.get("ARGENT_RERANKER_SOCKET", DEFAULT_RERANKER_SOCKET)
    timeout = DEFAULT_TIMEOUT_S if timeout_s is None else max(0.05, float(timeout_s))

    pool = [dict(c) for c in candidates[:MAX_RERANK_CANDIDATES]]
    remainder = [dict(c) for c in candidates[MAX_RERANK_CANDIDATES:]]
    passages = [build_dual_segment_passage(c, str(query or "")) for c in pool]

    payload = {
        "query": str(query or ""),
        "passages": passages,
        "temperature": temperature,
    }

    client = None
    try:
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.settimeout(timeout)
        client.connect(sock_path)
        client.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        buf = b""
        while b"\n" not in buf:
            chunk = client.recv(65536)
            if not chunk:
                break
            buf += chunk
        resp = json.loads(buf.split(b"\n")[0].decode("utf-8"))
    except (OSError, ValueError, TypeError) as exc:
        return {
            "reranked": False,
            "reason": f"fallback_rrf:{type(exc).__name__}",
            "results": list(candidates),
            "gate": None,
            "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
        }
    finally:
        if client is not None:
            try:
                client.close()
            except OSError:
                pass

    if not isinstance(resp, dict) or not resp.get("ok"):
        return {
            "reranked": False,
            "reason": f"fallback_rrf:{resp.get('error', 'invalid_response') if isinstance(resp, dict) else 'invalid_response'}",
            "results": list(candidates),
            "gate": None,
            "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
        }

    scores = resp.get("scores") or []
    logits = resp.get("logits") or []
    if len(scores) != len(pool):
        return {
            "reranked": False,
            "reason": "fallback_rrf:score_count_mismatch",
            "results": list(candidates),
            "gate": None,
            "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
        }

    for idx, item in enumerate(pool):
        sc = float(scores[idx])
        lg = float(logits[idx]) if idx < len(logits) else 0.0
        item["rrf_score"] = item.get("score")
        item["rerank_score"] = round(sc, 6)
        item["rerank_logit"] = round(lg, 6)
        item["score"] = round(sc, 6)

    pool.sort(key=lambda x: (-float(x["rerank_score"]), int(x.get("rrf_rank") or 999)))
    for pos, item in enumerate(pool, start=1):
        item["rerank_rank"] = pos

    gate = calibrate_crag_from_sigmoid(pool[0]["rerank_score"], intent=intent)
    return {
        "reranked": True,
        "reason": "onnx_cross_encoder_ok",
        "results": pool + remainder,
        "gate": gate,
        "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 2),
        "server_elapsed_ms": resp.get("elapsed_ms"),
    }
