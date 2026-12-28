"""LANTERN P0 + P0.5: Cross-provider Weighted RRF, Strong-Entity 4th Channel,
Cross-Channel Authority Normalization, Cascading Supersede Propagation,
CRAG Raw-Signal Dual-Lock Gate, L1 hintOnly Protocol, and 4-Tier Provenance Envelope.

Optional #188 Rust n-gram counts with the original Python fallback.
Drop-in for repo/argent/lantern/core/hybrid_rrf.py (wired into memory_recall_mcp/service.py).
"""

from __future__ import annotations

import json
import math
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
    "|".join(_POLICY.get("sacred_exempt_patterns") or ["生日", "永久保留"]),
    re.IGNORECASE,
)
_NORMATIVE_PHRASE_RE = re.compile(
    "|".join(_POLICY.get("normative_phrase_patterns") or ["严禁", "禁止", "不得"])
)
_CONCRETE_ENTITY_PREFIXES: tuple[str, ...] = ("port:", "ver:", "err:", "hex:")

_CONDITION_DIMENSION_GROUPS: dict[str, dict[str, list[str]]] = _POLICY.get("condition_dimension_groups") or {}
_HYGIENE_SYSTEM_SESSION_PREFIXES: tuple[str, ...] = tuple(
    str(p).lower() for p in (_POLICY.get("hygiene_system_session_prefixes") or [])
)
_HYGIENE_INJECTION_REGEXES: list[re.Pattern[str]] = []
for _pat in (_POLICY.get("hygiene_injection_patterns") or []):
    try:
        _HYGIENE_INJECTION_REGEXES.append(re.compile(_pat, re.IGNORECASE | re.MULTILINE))
    except re.error:
        pass
_HYGIENE_TRANSCRIPT_REGEXES: list[re.Pattern[str]] = []
for _pat in (_POLICY.get("hygiene_transcript_patterns") or []):
    try:
        _HYGIENE_TRANSCRIPT_REGEXES.append(re.compile(_pat, re.IGNORECASE))
    except re.error:
        pass
_MULTI_SPEAKER_LINE_RE = re.compile(
    r"^(?:\[\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?[^\]]*\]\s*|\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?(User|Assistant|System|Human|AI|QQ|TG|Telegram|群友(?:[·・][^\s:：]{1,20})?|助手|用户)\s*[:：]\s+\S+",
    re.IGNORECASE,
)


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

    # Automatic digest batches are L4 even when physically stored as events.
    # Match the canonical event ID, not prose, kind, or a caller-supplied tier.
    event_id = (
        ref.split(":", 1)[1] if ref.startswith("events:")
        else str(item.get("record_id") or "") if provider == "events" else ""
    )
    if event_id.startswith(("sv-digest-batch-", "dsh-digest-")):
        tier = "L4_DERIVED_SUMMARY"
        note = "自动批次摘要（需回源核验，不是权威事件）"
    elif ref.startswith(("log:", "v4log:", "session:")) or kind in ("raw", "primary_raw", "transcript"):
        tier = "L1_PRIMARY_RAW"
        note = "一手原始记录"
    elif provider == "events" or ref.startswith("events:") or kind in ("decision", "event", "fact", "promise", "lead"):
        tier = "L2_CONFIRMED_EVENT"
        note = "权威事件记录"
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


def _parse_condition_list(raw: Any) -> list[str]:
    if not raw:
        return []
    if isinstance(raw, str):
        return [s.strip() for s in re.split(r"[|,，]", raw) if s.strip()]
    if isinstance(raw, (list, tuple, set)):
        return [str(s).strip() for s in raw if str(s).strip()]
    return []


def _parse_primitives_from_note(note: str = "") -> dict[str, Any]:
    raw = str(note or "")
    out: dict[str, Any] = {}
    if not raw:
        return out
    m_mut = re.search(r"mutability=([a-z_]+)", raw, re.IGNORECASE)
    if m_mut:
        out["mutability"] = m_mut.group(1).lower()
    m_naw = re.search(r"not_applicable_when=([^;\n]+)", raw, re.IGNORECASE)
    if m_naw:
        out["not_applicable_when"] = _parse_condition_list(m_naw.group(1))
    m_aw = re.search(r"(?:^|[;\s])applicable_when=([^;\n]+)", raw, re.IGNORECASE)
    if m_aw:
        out["applicable_when"] = _parse_condition_list(m_aw.group(1))
    return out


def _alias_matches_text(alias: str, norm_text: str) -> bool:
    low = str(alias or "").strip().lower()
    if not low or not norm_text:
        return False
    if re.fullmatch(r"[a-z0-9_.-]+", low):
        return bool(re.search(rf"(?:^|[^a-z0-9_-]){re.escape(low)}(?:$|[^a-z0-9_-])", norm_text, re.IGNORECASE))
    return low in norm_text


