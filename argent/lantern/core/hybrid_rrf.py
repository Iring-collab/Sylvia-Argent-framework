"""LANTERN P0 + P0.5: Cross-provider Weighted RRF, Strong-Entity 4th Channel,
Cross-Channel Authority Normalization, Cascading Supersede Propagation,
CRAG Raw-Signal Dual-Lock Gate, L1 hintOnly Protocol, and 4-Tier Provenance Envelope.

Pure Python (stdlib only), zero host/filesystem side effects.
Drop-in for repo/argent/lantern/core/hybrid_rrf.py (wired into memory_recall_mcp/service.py).
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

try:
    from .isotropy_frame import compute_oov_dual_lock, extract_lexical_terms as _extract_iso_terms
except ImportError:
    try:
        from argent.lantern.core.isotropy_frame import compute_oov_dual_lock, extract_lexical_terms as _extract_iso_terms
    except ImportError:
        try:
            from isotropy_frame import compute_oov_dual_lock, extract_lexical_terms as _extract_iso_terms
        except Exception:  # pragma: no cover
            compute_oov_dual_lock = None  # type: ignore
            _extract_iso_terms = None  # type: ignore

DEFAULT_RRF_K = 60

# Strong engineering symbol extractors (versions, ports, error codes, paths, hashes, identifiers)
_PATH_RE = re.compile(r"(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}")
_FILE_RE = re.compile(r"\b[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts|py|json|md|sql|sqlite|db|yml|yaml|sh|ps1|toml)\b")
_VERSION_RE = re.compile(r"\bv?\d+\.\d+(?:\.\d+){0,2}(?:-[A-Za-z0-9._-]+)?\b")
_ERROR_CODE_RE = re.compile(r"\b(?:ECHO|ERR|MO|HTTP|SQLITE|ARGENT|AEGIS|MCP)_[A-Z0-9_]{2,40}\b|\b0x[0-9a-fA-F]{4,16}\b")
_PORT_RE = re.compile(r"(?:(?:port|端口|localhost|127\.0\.0\.1)\s*(?:[:：]|是|为)?\s*)(\d{2,5})\b", re.IGNORECASE)
_HEX_HASH_RE = re.compile(r"\b(?=[0-9a-f]{7,40}\b)(?=.*[a-f])(?=.*\d)[0-9a-f]{7,40}\b")
_SNAKE_KEBAB_RE = re.compile(r"\b[a-zA-Z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)+\b")
_CAMEL_RE = re.compile(r"\b[a-z]+(?:[A-Z][a-z0-9]+)+\b|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b")
_NEGATION_RE = re.compile(
    r"(?:不要|禁止|取消|别再|不许|停止|严禁|不能|切勿|除了|排除|不再|instead of|do not|don't|never|forbid|disable|without)",
    re.IGNORECASE,
)
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
_ASCII_WORD_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9_.-]{1,}")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_POLICY_PATH = Path(__file__).resolve().parents[2] / "atlas" / "core" / "memory-policy.json"


def _load_policy() -> dict[str, Any]:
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

_LEX_STOP = set(_POLICY.get("cjk_stop_bigrams") or []) | set(_POLICY.get("ascii_stopwords") or [])

AUTHORITY_TIERS = {
    "L1_PRIMARY_RAW": 1,
    "L2_CONFIRMED_EVENT": 2,
    "L3_BELIEF_CARD": 3,
    "L4_DERIVED_SUMMARY": 4,
}


HIGH_DF_STOP_SET: frozenset[str] = frozenset(_POLICY.get("high_df_stop_terms") or [])

_PROTECTED_COMPANION_KINDS: frozenset[str] = frozenset(_POLICY.get("append_only_types") or [])
_ENGINEERING_CONFIG_TYPES: frozenset[str] = frozenset(_POLICY.get("engineering_config_types") or [])
_NORMATIVE_TYPES: frozenset[str] = frozenset(_POLICY.get("normative_types") or [])
_SACRED_EXEMPT_RE = re.compile(
    "|".join(_POLICY.get("sacred_exempt_patterns") or ["生日", "全忆永不删"]),
    re.IGNORECASE,
)
_NORMATIVE_PHRASE_RE = re.compile(
    "|".join(_POLICY.get("normative_phrase_patterns") or ["严禁", "禁止", "不得"])
)
_CONCRETE_ENTITY_PREFIXES: tuple[str, ...] = ("port:", "ver:", "err:", "hex:")


def extract_strong_entities(
    text: str,
    max_entities: int = 24,
    *,
    opts: dict[str, Any] | None = None,
) -> list[str]:
    """Extract normalized high-precision engineering symbols from query or candidate text."""
    raw = str(text or "")[:4000]
    if not raw.strip():
        return []
    stop_set: set[str] = set(HIGH_DF_STOP_SET)
    if isinstance(opts, dict):
        extra = opts.get("highDfStopSet") or opts.get("high_df_stop_set")
        if extra:
            stop_set.update(str(s).strip().lower() for s in extra if s)

    out: list[str] = []
    seen: set[str] = set()

    def _add(prefix: str, val: str) -> None:
        low = val.lower()
        if prefix in ("sym", "id") and low in stop_set:
            return
        norm = f"{prefix}:{low}"
        if len(val) < 3 or norm in seen or len(out) >= max_entities:
            return
        seen.add(norm)
        out.append(norm)

    for m in _PATH_RE.finditer(raw):
        parts = [p for p in m.group(0).split("/") if p]
        _add("file", "/".join(parts[-2:]) if len(parts) >= 2 else parts[0])
    for m in _FILE_RE.finditer(raw):
        _add("file", m.group(0))
    for m in _ERROR_CODE_RE.finditer(raw):
        _add("err", m.group(0))
    for m in _VERSION_RE.finditer(raw):
        _add("ver", m.group(0))
    for m in _PORT_RE.finditer(raw):
        _add("port", m.group(1))
    for m in _HEX_HASH_RE.finditer(raw):
        _add("hex", m.group(0)[:12])
    for m in _CAMEL_RE.finditer(raw):
        if len(m.group(0)) >= 6:
            _add("sym", m.group(0))
    for m in _SNAKE_KEBAB_RE.finditer(raw):
        tok = m.group(0)
        if len(tok) >= 5 and not _DATE_RE.match(tok):
            _add("id", tok)

    return out


def _extract_lexical_terms(text: str) -> set[str]:
    if _extract_iso_terms is not None:
        return set(_extract_iso_terms(str(text or "")[:2000], drop_stopwords=True)["all_terms"])
    raw = str(text or "").lower()[:2000]
    terms: set[str] = set()
    for m in _ASCII_WORD_RE.finditer(raw):
        tok = m.group(0).strip("._-")
        if len(tok) >= 2 and tok not in _LEX_STOP:
            terms.add(tok)
    for m in _CJK_RUN_RE.finditer(raw):
        run = m.group(0)
        for i in range(len(run) - 1):
            bg = run[i : i + 2]
            if bg not in _LEX_STOP:
                terms.add(bg)
    return terms


def compute_lexical_coverage(query: str, candidate_text: str) -> float:
    q_terms = _extract_lexical_terms(query)
    if not q_terms:
        return 0.0
    low = str(candidate_text or "").lower()
    if not low:
        return 0.0
    hits = sum(1 for t in q_terms if t in low)
    return round(hits / len(q_terms), 4)


def analyze_query_intent(query: str) -> dict[str, Any]:
    """Classify query intent in <0.5ms using pure regex to set adaptive RRF weights."""
    q = str(query or "").strip()
    entities = extract_strong_entities(q)
    has_negation = bool(_NEGATION_RE.search(q))
    symbol_priority = len(entities) > 0

    if symbol_priority:
        weights = {
            "events": 1.25,
            "m2_runtime": 1.10,
            "entity_exact": 1.35,
        }
        mode = "symbol_priority"
    else:
        weights = {
            "events": 1.20,
            "m2_runtime": 1.15,
            "entity_exact": 0.90,
        }
        mode = "semantic_balanced"

    return {
        "mode": mode,
        "entities": entities,
        "has_negation": has_negation,
        "weights": weights,
    }


def build_contextual_header(meta: dict[str, Any], text: str, for_embedding: bool = False) -> str:
    """Zero-LLM Contextual Header for display/BM25; returns pure body when for_embedding=True."""
    body = str(text or "")
    if for_embedding:
        return body.strip()
    date_str = str(meta.get("recorded_at") or meta.get("date") or meta.get("t") or "")[:10]
    src = str(meta.get("provider") or meta.get("source") or meta.get("ws") or "").strip()
    kind = str(meta.get("type") or meta.get("kind") or meta.get("role") or "").strip()
    topic = str(meta.get("topic") or meta.get("title") or "").strip()[:48]

    parts = []
    if date_str:
        parts.append(date_str)
    if src:
        parts.append(f"src:{src}")
    if kind:
        parts.append(f"type:{kind}")
    if topic:
        parts.append(f"topic:{topic}")
    header = f"[{' | '.join(parts)}] " if parts else ""
    return header + body


def classify_authority_tier(item: dict[str, Any]) -> dict[str, Any]:
    """Assign 4-tier provenance authority envelope (L1 > L2 > L3 > L4)."""
    provider = str(item.get("provider") or "").lower()
    kind = str(item.get("kind") or item.get("type") or "").lower()
    ref = str(item.get("reference") or item.get("ref") or item.get("ptr") or "")

    if ref.startswith(("log:", "v4log:", "session:")) or kind in ("raw", "primary_raw", "transcript"):
        tier = "L1_PRIMARY_RAW"
        note = "一手原始记录"
    elif provider == "events" or ref.startswith(("events:", "墨:")) or kind in ("decision", "event", "fact", "promise", "lead"):
        tier = "L2_CONFIRMED_EVENT"
        note = "权威事件/账本记录"
    elif provider == "dejavu" or kind in ("belief", "belief_card", "card"):
        tier = "L3_BELIEF_CARD"
        note = "派生信念卡（需挂一手溯源）"
    else:
        tier = "L4_DERIVED_SUMMARY"
        note = "派生摘要/索引（引用结论前建议核验一手原件）"

    lifecycle = str(item.get("lifecycle_status") or "active")
    superseded_by = item.get("superseded_by")
    return {
        "tier": tier,
        "authority_rank": AUTHORITY_TIERS[tier],
        "note": note,
        "ref": ref,
        "verified": bool(ref),
        "lifecycle_status": lifecycle,
        "superseded_by": superseded_by,
        "cascade_superseded": bool(item.get("cascade_superseded")),
    }


def _candidate_text_for_entity_match(item: dict[str, Any]) -> str:
    fields = [
        item.get("record_id"),
        item.get("reference"),
        item.get("title"),
        item.get("_internal_text"),
        item.get("snippet"),
        item.get("text"),
        item.get("summary"),
    ]
    return " ".join(str(f) for f in fields if f)


def _date_prefix(item: dict[str, Any]) -> str:
    raw = str(item.get("recorded_at") or item.get("date") or item.get("t") or "").strip()
    return raw[:10] if len(raw) >= 10 else ""


def classify_memory_primitives(item: dict[str, Any], h_topic: float = 0.0) -> dict[str, Any]:
    kind = str(item.get("type") or item.get("kind") or item.get("category") or "").strip().lower()
    explicit_mut = str(item.get("mutability") or "").strip().lower()
    text = " ".join(
        str(item.get(k) or "")
        for k in ("title", "heading", "content", "_internal_text", "snippet", "text", "summary")
    )
    if explicit_mut == "append_only" or kind in _PROTECTED_COMPANION_KINDS or (
        kind not in _ENGINEERING_CONFIG_TYPES and bool(_SACRED_EXEMPT_RE.search(text))
    ):
        mutability = "append_only"
    else:
        mutability = "supersede"

    explicit_scope = str(item.get("scope_level") or item.get("memory_scope") or "").strip().lower()
    if explicit_scope == "global" or kind in ("standing_rule", "core_persona", "hard_constraint") or h_topic >= 0.58:
        memory_scope = "global"
    else:
        memory_scope = "local"

    explicit_pol = str(item.get("polarity") or "").strip().lower()
    has_cond = bool(
        item.get("applicable_when") or item.get("applicableWhen")
        or item.get("not_applicable_when") or item.get("notApplicableWhen")
    )
    if explicit_pol == "normative" or kind in _NORMATIVE_TYPES or has_cond or bool(_NORMATIVE_PHRASE_RE.search(text)):
        polarity = "normative"
    else:
        polarity = "descriptive"

    return {
        "mutability": mutability,
        "memory_scope": memory_scope,
        "polarity": polarity,
        "is_append_only": mutability == "append_only",
        "is_normative": polarity == "normative",
        "is_global": memory_scope == "global",
    }


def evaluate_normative_condition(item: dict[str, Any], query_or_context: str | dict[str, Any] = "") -> dict[str, Any]:
    raw_excl = item.get("not_applicable_when") if "not_applicable_when" in item else item.get("notApplicableWhen")
    if not raw_excl:
        return {"applicable": True, "matched_exclusion": None}
    if isinstance(raw_excl, str):
        exclusions = [s.strip() for s in re.split(r"[|,，]", raw_excl) if s.strip()]
    elif isinstance(raw_excl, (list, tuple, set)):
        exclusions = [str(s).strip() for s in raw_excl if str(s).strip()]
    else:
        exclusions = []
    if not exclusions:
        return {"applicable": True, "matched_exclusion": None}

    if isinstance(query_or_context, dict):
        ctx_text = " ".join(
            str(query_or_context.get(k) or "")
            for k in ("query", "channel", "context", "mode", "environment")
        )
    else:
        ctx_text = str(query_or_context or "")
    norm_ctx = ctx_text.lower()
    if not norm_ctx:
        return {"applicable": True, "matched_exclusion": None}
    for excl in exclusions:
        if excl.lower() in norm_ctx:
            return {"applicable": False, "matched_exclusion": excl}
    return {"applicable": True, "matched_exclusion": None}


def _is_protected_companion(item: dict[str, Any]) -> bool:
    return classify_memory_primitives(item)["mutability"] == "append_only"


def _format_counterfactual_warning(old_label: str, valid_until: str, new_ref: str) -> str:
    date_part = valid_until or "此前"
    if new_ref:
        return f"[已废弃旧约束: {old_label} 已于 {date_part} 被 {new_ref} 替代]"
    return f"[已废弃旧约束: {old_label} 已于 {date_part} 作废]"


def _apply_cascading_supersede(
    items_by_ref: dict[str, dict[str, Any]],
    rrf_scores: dict[str, float],
    supersede_rules: list[dict[str, Any]] | None,
) -> None:
    """P0.5+Wave1 Precision Supersede Propagation (zero source_session collateral):
    1) Attenuate explicit superseded old_ref (0.2x) and mark lifecycle_status='superseded'.
    2) Protect companion/promise/append_only memories from non-exact cascading decay.
    3) Cascade-decay only on exact slot_key match (< valid_until) or exact concrete
       value-entity match (port:/ver:/err:/hex: or stale_values, excluding new_values).
    4) Attach ~15-token counterfactual_warning on superseded/cascade_superseded hits.
    5) Give replacement new_ref a modest authority lift (1.15x).
    """
    if not supersede_rules:
        return
    for rule in supersede_rules:
        if not isinstance(rule, dict):
            continue
        old_ref = str(rule.get("old_ref") or "").strip()
        new_ref = str(rule.get("new_ref") or "").strip()
        valid_until = str(rule.get("valid_until") or "").strip()[:10]
        rule_slot_key = str(rule.get("slot_key") or "").strip()
        concrete_entities = {
            str(e).lower()
            for e in (rule.get("entities") or [])
            if e and str(e).lower().startswith(_CONCRETE_ENTITY_PREFIXES)
        }
        stale_values = {
            str(v).strip().lower()
            for v in (rule.get("stale_values") or [])
            if v and str(v).strip()
        }
        new_values = {
            str(v).strip().lower()
            for v in (rule.get("new_values") or [])
            if v and str(v).strip()
        }
        for ne in (rule.get("new_entities") or []):
            s = str(ne).lower()
            if s.startswith(_CONCRETE_ENTITY_PREFIXES):
                new_values.add(s)
        old_label = (
            str(rule.get("old_label") or "").strip()
            or rule_slot_key
            or ", ".join(sorted(concrete_entities | stale_values))
            or old_ref
            or "旧约束"
        )
        warning = _format_counterfactual_warning(old_label, valid_until, new_ref)

        if old_ref and old_ref in items_by_ref:
            items_by_ref[old_ref]["lifecycle_status"] = "superseded"
            items_by_ref[old_ref]["superseded_by"] = new_ref or None
            items_by_ref[old_ref]["counterfactual_warning"] = warning
            rrf_scores[old_ref] = rrf_scores.get(old_ref, 0.0) * 0.2

        if new_ref and new_ref in items_by_ref:
            rrf_scores[new_ref] = rrf_scores.get(new_ref, 0.0) * 1.15

        if not valid_until or (not rule_slot_key and not concrete_entities and not stale_values):
            continue

        for ref, item in items_by_ref.items():
            if ref in (old_ref, new_ref):
                continue
            if _is_protected_companion(item):
                continue
            item_date = _date_prefix(item)
            if not item_date or item_date >= valid_until:
                continue

            item_slot = str(item.get("slot_key") or "").strip()
            slot_hit = bool(rule_slot_key and item_slot and item_slot == rule_slot_key)

            value_hit = False
            if concrete_entities or stale_values:
                cand_text = _candidate_text_for_entity_match(item)
                cand_entities = set(extract_strong_entities(cand_text))
                cand_low = cand_text.lower()
                has_stale_ent = bool(concrete_entities & cand_entities)
                has_stale_val = any(sv in cand_low for sv in stale_values)
                if has_stale_ent or has_stale_val:
                    has_new = any(
                        (nv in cand_entities) if ":" in nv else (nv in cand_low)
                        for nv in new_values
                    )
                    value_hit = not has_new

            if slot_hit or value_hit:
                item["lifecycle_status"] = "cascade_superseded"
                item["cascade_superseded"] = True
                item["superseded_by"] = new_ref or old_ref
                item["counterfactual_warning"] = warning
                rrf_scores[ref] = rrf_scores.get(ref, 0.0) * 0.25


def fuse_cross_provider_rrf(
    provider_buckets: dict[str, list[dict[str, Any]]],
    query: str,
    limit: int = 8,
    k: int = DEFAULT_RRF_K,
    supersede_rules: list[dict[str, Any]] | None = None,
    isotropy_frame: dict[str, Any] | Any | None = None,
    term_df_map: dict[str, int] | None = None,
    corpus_doc_count: int = 0,
    query_context: str | dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Dimensionless Weighted RRF across heterogeneous providers + strong-entity 4th channel
    + P0.5 cross-channel authority normalization + cascading supersede + CRAG dual-lock gate.
    """
    intent = analyze_query_intent(query)
    weights = intent["weights"]
    query_entities = set(intent["entities"])

    items_by_ref: dict[str, dict[str, Any]] = {}
    rrf_scores: dict[str, float] = {}
    channel_hits: dict[str, set[str]] = {}
    entity_matches: dict[str, list[str]] = {}

    # Channels 1..N: each provider ranked by its own internal order
    for provider_id, rows in provider_buckets.items():
        if not rows:
            continue
        w = weights.get(provider_id, 1.0)
        seen_in_provider: set[str] = set()
        rank = 0
        for row in rows:
            if not isinstance(row, dict):
                continue
            ref = str(row.get("reference") or f"{provider_id}:{row.get('record_id', rank)}")
            if ref in seen_in_provider:
                continue
            seen_in_provider.add(ref)
            rank += 1
            if ref not in items_by_ref:
                cloned = dict(row)
                cloned["raw_score"] = row.get("score")
                items_by_ref[ref] = cloned
            else:
                existing_item = items_by_ref[ref]
                if existing_item.get("z_score") is None and row.get("z_score") is not None:
                    existing_item["z_score"] = row["z_score"]
                if existing_item.get("whitened_score") is None and row.get("whitened_score") is not None:
                    existing_item["whitened_score"] = row["whitened_score"]
            rrf_scores[ref] = rrf_scores.get(ref, 0.0) + (w / (k + rank))
            channel_hits.setdefault(ref, set()).add(provider_id)

    # Independent 4th channel: strong-entity exact match ranking (dimensionless RRF)
    if query_entities and items_by_ref:
        entity_ranked: list[tuple[float, int, str, list[str]]] = []
        for ref, item in items_by_ref.items():
            cand_text = _candidate_text_for_entity_match(item)
            cand_entities = set(extract_strong_entities(cand_text))
            overlap = sorted(query_entities & cand_entities)
            if not overlap:
                low_text = cand_text.lower()
                overlap = sorted(
                    e for e in query_entities
                    if e.split(":", 1)[1] in low_text
                )
            if overlap:
                ratio = len(overlap) / len(query_entities)
                entity_ranked.append((ratio, len(overlap), ref, overlap))
        entity_ranked.sort(key=lambda x: (-x[0], -x[1], x[2]))
        w_ent = weights.get("entity_exact", 1.0)
        for pos, (_, _, ref, overlap) in enumerate(entity_ranked, start=1):
            rrf_scores[ref] = rrf_scores.get(ref, 0.0) + (w_ent / (k + pos))
            channel_hits.setdefault(ref, set()).add("entity_exact")
            entity_matches[ref] = overlap

    # P0.5 Cross-Channel Authority Normalization:
    # Confirmed authoritative records (L2 decision/fact/promise/lead) live in a single provider
    # ('events'), whereas derived chatter can accumulate multi-channel hits. Apply a bounded
    # normalization factor (1.22x) for active high-authority records with lexical or entity match.
    for ref, item in items_by_ref.items():
        if item.get("lifecycle_status") in ("superseded", "cascade_superseded"):
            continue
        prov = classify_authority_tier(item)
        kind = str(item.get("type") or item.get("kind") or "").lower()
        chans = channel_hits.get(ref, set())
        if prov["tier"] == "L2_CONFIRMED_EVENT" and kind in ("decision", "fact", "promise", "lead"):
            if len(chans) == 1:
                lex_cov = compute_lexical_coverage(query, _candidate_text_for_entity_match(item))
                if lex_cov >= 0.25 or ref in entity_matches:
                    rrf_scores[ref] = rrf_scores.get(ref, 0.0) * 1.22
                    item["authority_normalized"] = True

    # P0.5 Cascading Supersede Propagation
    _apply_cascading_supersede(items_by_ref, rrf_scores, supersede_rules)

    # Wave 2 Normative Negative Routing (notApplicableWhen) + Z-score attachment
    noise_mean = float(
        (isotropy_frame.noise_mean if hasattr(isotropy_frame, "noise_mean") else isotropy_frame.get("noise_mean", 0.0))
        if isotropy_frame is not None else 0.0
    )
    noise_std = max(
        float(
            (isotropy_frame.noise_std if hasattr(isotropy_frame, "noise_std") else isotropy_frame.get("noise_std", 0.074))
            if isotropy_frame is not None else 0.074
        ),
        1e-4,
    )
    cond_target = query_context if query_context is not None else query
    for ref, item in items_by_ref.items():
        cond = evaluate_normative_condition(item, cond_target)
        if not cond["applicable"]:
            rrf_scores[ref] = rrf_scores.get(ref, 0.0) * 0.15
            item["not_applicable_routed"] = True
            item["matched_exclusion"] = cond["matched_exclusion"]
        if item.get("z_score") is None and isotropy_frame is not None:
            sim_val = item.get("whitened_score")
            if sim_val is None:
                sim_val = item.get("similarity")
            if isinstance(sim_val, (int, float)):
                item["z_score"] = round((float(sim_val) - noise_mean) / noise_std, 4)

    # Order by fused RRF score desc, multi-channel agreement desc, authority tier asc, ref asc
    ordered_refs = sorted(
        rrf_scores.keys(),
        key=lambda ref: (
            -round(rrf_scores[ref], 9),
            -len(channel_hits.get(ref, ())),
            classify_authority_tier(items_by_ref[ref])["authority_rank"],
            ref,
        ),
    )

    fused_results: list[dict[str, Any]] = []
    for pos, ref in enumerate(ordered_refs[:limit], start=1):
        item = dict(items_by_ref[ref])
        cand_text = _candidate_text_for_entity_match(item)
        item["score"] = round(rrf_scores[ref], 7)
        item["rrf_rank"] = pos
        item["rrf_channels"] = sorted(channel_hits.get(ref, set()))
        item["lexical_coverage"] = compute_lexical_coverage(query, cand_text)
        if ref in entity_matches:
            item["matched_entities"] = entity_matches[ref]
        item["provenance"] = classify_authority_tier(item)
        fused_results.append(item)

    gate = evaluate_crag_gate(
        fused_results,
        intent,
        total_candidates=len(rrf_scores),
        query=query,
        term_df_map=term_df_map,
        corpus_doc_count=corpus_doc_count,
        noise_std=noise_std if isotropy_frame is not None else None,
    )
    return {
        "results": fused_results,
        "intent": intent,
        "gate": gate,
        "delivery_mode": gate["delivery_mode"],
        "rrf_k": k,
        "total_candidates": len(rrf_scores),
    }


