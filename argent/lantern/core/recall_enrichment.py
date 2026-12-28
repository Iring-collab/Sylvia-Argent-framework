"""LANTERN · Portable, host-independent recall enrichment (R1 core).

Combines three bounded mechanisms from ARGENT External Tech Borrowing Plan V0.3.9:
  - L2: Temporal clue extraction & gentle date-window boost (distinguishing occurred_at vs recorded_at; never drops undated semantic hits).
  - L1 / ECHO-G1: Bounded 1-hop graph expansion over existing index edges (Top 5 seeds, max 1 hop, max +2 active candidates, never revives superseded history).
  - AS2: Update-candidate hints when a matched record participates in a supersedes/related chain (read-only pointers; never auto-supersedes canonical events).

Zero IO, zero network, zero extra LLM calls, no second memory authority.
"""
from __future__ import annotations

from datetime import date, timedelta
import re
from typing import Any

_MAX_SOURCE_GROUP = 8
DATE_YMD_RE = re.compile(r"\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b")
DATE_MD_CN_RE = re.compile(r"(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]")
DATE_MD_DASH_RE = re.compile(r"(?<!\d)(\d{1,2})-(\d{1,2})(?!\d)")


def _safe_date(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def _parse_iso_date(raw: Any) -> date | None:
    if not isinstance(raw, str) or len(raw) < 10:
        return None
    m = re.match(r"^(20\d{2})-(\d{2})-(\d{2})", raw.strip())
    if not m:
        return None
    return _safe_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))


def extract_time_clues(query: str, now_date: date | None = None) -> dict[str, Any]:
    """Extract explicit or relative temporal window clues from a natural-language query."""
    if not isinstance(query, str) or not query.strip():
        return {"mode": "none", "start": None, "end": None, "clues": []}
    today = now_date or date.today()
    dates: list[date] = []
    clues: list[str] = []

    for m in DATE_YMD_RE.finditer(query):
        d = _safe_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if d:
            dates.append(d)
            clues.append(d.isoformat())

    if not dates:
        for m in DATE_MD_CN_RE.finditer(query):
            d = _safe_date(today.year, int(m.group(1)), int(m.group(2)))
            if d:
                dates.append(d)
                clues.append(d.isoformat())
        for m in DATE_MD_DASH_RE.finditer(query):
            mo, dy = int(m.group(1)), int(m.group(2))
            if 1 <= mo <= 12 and 1 <= dy <= 31:
                d = _safe_date(today.year, mo, dy)
                if d:
                    dates.append(d)
                    clues.append(d.isoformat())

    if dates:
        return {
            "mode": "exact_date",
            "start": (min(dates) - timedelta(days=1)).isoformat(),
            "end": (max(dates) + timedelta(days=1)).isoformat(),
            "clues": sorted(set(clues)),
        }

    if "今天" in query or "今日" in query or "今晚" in query or "白天" in query:
        return {
            "mode": "relative_day",
            "start": (today - timedelta(days=1)).isoformat(),
            "end": today.isoformat(),
            "clues": ["today"],
        }
    if "昨天" in query or "昨晚" in query:
        y = today - timedelta(days=1)
        return {
            "mode": "relative_day",
            "start": (y - timedelta(days=1)).isoformat(),
            "end": today.isoformat(),
            "clues": ["yesterday"],
        }
    if "前天" in query:
        d2 = today - timedelta(days=2)
        return {
            "mode": "relative_day",
            "start": (d2 - timedelta(days=1)).isoformat(),
            "end": (d2 + timedelta(days=1)).isoformat(),
            "clues": ["day_before_yesterday"],
        }
    if any(tok in query for tok in ("最近", "近期", "这几天", "本周", "这周")):
        return {
            "mode": "recent_window",
            "start": (today - timedelta(days=7)).isoformat(),
            "end": today.isoformat(),
            "clues": ["recent_7d"],
        }
    if "上周" in query or "上星期" in query:
        return {
            "mode": "recent_window",
            "start": (today - timedelta(days=14)).isoformat(),
            "end": (today - timedelta(days=4)).isoformat(),
            "clues": ["last_week"],
        }
    return {"mode": "none", "start": None, "end": None, "clues": []}