def classify_memory_primitives(item: dict[str, Any], h_topic: float = 0.0) -> dict[str, Any]:
    kind = str(item.get("type") or item.get("kind") or item.get("category") or "").strip().lower()
    note_meta = _parse_primitives_from_note(str(item.get("note") or ""))
    explicit_mut = str(item.get("mutability") or note_meta.get("mutability") or "").strip().lower()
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
        item.get("applicable_when") or item.get("applicableWhen") or note_meta.get("applicable_when")
        or item.get("not_applicable_when") or item.get("notApplicableWhen") or note_meta.get("not_applicable_when")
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
    note_meta = _parse_primitives_from_note(str(item.get("note") or ""))
    raw_excl = (
        item.get("not_applicable_when")
        if item.get("not_applicable_when") is not None
        else item.get("notApplicableWhen", note_meta.get("not_applicable_when"))
    )
    raw_allow = (
        item.get("applicable_when")
        if item.get("applicable_when") is not None
        else item.get("applicableWhen", note_meta.get("applicable_when"))
    )
    exclusions = _parse_condition_list(raw_excl)
    whitelists = _parse_condition_list(raw_allow)
    if not exclusions and not whitelists:
        return {"applicable": True, "matched_exclusion": None, "matched_dimension": None, "reason": None}

    if isinstance(query_or_context, dict):
        tags = query_or_context.get("tags")
        tag_str = " ".join(str(t) for t in tags) if isinstance(tags, (list, tuple)) else ""
        ctx_text = " ".join(
            str(query_or_context.get(k) or "")
            for k in ("query", "channel", "context", "mode", "environment")
        ) + (" " + tag_str if tag_str else "")
    else:
        ctx_text = str(query_or_context or "")
    norm_ctx = ctx_text.lower().strip()
    if not norm_ctx:
        return {"applicable": True, "matched_exclusion": None, "matched_dimension": None, "reason": None}

    for excl in exclusions:
        low = excl.lower()
        if not low:
            continue
        hit = (
            _alias_matches_text(low, norm_ctx)
            if (re.fullmatch(r"[a-z0-9_.-]+", low) and len(low) <= 4)
            else (low in norm_ctx)
        )
        if hit:
            return {
                "applicable": False,
                "matched_exclusion": excl,
                "matched_dimension": None,
                "reason": "blacklist_exclusion",
            }

    if whitelists and isinstance(_CONDITION_DIMENSION_GROUPS, dict):
        allowed_by_dim: dict[str, set[str]] = {}
        for tok in whitelists:
            tok_low = tok.lower()
            for dimension, members in _CONDITION_DIMENSION_GROUPS.items():
                if not isinstance(members, dict):
                    continue
                for member_key, aliases in members.items():
                    all_names = [member_key, *(aliases if isinstance(aliases, list) else [])]
                    if any(
                        (n_low := str(name or "").strip().lower())
                        and (tok_low == n_low or _alias_matches_text(n_low, tok_low))
                        for name in all_names
                    ):
                        allowed_by_dim.setdefault(dimension, set()).add(member_key)

        for dimension, allowed_set in allowed_by_dim.items():
            members = _CONDITION_DIMENSION_GROUPS.get(dimension)
            if not isinstance(members, dict):
                continue
            mentioned_allowed = False
            mentioned_siblings: list[str] = []
            for member_key, aliases in members.items():
                all_names = [member_key, *(aliases if isinstance(aliases, list) else [])]
                if not any(_alias_matches_text(str(name), norm_ctx) for name in all_names):
                    continue
                if member_key in allowed_set:
                    mentioned_allowed = True
                else:
                    mentioned_siblings.append(member_key)
            if mentioned_siblings and not mentioned_allowed:
                return {
                    "applicable": False,
                    "matched_exclusion": f"applicable_when:{dimension}:{mentioned_siblings[0]}",
                    "matched_dimension": dimension,
                    "reason": "whitelist_sibling_mismatch",
                }

    return {"applicable": True, "matched_exclusion": None, "matched_dimension": None, "reason": None}


def classify_frame_content_hygiene(
    text: str = "",
    *,
    session_id: str = "",
    role: str = "",
    type: str = "",
) -> dict[str, Any]:
    raw_text = str(text or "")
    sid = str(session_id or "").strip().lower()
    norm_role = str(role or "").strip().lower()
    norm_type = str(type or "").strip().lower()
    is_inj_match = any(rx.search(raw_text) for rx in _HYGIENE_INJECTION_REGEXES)

    if sid and any(sid.startswith(prefix) for prefix in _HYGIENE_SYSTEM_SESSION_PREFIXES):
        if norm_role == "user" or norm_type == "user" or is_inj_match:
            return {
                "content_class": "injection",
                "contentClass": "injection",
                "reason": "system_wrapper_session",
                "quarantine_recommended": True,
                "quarantineRecommended": True,
            }

    if is_inj_match:
        return {
            "content_class": "injection",
            "contentClass": "injection",
            "reason": "prompt_wrapper_or_injection_block",
            "quarantine_recommended": True,
            "quarantineRecommended": True,
        }

    is_sacred = norm_type in _PROTECTED_COMPANION_KINDS or bool(_SACRED_EXEMPT_RE.search(raw_text))
    if not is_sacred and raw_text:
        is_assistant_turn = norm_role == "assistant" or norm_type == "assistant"
        lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
        if len(lines) >= 5:
            transcript_hits = 0
            speaker_lines = 0
            speakers: set[str] = set()
            for ln in lines:
                if any(rx.search(ln) for rx in _HYGIENE_TRANSCRIPT_REGEXES):
                    transcript_hits += 1
                sp_m = _MULTI_SPEAKER_LINE_RE.match(ln)
                if sp_m:
                    speaker_lines += 1
                    speakers.add(sp_m.group(1).lower())
            hit_transcript = (
                transcript_hits >= 8
                if is_assistant_turn
                else (transcript_hits >= 5 or (speaker_lines >= 5 and len(speakers) >= 2))
            )
            if hit_transcript:
                return {
                    "content_class": "secondhand_transcript",
                    "contentClass": "secondhand_transcript",
                    "reason": "pasted_log_or_transcript_dump",
                    "quarantine_recommended": True,
                    "quarantineRecommended": True,
                }

    return {
        "content_class": "dialogue",
        "contentClass": "dialogue",
        "reason": None,
        "quarantine_recommended": False,
        "quarantineRecommended": False,
    }


def _is_protected_companion(item: dict[str, Any]) -> bool:
    return classify_memory_primitives(item)["mutability"] == "append_only"


def _format_counterfactual_warning(old_label: str, valid_until: str, new_ref: str) -> str:
    date_part = valid_until or "此前"
    if new_ref:
        return f"[已废弃旧约束: {old_label} 已于 {date_part} 被 {new_ref} 替代]"
    return f"[已废弃旧约束: {old_label} 已于 {date_part} 作废]"


def normalize_supersede_scope_bucket(raw_scope: Any) -> str | None:
    s = str(raw_scope or "").strip().lower()
    if not s:
        return None
    if s in ("private", "self", "owner", "private_owner"):
        return "private_owner"
    return s


_normalize_supersede_scope_bucket = normalize_supersede_scope_bucket


def _extract_item_scope_bucket(obj: dict[str, Any] | None) -> str | None:
    if not isinstance(obj, dict):
        return None
    for k in ("scope", "scope_id", "scopeId", "audience_scope", "audienceScope", "memory_scope", "memoryScope", "audience"):
        val = obj.get(k)
        if val is not None and str(val).strip():
            norm = normalize_supersede_scope_bucket(val)
            if k in ("memory_scope", "memoryScope") and norm in ("local", "global"):
                continue
            return norm
    return None