def evaluate_crag_gate(
    results: list[dict[str, Any]],
    intent: dict[str, Any],
    total_candidates: int = 0,
    *,
    query: str = "",
    term_df_map: dict[str, int] | None = None,
    corpus_doc_count: int = 0,
    noise_std: float | None = None,
) -> dict[str, Any]:
    """Wave 2 CRAG Dimensionless Z-score + 2-gram OOV Dual-Lock Gate + L1 hintOnly protocol."""
    if not results:
        return {
            "confidence": "abstain",
            "delivery_mode": "none",
            "gate_reason": "no_candidates_returned",
            "rerank_recommended": False,
        }

    top = results[0]
    top_channels = set(top.get("rrf_channels") or [])
    top_score = float(top.get("score") or 0.0)
    tail_score = float(results[-1].get("score") or 0.0) if len(results) > 1 else 0.0
    spread = top_score - tail_score

    lex_cov = float(top.get("lexical_coverage") or 0.0)
    has_entity_hit = "entity_exact" in top_channels
    has_genuine_ppr = bool(
        top.get("ppr_bridge_normalized")
        or ("ppr" in top_channels and float(top.get("ppr_score") or top.get("raw_score") or 0.0) >= 0.05)
    )
    raw_val = top.get("raw_score")
    raw_num = float(raw_val) if isinstance(raw_val, (int, float)) else 0.0
    z_val = top.get("z_score")
    z_score = float(z_val) if isinstance(z_val, (int, float)) else None
    whitened_val = top.get("whitened_score")
    if whitened_val is None:
        whitened_val = top.get("similarity")
    whitened_score = float(whitened_val) if isinstance(whitened_val, (int, float)) else None
    rerank_val = top.get("rerank_score")
    rerank_score = float(rerank_val) if isinstance(rerank_val, (int, float)) else None
    has_text_body = bool(
        top.get("_internal_text") or top.get("text") or top.get("snippet") or top.get("summary") or top.get("title")
    )

    # Lock 1: CJK 2-gram / rare-term OOV Dual-Lock CRAG
    if query and term_df_map and compute_oov_dual_lock is not None:
        oov = compute_oov_dual_lock(
            query,
            results[:3],
            term_df_map=term_df_map,
            corpus_doc_count=corpus_doc_count,
            top1_z_score=z_score,
            top1_whitened_score=whitened_score,
            noise_std=noise_std,
            top1_rerank_score=rerank_score,
            has_entity_hit=has_entity_hit,
            has_genuine_ppr=has_genuine_ppr,
        )
        if oov.get("triggered"):
            return {
                "confidence": "abstain",
                "delivery_mode": "none",
                "gate_reason": "crag_oov_dual_lock_abstain",
                "rerank_recommended": False,
                "oov_dual_lock": oov,
            }

    # Lock 2: Dimensionless Z-score confidence floor (with raw fallback when z_score absent)
    if has_text_body and not has_entity_hit and lex_cov == 0.0:
        if z_score is not None:
            if z_score < 2.2:
                return {
                    "confidence": "abstain",
                    "delivery_mode": "none",
                    "gate_reason": "zscore_dual_lock_below_abstain_floor",
                    "rerank_recommended": False,
                }
        elif raw_num < 0.03:
            return {
                "confidence": "abstain",
                "delivery_mode": "none",
                "gate_reason": "dual_lock_zero_lexical_and_weak_raw_signal",
                "rerank_recommended": False,
            }

    if intent.get("has_negation"):
        return {
            "confidence": "ambiguous",
            "delivery_mode": "hintOnly",
            "gate_reason": "negation_detected_verify_polarity",
            "rerank_recommended": True,
        }

    if intent.get("mode") == "symbol_priority":
        if has_entity_hit:
            return {
                "confidence": "high",
                "delivery_mode": "full",
                "gate_reason": "strong_entity_exact_agreement",
                "rerank_recommended": False,
            }
        return {
            "confidence": "ambiguous",
            "delivery_mode": "hintOnly",
            "gate_reason": "symbol_query_without_exact_entity_hit",
            "rerank_recommended": True,
        }

    if len(top_channels) >= 2 or (z_score is not None and z_score >= 4.5 and lex_cov >= 0.15):
        return {
            "confidence": "high",
            "delivery_mode": "full",
            "gate_reason": "multi_channel_agreement" if len(top_channels) >= 2 else "zscore_high_confidence_agreement",
            "rerank_recommended": False,
        }

    if total_candidates >= 5 and spread < 0.0015:
        return {
            "confidence": "ambiguous",
            "delivery_mode": "hintOnly",
            "gate_reason": "flat_score_distribution",
            "rerank_recommended": True,
        }

    if has_text_body and lex_cov < 0.15 and not has_entity_hit:
        if z_score is not None and z_score < 3.8:
            return {
                "confidence": "ambiguous",
                "delivery_mode": "hintOnly",
                "gate_reason": "zscore_dual_lock_ambiguous_band",
                "rerank_recommended": True,
            }
        if z_score is None:
            return {
                "confidence": "ambiguous",
                "delivery_mode": "hintOnly",
                "gate_reason": "dual_lock_low_lexical_coverage",
                "rerank_recommended": True,
            }

    return {
        "confidence": "high",
        "delivery_mode": "full",
        "gate_reason": "single_channel_ranked_hit",
        "rerank_recommended": False,
    }