def _build_index_maps(index: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], dict[str, set[str]], dict[str, set[str]]]:
    """Build read-only active entry map, 1-hop undirected relation map, and supersedes map."""
    active_by_id: dict[str, dict[str, Any]] = {}
    adjacency: dict[str, set[str]] = {}
    superseded_by: dict[str, set[str]] = {}

    def link(a: str, b: str) -> None:
        if a and b and a != b:
            adjacency.setdefault(a, set()).add(b)
            adjacency.setdefault(b, set()).add(a)

    source_buckets: dict[str, list[str]] = {}
    structured_ref_re = re.compile(r"^[A-Za-z0-9_.:/-]{10,180}$")
    for entry in index.get("active", []) or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("status", "active") != "active":
            continue
        ids = [r for r in (entry.get("record_ids") or []) if isinstance(r, str) and r]
        if not ids:
            continue
        rep_id = ids[0]
        for rid in ids:
            active_by_id[rid] = entry
        related = entry.get("related_records") or []
        supers = entry.get("supersedes") or []
        for rid in ids:
            for target in related:
                if isinstance(target, str) and target:
                    link(rid, target)
            for old_id in supers:
                if isinstance(old_id, str) and old_id:
                    link(rid, old_id)
                    superseded_by.setdefault(old_id, set()).add(rid)
        # Strict structured-ref allowlist only: skip generic Chinese/multi-session prose descriptions.
        for src in entry.get("sources") or []:
            if isinstance(src, str):
                s = src.strip()
                if structured_ref_re.match(s) and s not in ("synthetic", "dsh-web", "telegram", "chatgpt", "antigravity"):
                    source_buckets.setdefault("ref:" + s, []).append(rep_id)
        # Link sibling digest items from the exact same digest batch prefix.
        if rep_id.startswith("dsh-digest-batch-") and "-" in rep_id:
            batch_key = rep_id.rsplit("-", 1)[0]
            source_buckets.setdefault("batch:" + batch_key, []).append(rep_id)

    for bucket_ids in source_buckets.values():
        uniq = list(dict.fromkeys(bucket_ids))
        if 2 <= len(uniq) <= _MAX_SOURCE_GROUP:
            for i in range(len(uniq) - 1):
                link(uniq[i], uniq[i + 1])

    for entry in index.get("history", []) or []:
        if not isinstance(entry, dict):
            continue
        ids = [r for r in (entry.get("record_ids") or []) if isinstance(r, str) and r]
        replaced_by = entry.get("superseded_by") or []
        for rid in ids:
            for newer in replaced_by:
                if isinstance(newer, str) and newer:
                    superseded_by.setdefault(rid, set()).add(newer)
                    link(rid, newer)

    return active_by_id, adjacency, superseded_by


def _candidate_index_maps(index: dict[str, Any], candidates: list[dict[str, Any]]):
    """Limit edge work to one hop from any potential seed, before temporal ranking."""
    active = index.get("active") or []
    if not isinstance(active, list) or len(active) < 128 or not candidates:
        return _build_index_maps(index)
    keys = {rid for row in candidates for rid in row.get("record_ids") or ()}
    if not keys or len(keys) > 1024:
        return _build_index_maps(index)

    # If most rows already point to these keys a projection just adds work.
    # A sparse sample only chooses a builder. Both yield the same candidates.
    try:
        step = len(active) // 32
        dense = sum(1 for row in active[::step][:32] if isinstance(row, dict)
                    and (not keys.isdisjoint(row.get("related_records") or ())
                         or not keys.isdisjoint(row.get("supersedes") or ())))
        if dense >= 24:
            return _build_index_maps(index)
    except TypeError:
        return _build_index_maps(index)

    # Keep all active IDs for neighbor eligibility and last-row-wins lookup.
    # Only a group's first ID can be linked by a source or digest batch.
    by_id, sources, batches = {}, {}, {}
    rows = []
    for row in active:
        if not isinstance(row, dict) or row.get("status", "active") != "active":
            continue
        ids = row.get("record_ids") or ()
        if not ids:
            continue
        if not isinstance(ids, (list, tuple)):
            return _build_index_maps(index)
        for rid in ids:
            if not isinstance(rid, str) or not rid:
                return _build_index_maps(index)
            by_id[rid] = row
        rows.append(row)
        if ids[0] in keys:
            for src in row.get("sources") or ():
                if isinstance(src, str):
                    sources.setdefault(src.strip(), set())
            if ids[0].startswith("dsh-digest-batch-"):
                batches.setdefault(ids[0].rsplit("-", 1)[0], set())

    # A ninth distinct representative proves a bucket is over the existing cap.
    # Keep original row order. A row retained for any other reason is already
    # visible to every bucket when the original builder runs below.
    def keep(bucket, rep):
        if bucket is None or len(bucket) > _MAX_SOURCE_GROUP or rep in bucket:
            return False
        bucket.add(rep)
        return True

    selected = []
    try:
        for row in rows:
            ids = row["record_ids"]
            if (not keys.isdisjoint(ids)
                    or not keys.isdisjoint(row.get("related_records") or ())
                    or not keys.isdisjoint(row.get("supersedes") or ())):
                selected.append(row)
                continue
            rep = ids[0]
            if (batches and rep.startswith("dsh-digest-batch-")
                    and keep(batches.get(rep.rsplit("-", 1)[0]), rep)):
                selected.append(row)
                continue
            if sources:
                for src in row.get("sources") or ():
                    if isinstance(src, str) and keep(sources.get(src.strip()), rep):
                        selected.append(row)
                        break
        history = [row for row in index.get("history") or () if isinstance(row, dict)
                   and (not keys.isdisjoint(row.get("record_ids") or ())
                        or not keys.isdisjoint(row.get("superseded_by") or ()))]
    except TypeError:
        # Unhashable relation metadata is handled by the original type filters.
        return _build_index_maps(index)
    _, adjacency, updates = _build_index_maps({"active": selected, "history": history})
    return by_id, adjacency, updates