def _scopes_compatible_for_supersede(
    rule: dict[str, Any],
    target_item: dict[str, Any] | None,
    items_by_ref: dict[str, dict[str, Any]] | None = None,
) -> bool:
    target_scope = _extract_item_scope_bucket(target_item)
    rule_scope = _extract_item_scope_bucket(rule)
    if not rule_scope and isinstance(items_by_ref, dict):
        new_ref = str(rule.get("new_ref") or "").strip()
        old_ref = str(rule.get("old_ref") or "").strip()
        if new_ref and new_ref in items_by_ref:
            rule_scope = _extract_item_scope_bucket(items_by_ref[new_ref])
        if not rule_scope and old_ref and old_ref in items_by_ref:
            rule_scope = _extract_item_scope_bucket(items_by_ref[old_ref])
    if (target_scope and target_scope.startswith("public:")) or (rule_scope and rule_scope.startswith("public:")):
        return rule_scope == target_scope
    if not target_scope or not rule_scope:
        return True
    return rule_scope == target_scope


def _compute_supersede_depths(
    refs: list[str] | set[str],
    items_by_ref: dict[str, dict[str, Any]],
    edges: dict[str, set[str]],
) -> dict[str, int]:
    memo: dict[str, int] = {}
    sup_states = ("superseded", "cascade_superseded")

    def _dfs(ref: str, visiting: set[str]) -> int:
        if ref in memo:
            return memo[ref]
        item = items_by_ref.get(ref)
        if not item or item.get("lifecycle_status") not in sup_states:
            memo[ref] = 0
            return 0
        outs = edges.get(ref)
        if not outs or ref in visiting or len(visiting) >= 16:
            memo[ref] = 1
            return 1
        visiting.add(ref)
        max_child = 0
        for nxt in outs:
            if nxt in visiting:
                continue
            d = _dfs(nxt, visiting) if nxt in items_by_ref else 0
            if d > max_child:
                max_child = d
        visiting.remove(ref)
        memo[ref] = max_child + 1
        return memo[ref]

    for r in refs:
        _dfs(r, set())
    return memo


def _apply_cascading_supersede(
    items_by_ref: dict[str, dict[str, Any]],
    rrf_scores: dict[str, float],
    supersede_rules: list[dict[str, Any]] | None,
) -> dict[str, set[str]]:
    """P0.5+Wave1 Precision Supersede Propagation (zero source_session collateral):
    1) Attenuate explicit superseded old_ref (0.2x) and mark lifecycle_status='superseded'.
    2) Protect companion/promise/append_only memories from non-exact cascading decay.
    3) Cascade-decay only on exact slot_key match (< valid_until) or exact concrete
       value-entity match (port:/ver:/err:/hex: or stale_values, excluding new_values).
    4) Attach ~15-token counterfactual_warning on superseded/cascade_superseded hits.
    5) Give replacement new_ref a modest authority lift (1.15x).
    """
    edges: dict[str, set[str]] = {}
    if not supersede_rules:
        return edges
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
            old_item = items_by_ref[old_ref]
            if (
                not _is_protected_companion(old_item)
                and _scopes_compatible_for_supersede(rule, old_item, items_by_ref)
                and (not new_ref or new_ref not in items_by_ref or _scopes_compatible_for_supersede(old_item, items_by_ref[new_ref]))
            ):
                old_item["lifecycle_status"] = "superseded"
                old_item["superseded_by"] = new_ref or None
                old_item["counterfactual_warning"] = warning
                rrf_scores[old_ref] = rrf_scores.get(old_ref, 0.0) * 0.2
                if new_ref and new_ref != old_ref:
                    edges.setdefault(old_ref, set()).add(new_ref)

        if new_ref and new_ref in items_by_ref:
            if not old_ref or old_ref not in items_by_ref or _scopes_compatible_for_supersede(rule, items_by_ref[new_ref], items_by_ref):
                rrf_scores[new_ref] = rrf_scores.get(new_ref, 0.0) * 1.15

        if not valid_until or (not rule_slot_key and not concrete_entities and not stale_values):
            continue

        for ref, item in items_by_ref.items():
            if ref in (old_ref, new_ref):
                continue
            if _is_protected_companion(item):
                continue
            if not _scopes_compatible_for_supersede(rule, item, items_by_ref):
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
                target_succ = new_ref or old_ref
                if target_succ and target_succ != ref:
                    edges.setdefault(ref, set()).add(target_succ)
    return edges


_SEQ_PTR_RE = re.compile(r"^(.*)#seq=(\d+)$")


def _extract_text_bigrams(text: str) -> set[str]:
    s = re.sub(r"\s+", " ", str(text or "").lower()).strip()
    grams: set[str] = set()
    if not s:
        return grams
    for m in _CJK_RUN_RE.finditer(s):
        run = m.group(0)
        for i in range(len(run) - 1):
            grams.add(run[i : i + 2])
    words = re.findall(r"[a-z0-9_.-]{2,}", s)
    for i, w in enumerate(words):
        grams.add(w)
        if i + 1 < len(words):
            grams.add(f"{w}_{words[i + 1]}")
    return grams


def _bigram_jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    if len(a) > len(b):
        a, b = b, a
    inter = sum(1 for g in a if g in b)
    union = len(a) + len(b) - inter
    return inter / union if union > 0 else 0.0


def pack_tail_with_edge_pairs(
    ordered_items: list[dict[str, Any]],
    *,
    limit: int = 10,
    pair_edges: list[dict[str, Any]] | None = None,
    enable_pair_packing: bool | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    eff_limit = max(1, int(limit or 10))
    should_enable = enable_pair_packing is True or (enable_pair_packing is not False and eff_limit >= 6)
    base_results = ordered_items[:eff_limit]

    item_by_ref: dict[str, dict[str, Any]] = {}
    rank_idx_by_ref: dict[str, int] = {}
    for idx, it in enumerate(ordered_items):
        ref = str(it.get("reference") or it.get("ptr") or "")
        if ref:
            item_by_ref[ref] = it
            rank_idx_by_ref[ref] = idx

    valid_edges: list[dict[str, Any]] = []
    seen_edges: set[tuple[str, str]] = set()

    def _is_active(it: dict[str, Any]) -> bool:
        return (
            int(it.get("supersede_depth") or 0) == 0
            and not it.get("not_applicable_routed")
            and it.get("lifecycle_status") not in ("superseded", "cascade_superseded")
        )

    def _add_edge(frm: str, to: str, kind: str, weight: Any) -> None:
        if not frm or not to or frm == to:
            return
        it_a = item_by_ref.get(frm)
        it_b = item_by_ref.get(to)
        if not it_a or not it_b:
            return
        if not _is_active(it_a) or not _is_active(it_b):
            return
        if not _scopes_compatible_for_supersede(it_a, it_b):
            return
        key = (frm, to) if frm < to else (to, frm)
        if key in seen_edges:
            return
        seen_edges.add(key)
        try:
            w = max(0.0, min(1.0, float(weight)))
        except (TypeError, ValueError):
            w = 0.7
        valid_edges.append({"from": frm, "to": to, "kind": kind or "adjacent", "weight": w})

    if pair_edges:
        for e in pair_edges:
            if isinstance(e, dict) and e.get("from") and e.get("to"):
                _add_edge(str(e["from"]), str(e["to"]), str(e.get("kind") or "adjacent"), e.get("weight", 0.7))

    seq_groups: dict[str, list[tuple[int, str]]] = {}
    for ref in item_by_ref:
        m = _SEQ_PTR_RE.match(ref)
        if m:
            seq_groups.setdefault(m.group(1), []).append((int(m.group(2)), ref))
    for arr in seq_groups.values():
        arr.sort(key=lambda x: x[0])
        for i in range(len(arr) - 1):
            if arr[i + 1][0] == arr[i][0] + 1:
                _add_edge(arr[i][1], arr[i + 1][1], "adjacent", 0.70)

    batch_re = re.compile(r"^(.*-\d{8}T\d{4}-[0-9a-f]{8,})-(\d+)$", re.I)
    batch_groups: dict[str, list[tuple[int, str]]] = {}
    for ref in item_by_ref:
        m = batch_re.match(ref)
        if m:
            batch_groups.setdefault(m.group(1), []).append((int(m.group(2)), ref))
    for arr in batch_groups.values():
        arr.sort(key=lambda x: x[0])
        for i in range(len(arr) - 1):
            if arr[i + 1][0] == arr[i][0] + 1:
                _add_edge(arr[i][1], arr[i + 1][1], "adjacent", 0.72)

    if not should_enable or not valid_edges:
        final_set = {str(it.get("reference") or it.get("ptr") or "") for it in base_results}
        links = [{**e, "inFinal": (e["from"] in final_set and e["to"] in final_set), "won": False} for e in valid_edges]
        return base_results, links

    active_pool = [it for it in ordered_items if _is_active(it)]
    if len(active_pool) <= 1:
        final_set = {str(it.get("reference") or it.get("ptr") or "") for it in base_results}
        links = [{**e, "inFinal": (e["from"] in final_set and e["to"] in final_set), "won": False} for e in valid_edges]
        return base_results, links

    target_active = min(eff_limit, len(active_pool))
    protected_count = min(len(active_pool), max(1, (eff_limit * 2) // 3))
    selected: list[dict[str, Any]] = []
    selected_set: set[str] = set()
    for i in range(protected_count):
        it = active_pool[i]
        ref = str(it.get("reference") or it.get("ptr") or "")
        selected.append(it)
        selected_set.add(ref)

    max_active_score = max([float(it.get("score") or 0.0) for it in active_pool] + [1e-9])
    v_score: dict[str, float] = {}
    bigrams: dict[str, set[str]] = {}
    for it in active_pool:
        ref = str(it.get("reference") or it.get("ptr") or "")
        v_score[ref] = max(0.0, float(it.get("score") or 0.0) / max_active_score)
        bigrams[ref] = _extract_text_bigrams(_candidate_text_for_entity_match(it))

    active_set = set(v_score.keys())
    active_edges = [e for e in valid_edges if e["from"] in active_set and e["to"] in active_set]

    won_edge_keys: set[tuple[str, str]] = set()


    rem = target_active - len(selected)
    while rem > 0:
        u_score: dict[str, float] = {}
        for it in active_pool:
            ref = str(it.get("reference") or it.get("ptr") or "")
            if ref in selected_set:
                continue
            bg_i = bigrams[ref]
            sim_max = 0.0
            for y in selected:
                y_ref = str(y.get("reference") or y.get("ptr") or "")
                s = _bigram_jaccard(bg_i, bigrams.get(y_ref, set()))
                if s > sim_max:
                    sim_max = s
            pen = 1.0 - 0.2 * max(0.0, (sim_max - 0.55) / 0.45)
            u_score[ref] = v_score[ref] * pen

        best_gain = -1.0
        best_pick: list[str] | None = None
        best_edge_key: tuple[str, str] | None = None
        best_rank_key = float("inf")

        for it in active_pool:
            ref = str(it.get("reference") or it.get("ptr") or "")
            if ref in selected_set:
                continue
            g = u_score.get(ref, 0.0)
            r_key = rank_idx_by_ref.get(ref, 10**9)
            if g > best_gain + 1e-12 or (abs(g - best_gain) <= 1e-12 and r_key < best_rank_key):
                best_gain = g
                best_pick = [ref]
                best_edge_key = None
                best_rank_key = r_key

        for e in active_edges:
            has_a = e["from"] in selected_set
            has_b = e["to"] in selected_set
            if has_a and has_b:
                continue
            add_list = []
            if not has_a:
                add_list.append(e["from"])
            if not has_b:
                add_list.append(e["to"])
            c = len(add_list)
            if c < 1 or c > rem:
                continue
            sum_u = sum(u_score.get(p, 0.0) for p in add_list)
            a_ij = 0.25 * min(1.0, e["weight"]) * math.sqrt(v_score.get(e["from"], 0.0) * v_score.get(e["to"], 0.0))
            g = (sum_u + a_ij) / (c ** 0.88)
            r_key = min(rank_idx_by_ref.get(p, 10**9) for p in add_list)
            if g > best_gain + 1e-12 or (abs(g - best_gain) <= 1e-12 and r_key < best_rank_key):
                best_gain = g
                best_pick = add_list
                best_edge_key = (e["from"], e["to"]) if e["from"] < e["to"] else (e["to"], e["from"])
                best_rank_key = r_key

        if not best_pick:
            break
        if best_edge_key is not None:
            won_edge_keys.add(best_edge_key)
        best_pick.sort(key=lambda p: rank_idx_by_ref.get(p, 10**9))
        for p in best_pick:
            if p not in selected_set:
                selected_set.add(p)
                selected.append(item_by_ref[p])
                rem -= 1

    for it in ordered_items:
        if len(selected) >= eff_limit:
            break
        ref = str(it.get("reference") or it.get("ptr") or "")
        if ref and ref not in selected_set:
            selected_set.add(ref)
            selected.append(it)

    re_ranked: list[dict[str, Any]] = []
    for idx, it in enumerate(selected, start=1):
        cloned_it = dict(it)
        cloned_it["rrf_rank"] = idx
        re_ranked.append(cloned_it)

    final_set = {str(it.get("reference") or it.get("ptr") or "") for it in re_ranked}
    links = [
        {
            **e,
            "inFinal": (e["from"] in final_set and e["to"] in final_set),
            "won": ((e["from"], e["to"]) if e["from"] < e["to"] else (e["to"], e["from"])) in won_edge_keys,
        }
        for e in valid_edges
    ]
    return re_ranked, links


_BACKBONE_DATE_RE = re.compile(
    r"\b\d{4}-\d{2}-\d{2}\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}\b",
    re.I,
)
_BACKBONE_NUM_RE = re.compile(r"\b\d+\b")
_BACKBONE_DIA_PTR_RE = re.compile(r"^log:c\d+:(D\d+:\d+)$")
_BACKBONE_DIA_ID_RE = re.compile(r"^D\d+:\d+$")


def _bigram_containment(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    small, big = (a, b) if len(a) <= len(b) else (b, a)
    inter = sum(1 for g in small if g in big)
    return inter / len(small) if small else 0.0


def _extract_concrete_markers_for_backbone(item: dict[str, Any]) -> set[str]:
    txt = _candidate_text_for_entity_match(item)
    markers = {
        e for e in extract_strong_entities(txt)
        if e.startswith(("port:", "ver:", "err:", "hex:", "file:"))
    }
    for m in _BACKBONE_DATE_RE.findall(txt):
        markers.add("dt:" + re.sub(r"\s+", "_", m.lower()))
    for n in _BACKBONE_NUM_RE.findall(txt):
        markers.add("num:" + n)
    return markers


def _extract_provenance_atoms_for_backbone(item: dict[str, Any]) -> set[str]:
    atoms: set[str] = set()
    if not isinstance(item, dict):
        return atoms
    if item.get("diaId") or item.get("dia_id"):
        atoms.add("dia:" + str(item.get("diaId") or item.get("dia_id")).strip())
    ref = str(item.get("reference") or item.get("ptr") or "").strip()
    m = _BACKBONE_DIA_PTR_RE.match(ref)
    if m:
        atoms.add("dia:" + m.group(1))
    for field in ("evidence", "evidencePtrs", "evidence_ptrs", "record_ids"):
        arr = item.get(field)
        if isinstance(arr, (list, tuple)):
            for raw in arr:
                v = str(raw or "").strip()
                if not v:
                    continue
                if _BACKBONE_DIA_ID_RE.match(v):
                    atoms.add("dia:" + v)
                else:
                    atoms.add("ref:" + v)
    if item.get("source_ref"):
        atoms.add("ref:" + str(item["source_ref"]).strip())
    return atoms


def select_complementary_backbone(
    ordered_items: list[dict[str, Any]],
    *,
    limit: int = 10,
    pair_edges: list[dict[str, Any]] | None = None,
    enable_pair_packing: bool | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """Stage I (Cleanroom V3): Provenance- & Marker-Guarded Complementary Backbone Selector."""
    eff_limit = max(1, int(limit or 10))
    if not ordered_items or len(ordered_items) <= 1:
        return list(ordered_items or [])[:eff_limit], [], 0

    def _is_active(it: dict[str, Any]) -> bool:
        return (
            int(it.get("supersede_depth") or 0) == 0
            and not it.get("not_applicable_routed")
            and it.get("lifecycle_status") not in ("superseded", "cascade_superseded")
        )

    pair_keys: set[tuple[str, str]] = set()

    def _add_pk(a: str, b: str) -> None:
        if a and b and a != b:
            pair_keys.add((a, b) if a < b else (b, a))

    if pair_edges:
        for e in pair_edges:
            if isinstance(e, dict) and e.get("from") and e.get("to"):
                _add_pk(str(e["from"]), str(e["to"]))

    batch_re = re.compile(r"^(.*-\d{8}T\d{4}-[0-9a-f]{8,})-(\d+)$", re.I)
    seq_groups: dict[str, list[tuple[int, str]]] = {}
    for it in ordered_items:
        ref = str(it.get("reference") or it.get("ptr") or "")
        m = _SEQ_PTR_RE.match(ref) or batch_re.match(ref)
        if m:
            seq_groups.setdefault(m.group(1), []).append((int(m.group(2)), ref))
    for arr in seq_groups.values():
        arr.sort(key=lambda x: x[0])
        for i in range(len(arr) - 1):
            if arr[i + 1][0] == arr[i][0] + 1:
                _add_pk(arr[i][1], arr[i + 1][1])

    kept_active: list[dict[str, Any]] = []
    deferred_redundant: list[dict[str, Any]] = []
    inactive_tail: list[dict[str, Any]] = []
    kept_by_scope: dict[str, dict[str, Any]] = {}

    for it in ordered_items:
        if not _is_active(it):
            inactive_tail.append(it)
            continue
        ref = str(it.get("reference") or it.get("ptr") or "")
        prov = it.get("provenance") if isinstance(it.get("provenance"), dict) else classify_authority_tier(it)
        tier = str(prov.get("tier") or "")
        is_primary_raw = tier == "L1_PRIMARY_RAW" or ref.startswith(("log:", "v4log:"))
        is_derived_tier = (
            tier in ("L3_BELIEF_CARD", "L4_DERIVED_SUMMARY")
            or ref.startswith(("dejavu:", "m2_runtime:"))
        )
        sc = _extract_item_scope_bucket(it) or "private_owner"
        bucket = kept_by_scope.setdefault(
            sc,
            {"items": [], "covered_markers": set(), "covered_atoms": set(), "covered_refs": set()},
        )
        bg = _extract_text_bigrams(_candidate_text_for_entity_match(it))
        mk = _extract_concrete_markers_for_backbone(it)
        atoms = _extract_provenance_atoms_for_backbone(it)

        redundant_reason: str | None = None
        if not is_primary_raw and bucket["items"]:
            bonded = any(
                ((ref, km["ref"]) if ref < km["ref"] else (km["ref"], ref)) in pair_keys
                for km in bucket["items"]
            )
            if not bonded:
                if atoms:
                    all_cov = all(
                        (a in bucket["covered_atoms"])
                        or ((a[4:] if a.startswith("ref:") else a) in bucket["covered_refs"])
                        for a in atoms
                    )
                    if all_cov and not (mk - bucket["covered_markers"]):
                        redundant_reason = "provenance_covered"
                else:
                    if not (mk - bucket["covered_markers"]):
                        for km in bucket["items"]:
                            jacc = _bigram_jaccard(bg, km["bigrams"])
                            cont = _bigram_containment(bg, km["bigrams"])
                            if is_derived_tier:
                                if cont >= 0.68 or jacc >= 0.54:
                                    redundant_reason = "derived_covered_by:" + km["ref"]
                                    break
                            elif cont >= 0.86 or jacc >= 0.76:
                                redundant_reason = "near_verbatim_of:" + km["ref"]
                                break

        if redundant_reason:
            cloned_def = dict(it)
            cloned_def["derived_redundant_reason"] = redundant_reason
            deferred_redundant.append(cloned_def)
        else:
            kept_active.append(it)
            bucket["items"].append({"ref": ref, "bigrams": bg})
            bucket["covered_refs"].add(ref)
            bucket["covered_markers"].update(mk)
            bucket["covered_atoms"].update(atoms)

    eff_pack = False if enable_pair_packing is False else (True if eff_limit >= 5 else enable_pair_packing)
    pack = pack_tail_with_edge_pairs
    packed_results, links = pack(
        kept_active,
        limit=eff_limit,
        pair_edges=pair_edges,
        enable_pair_packing=eff_pack,
    )

    final_results = list(packed_results)
    seen_final = {str(x.get("reference") or x.get("ptr") or "") for x in final_results}
    for extra in (*deferred_redundant, *inactive_tail):
        if len(final_results) >= eff_limit:
            break
        r = str(extra.get("reference") or extra.get("ptr") or "")
        if r and r not in seen_final:
            seen_final.add(r)
            final_results.append(extra)

    re_ranked: list[dict[str, Any]] = []
    for idx, item in enumerate(final_results, start=1):
        c = dict(item)
        c["rrf_rank"] = idx
        re_ranked.append(c)

    return re_ranked, links, len(deferred_redundant)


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
    pair_edges: list[dict[str, Any]] | None = None,
    enable_pair_packing: bool | None = None,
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
    channel_contribs: dict[str, dict[str, float]] = {}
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
            if provider_id == "ppr":
                items_by_ref[ref]["ppr_rank"] = rank
            contrib = w / (k + rank)
            rrf_scores[ref] = rrf_scores.get(ref, 0.0) + contrib
            channel_hits.setdefault(ref, set()).add(provider_id)
            contribs_map = channel_contribs.setdefault(ref, {})
            contribs_map[provider_id] = contribs_map.get(provider_id, 0.0) + contrib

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
            ent_contrib = w_ent / (k + pos)
            rrf_scores[ref] = rrf_scores.get(ref, 0.0) + ent_contrib
            channel_hits.setdefault(ref, set()).add("entity_exact")
            contribs_map = channel_contribs.setdefault(ref, {})
            contribs_map["entity_exact"] = contribs_map.get("entity_exact", 0.0) + ent_contrib
            entity_matches[ref] = overlap

    # P0.5 Cross-Channel Authority Normalization (strictly monotonic floor):
    # Confirmed authoritative records (L2 decision/fact/promise/lead) live in a single provider
    # ('events'), whereas derived chatter can accumulate multi-channel hits.
    ppr_bridge_mult = min(
        2.55,
        ((weights.get("events", 1.0) + weights.get("m2_runtime", 1.1)) / max(0.1, weights.get("ppr", 0.85))) * 0.96,
    )
    for ref, item in items_by_ref.items():
        if item.get("lifecycle_status") in ("superseded", "cascade_superseded"):
            continue
        prov = classify_authority_tier(item)
        kind = str(item.get("type") or item.get("kind") or "").lower()
        chans = channel_hits.get(ref, set())
        if prov["tier"] == "L2_CONFIRMED_EVENT" and kind in ("decision", "fact", "promise", "lead"):
            if "events" in chans:
                lex_cov = compute_lexical_coverage(query, _candidate_text_for_entity_match(item))
                if lex_cov >= 0.25 or ref in entity_matches:
                    ev_c = channel_contribs.get(ref, {}).get("events", 0.0)
                    ent_c = channel_contribs.get(ref, {}).get("entity_exact", 0.0)
                    single_floor = ev_c * 1.22 + ent_c
                    cur_s = rrf_scores.get(ref, 0.0)
                    other_c = max(0.0, cur_s - (ev_c + ent_c))
                    mono_s = max(cur_s, single_floor + 0.20 * other_c)
                    if mono_s > cur_s + 1e-12:
                        rrf_scores[ref] = mono_s
                        item["authority_normalized"] = True
        ppr_rank = item.get("ppr_rank")
        if (
            "ppr" in chans
            and "m2_runtime" not in chans
            and ppr_rank is not None
            and ppr_rank <= 2
            and float(item.get("ppr_score") or item.get("raw_score") or 0.0) >= 0.05
        ):
            ppr_c = channel_contribs.get(ref, {}).get("ppr", 0.0)
            ppr_floor = ppr_c * ppr_bridge_mult
            cur_s = rrf_scores.get(ref, 0.0)
            other_c = max(0.0, cur_s - ppr_c)
            mono_bridge_s = max(cur_s, ppr_floor + 0.20 * other_c)
            if mono_bridge_s > cur_s + 1e-12:
                rrf_scores[ref] = mono_bridge_s
                item["ppr_bridge_normalized"] = True

    # Snapshot pre-supersede retrieval evidence scores (Axiom A4)
    evidence_rrf_scores = dict(rrf_scores)

    # P0.5 Cascading Supersede Propagation + Scope Isolation
    supersede_edges = _apply_cascading_supersede(items_by_ref, rrf_scores, supersede_rules)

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

    # Strict New-Before-Old Slot Inheritance & Cycle-Safe DAG Topological Ordering
    supersede_depths = _compute_supersede_depths(list(items_by_ref.keys()), items_by_ref, supersede_edges)
    if supersede_edges:
        sup_states = ("superseded", "cascade_superseded")
        for old_ref in supersede_edges:
            old_item = items_by_ref.get(old_ref)
            if not old_item or old_item.get("not_applicable_routed"):
                continue
            old_pre = evidence_rrf_scores.get(old_ref, rrf_scores.get(old_ref, 0.0))
            queue = list(supersede_edges.get(old_ref) or ())
            visited = {old_ref}
            while queue and len(visited) < 16:
                cur = queue.pop(0)
                if not cur or cur in visited:
                    continue
                visited.add(cur)
                target = items_by_ref.get(cur)
                if target and not _scopes_compatible_for_supersede(old_item, target):
                    continue
                if target and target.get("lifecycle_status") not in sup_states and not target.get("not_applicable_routed"):
                    if old_pre > rrf_scores.get(cur, 0.0):
                        rrf_scores[cur] = old_pre
                        target["slot_promoted"] = True
                elif cur in supersede_edges:
                    queue.extend(supersede_edges[cur])

    ordered_refs = sorted(
        rrf_scores.keys(),
        key=lambda ref: (
            1 if supersede_depths.get(ref, 0) > 0 else 0,
            supersede_depths.get(ref, 0),
            -round(rrf_scores[ref], 9),
            -len(channel_hits.get(ref, ())),
            classify_authority_tier(items_by_ref[ref])["authority_rank"],
            ref,
        ),
    )

    all_ordered: list[dict[str, Any]] = []
    for pos, ref in enumerate(ordered_refs, start=1):
        item = dict(items_by_ref[ref])
        cand_text = _candidate_text_for_entity_match(item)
        item["evidence_rrf_score"] = round(evidence_rrf_scores.get(ref, rrf_scores[ref]), 7)
        item["supersede_depth"] = supersede_depths.get(ref, 0)
        item["score"] = round(rrf_scores[ref], 7)
        item["rrf_rank"] = pos
        item["rrf_channels"] = sorted(channel_hits.get(ref, set()))
        item["lexical_coverage"] = compute_lexical_coverage(query, cand_text)
        if ref in entity_matches:
            item["matched_entities"] = entity_matches[ref]
        item["provenance"] = classify_authority_tier(item)
        all_ordered.append(item)

    fused_results, selected_links, derived_deduped = select_complementary_backbone(
        all_ordered,
        limit=limit,
        pair_edges=pair_edges,
        enable_pair_packing=enable_pair_packing,
    )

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
        "selected_links": selected_links,
        "intent": intent,
        "gate": gate,
        "delivery_mode": gate["delivery_mode"],
        "rrf_k": k,
        "total_candidates": len(rrf_scores),
        "derived_deduped_count": derived_deduped,
    }


def recheck_supersession_post_rerank(
    results: list[dict[str, Any]],
    supersede_rules: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    """Re-evaluate supersession & cascade decay after Cross-Encoder reranking.

    Protects append_only memories, preserves rerank_score_raw, decays direct
    superseded hits (0.20x) and cascade_superseded hits (0.25x), gives active
    new_ref a bounded 1.08x tie-break lift (capped at 1.0), and stably re-sorts.
    """
    cloned = [dict(r) for r in (results or []) if isinstance(r, dict)]
    if not cloned or not supersede_rules:
        return cloned

    def _item_ref(item: dict[str, Any], idx: int) -> str:
        return str(item.get("reference") or item.get("ptr") or f"idx:{idx}")

    def _apply_mult(item: dict[str, Any], mult: float, *, cap_one: bool = False) -> None:
        if item.get("rerank_score") is not None:
            if "rerank_score_raw" not in item:
                item["rerank_score_raw"] = float(item["rerank_score"])
            base = float(item.get("rerank_score") or 0.0)
            nxt = base * mult
            if cap_one:
                nxt = min(1.0, nxt)
            nxt_r = round(nxt, 6)
            item["rerank_score"] = nxt_r
            item["score"] = nxt_r
        else:
            base = float(item.get("score") or 0.0)
            nxt = base * mult
            if cap_one:
                nxt = min(1.0, nxt)
            item["score"] = round(nxt, 7)

    decayed_indices: set[int] = set()
    lifted_indices: set[int] = set()
    items_by_ref: dict[str, dict[str, Any]] = {_item_ref(it, idx): it for idx, it in enumerate(cloned)}
    post_edges: dict[str, set[str]] = {}
    raw_ce_by_ref: dict[str, float] = {
        _item_ref(it, idx): float(it.get("rerank_score_raw", it.get("rerank_score") or it.get("score") or 0.0))
        for idx, it in enumerate(cloned)
    }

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

        for idx, item in enumerate(cloned):
            ref = _item_ref(item, idx)
            if _is_protected_companion(item):
                continue
            if not _scopes_compatible_for_supersede(rule, item, items_by_ref):
                continue

            if old_ref and ref == old_ref:
                if new_ref and new_ref in items_by_ref and not _scopes_compatible_for_supersede(item, items_by_ref[new_ref]):
                    continue
                item["lifecycle_status"] = "superseded"
                item["superseded_by"] = new_ref or item.get("superseded_by") or None
                item["counterfactual_warning"] = warning
                if "provenance" in item:
                    item["provenance"] = classify_authority_tier(item)
                if item.get("rerank_score") is not None and idx not in decayed_indices:
                    _apply_mult(item, 0.20)
                    decayed_indices.add(idx)
                if new_ref and new_ref != ref:
                    post_edges.setdefault(ref, set()).add(new_ref)
                continue

            if new_ref and ref == new_ref:
                if (
                    item.get("rerank_score") is not None
                    and item.get("lifecycle_status") not in ("superseded", "cascade_superseded")
                    and idx not in lifted_indices
                ):
                    _apply_mult(item, 1.08, cap_one=True)
                    lifted_indices.add(idx)
                continue

            if not valid_until or (not rule_slot_key and not concrete_entities and not stale_values):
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
                if "provenance" in item:
                    item["provenance"] = classify_authority_tier(item)
                if item.get("rerank_score") is not None and idx not in decayed_indices:
                    _apply_mult(item, 0.25)
                    decayed_indices.add(idx)
                target_succ = new_ref or old_ref
                if target_succ and target_succ != ref:
                    post_edges.setdefault(ref, set()).add(target_succ)

    sup_states = ("superseded", "cascade_superseded")
    ref_of_id = {id(it): _item_ref(it, idx) for idx, it in enumerate(cloned)}
    post_depths = _compute_supersede_depths(list(items_by_ref.keys()), items_by_ref, post_edges)
    promoted_rank_score: dict[str, float] = {
        ref: float(it.get("rerank_score") or 0.0)
        for ref, it in items_by_ref.items()
    }
    for old_r in post_edges:
        old_it = items_by_ref.get(old_r)
        if not old_it or old_it.get("not_applicable_routed"):
            continue
        old_raw_ce = raw_ce_by_ref.get(old_r, 0.0)
        q = list(post_edges.get(old_r) or ())
        seen = {old_r}
        while q and len(seen) < 16:
            cur = q.pop(0)
            if not cur or cur in seen:
                continue
            seen.add(cur)
            tgt = items_by_ref.get(cur)
            if tgt and not _scopes_compatible_for_supersede(old_it, tgt):
                continue
            if tgt and tgt.get("lifecycle_status") not in sup_states and not tgt.get("not_applicable_routed"):
                if old_raw_ce > promoted_rank_score.get(cur, 0.0):
                    promoted_rank_score[cur] = old_raw_ce
                    tgt["slot_promoted"] = True
            elif cur in post_edges:
                q.extend(post_edges[cur])

    reranked_pool = [it for it in cloned if it.get("rerank_score") is not None]
    unreranked_remainder = [it for it in cloned if it.get("rerank_score") is None]

    active_pool = [it for it in reranked_pool if it.get("lifecycle_status") not in sup_states]
    superseded_pool = [it for it in reranked_pool if it.get("lifecycle_status") in sup_states]
    active_rem = [it for it in unreranked_remainder if it.get("lifecycle_status") not in sup_states]
    superseded_rem = [it for it in unreranked_remainder if it.get("lifecycle_status") in sup_states]

    active_pool.sort(key=lambda item: (-promoted_rank_score.get(ref_of_id[id(item)], float(item["rerank_score"])), -float(item["rerank_score"])))
    superseded_pool.sort(key=lambda item: (post_depths.get(ref_of_id[id(item)], 1), -float(item["rerank_score"])))
    superseded_rem.sort(key=lambda item: post_depths.get(ref_of_id[id(item)], 1))

    ordered = active_pool + active_rem + superseded_pool + superseded_rem
    for pos, item in enumerate(ordered, start=1):
        if item.get("rerank_score") is not None:
            item["rerank_rank"] = pos
    return ordered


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
            "vec_confidence": 0.0,
            "confidence_score": 0.0,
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

    vec_confidence = (
        round(min(1.0, max(0.0, (z_score or 0.0) / 4.5)), 4)
        if z_score is not None
        else round(min(1.0, max(0.0, raw_num)), 4)
    )
    confidence_score = round(
        min(1.0, 0.55 * vec_confidence + 0.45 * min(1.0, lex_cov / 0.5) + (0.25 if has_entity_hit else 0.0)),
        4,
    )

    def _gate(confidence: str, delivery_mode: str, gate_reason: str, rerank_recommended: bool, **extra: Any) -> dict[str, Any]:
        out: dict[str, Any] = {
            "confidence": confidence,
            "delivery_mode": delivery_mode,
            "gate_reason": gate_reason,
            "rerank_recommended": rerank_recommended,
            "vec_confidence": vec_confidence,
            "confidence_score": confidence_score,
        }
        out.update(extra)
        return out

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
            return _gate("abstain", "none", "crag_oov_dual_lock_abstain", False, oov_dual_lock=oov)

    # Lock 2: Dimensionless Z-score confidence floor (with raw fallback when z_score absent)
    if has_text_body and not has_entity_hit and lex_cov == 0.0:
        if z_score is not None:
            if z_score < 2.2:
                return _gate("abstain", "none", "zscore_dual_lock_below_abstain_floor", False)
        elif not has_genuine_ppr and raw_num < 0.03:
            return _gate("abstain", "none", "dual_lock_zero_lexical_and_weak_raw_signal", False)

    if intent.get("has_negation"):
        return _gate("ambiguous", "hintOnly", "negation_detected_verify_polarity", True)

    if intent.get("mode") == "symbol_priority":
        if has_entity_hit:
            return _gate("high", "full", "strong_entity_exact_agreement", False)
        return _gate("ambiguous", "hintOnly", "symbol_query_without_exact_entity_hit", True)

    if len(top_channels) >= 2 or (z_score is not None and z_score >= 4.5 and lex_cov >= 0.15):
        return _gate(
            "high",
            "full",
            "multi_channel_agreement" if len(top_channels) >= 2 else "zscore_high_confidence_agreement",
            False,
        )

    if total_candidates >= 5 and spread < 0.0015:
        return _gate("ambiguous", "hintOnly", "flat_score_distribution", True)

    if has_text_body and lex_cov < 0.15 and not has_entity_hit:
        if z_score is not None and z_score < 3.8:
            return _gate("ambiguous", "hintOnly", "zscore_dual_lock_ambiguous_band", True)
        if z_score is None:
            return _gate("ambiguous", "hintOnly", "dual_lock_low_lexical_coverage", True)

    return _gate("high", "full", "single_channel_ranked_hit", False)