def _entry_date(entry: dict[str, Any]) -> date | None:
    return (
        _parse_iso_date(entry.get("occurred_at"))
        or _parse_iso_date(entry.get("last_recorded_at"))
        or _parse_iso_date(entry.get("recorded_at"))
    )


def enrich_ranked_candidates(
    index: dict[str, Any],
    base_result: dict[str, Any],
    query: str,
    *,
    limit: int = 5,
    max_seeds: int = 5,
    max_graph_extra: int = 1,
    min_seed_score: float = 0.02,
    now_date: date | None = None,
) -> dict[str, Any]:
    """Apply L2 temporal boost, L1/ECHO-G1 bounded 1-hop expansion, and AS2 update hints."""
    candidates = list(base_result.get("candidates") or [])
    active_by_id, adjacency, superseded_by = _candidate_index_maps(index, candidates)
    time_clues = extract_time_clues(query, now_date=now_date)
    start_d = _parse_iso_date(time_clues["start"])
    end_d = _parse_iso_date(time_clues["end"])

    enriched: list[dict[str, Any]] = []
    seen_groups: set[tuple[str, ...]] = set()
    for row in candidates:
        rids = tuple(row.get("record_ids") or ())
        if not rids:
            continue
        seen_groups.add(rids)
        entry = active_by_id.get(rids[0], {})
        ed = _entry_date(entry)
        score = float(row.get("fused_score", 0.0))
        retrieved_by = list(row.get("retrieved_by") or [])
        temporal_match = False
        if start_d and end_d and ed and start_d <= ed <= end_d:
            boost = 1.25 if time_clues["mode"] == "exact_date" else 1.15
            score = round(score * boost, 7)
            temporal_match = True
            if "temporal_boost" not in retrieved_by:
                retrieved_by.append("temporal_boost")
        item = {
            **row,
            "fused_score": score,
            "retrieved_by": retrieved_by,
            "temporal_match": temporal_match,
        }
        updates = sorted({
            u for rid in rids
            for u in superseded_by.get(rid, ())
            if u in active_by_id and u not in rids
        })
        if updates:
            item["update_candidates"] = updates[:3]
        enriched.append(item)

    enriched.sort(key=lambda r: (-float(r.get("fused_score", 0.0)), tuple(r.get("record_ids") or ())))

    graph_added: list[dict[str, Any]] = []
    if max_graph_extra > 0 and enriched:
        neighbor_scores: dict[tuple[str, ...], tuple[float, str]] = {}
        for seed in enriched[:max_seeds]:
            seed_score = float(seed.get("fused_score", 0.0))
            if seed_score < min_seed_score:
                continue
            seed_ids = seed.get("record_ids") or []
            for sid in seed_ids:
                for nb_id in adjacency.get(sid, ()):
                    nb_entry = active_by_id.get(nb_id)
                    if not nb_entry:
                        continue
                    nb_group = tuple(nb_entry.get("record_ids") or (nb_id,))
                    if nb_group in seen_groups:
                        continue
                    cand_score = round(seed_score * 0.55, 7)
                    prev = neighbor_scores.get(nb_group)
                    if prev is None or cand_score > prev[0]:
                        neighbor_scores[nb_group] = (cand_score, sid)
        ordered_nb = sorted(neighbor_scores.items(), key=lambda kv: (-kv[1][0], kv[0]))
        for nb_group, (nb_score, via_seed) in ordered_nb[:max_graph_extra]:
            seen_groups.add(nb_group)
            graph_added.append({
                "record_ids": list(nb_group),
                "fused_score": nb_score,
                "retrieved_by": ["graph_1hop"],
                "via_seed": via_seed,
                "relevance_verified": False,
                "temporal_match": False,
            })

    combined = enriched[: max(0, limit - len(graph_added))] + graph_added
    return {
        **base_result,
        "candidates": combined[:limit],
        "enrichment": {
            "temporal_mode": time_clues["mode"],
            "temporal_clues": time_clues["clues"],
            "graph_1hop_added": len(graph_added),
        },
        "candidate_only": True,
        "identity_verified": False,
    }
