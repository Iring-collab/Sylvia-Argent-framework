"""
ARGENT · ATLAS/LANTERN High-Confidence Core Facts Card (P1-80 W2-C.3).

Maintains a compact (<= 20 entries) core fact layer loaded on cold start across
authorized endpoints (Host / Antigravity / Gemini), while strictly respecting
AEGIS privacy boundaries:
  - Hard cap: MAX_CORE_FACTS = 20
  - Confidence gate: confidence >= MIN_FACT_CONFIDENCE (0.85)
  - Verifiable cross-endpoint provenance required:
    shared_non_sensitive entries must use cross-endpoint resolvable refs
    (events:, git:, persona:, relay:, todo:); endpoint-local refs require an
    explicit `end` field and are rejected from shared_non_sensitive.
  - Explicit scope partitioning: "private_owner" vs "shared_non_sensitive"
    (never global_enabled; allow_private_owner must be bound to verified
    private session + audience).
  - Fail-safe JSON loading: malformed/unreadable files degrade to [] with status.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
from typing import Any, Dict, Iterable, List, Tuple

CORE_FACTS_SCHEMA = "argent-core-facts/v1"
MAX_CORE_FACTS = 20
MIN_FACT_CONFIDENCE = 0.85
VALID_SCOPES = frozenset({"private_owner", "shared_non_sensitive"})
CROSS_END_REF_PREFIXES = ("events:", "git:", "persona:", "relay:", "todo:")

SECRET_RE = re.compile(
    r"("
    r"sk-[A-Za-z0-9_-]{16,}"
    r"|ghp_[A-Za-z0-9]{20,}"
    r"|brz_[A-Za-z0-9_-]{8,}"
    r"|xox[bp]-[0-9A-Za-z-]{10,}"
    r"|AIza[0-9A-Za-z_-]{30,}"
    r"|Bearer\s+[A-Za-z0-9._-]{20,}"
    r"|(?:token|api[_-]?key|password|secret)=[^\s&'\"#]+"
    r"|-----BEGIN [A-Z ]+PRIVATE KEY-----"
    r")",
    re.IGNORECASE,
)


def validate_fact_entry(entry: Dict[str, Any]) -> Tuple[bool, str]:
    if not isinstance(entry, dict):
        return False, "invalid_entry_type"
    fact = str(entry.get("fact") or "").strip()
    reason = str(entry.get("reason") or "").strip()
    source_ref = str(entry.get("source_ref") or "").strip()
    scope = str(entry.get("scope") or "").strip()
    end = str(entry.get("end") or "").strip()
    try:
        confidence = float(entry.get("confidence"))
    except (TypeError, ValueError):
        return False, "invalid_confidence"

    if not fact:
        return False, "missing_fact"
    if len(fact) > 180:
        return False, "fact_too_long"
    if not reason:
        return False, "missing_reason"
    if not source_ref:
        return False, "missing_source_ref"
    if confidence < MIN_FACT_CONFIDENCE or confidence > 1.0:
        return False, "confidence_out_of_range"
    if scope not in VALID_SCOPES:
        return False, "invalid_scope"
    if SECRET_RE.search(fact) or SECRET_RE.search(reason) or SECRET_RE.search(source_ref):
        return False, "secret_pattern_detected"

    is_cross_end = source_ref.startswith(CROSS_END_REF_PREFIXES)
    if scope == "shared_non_sensitive" and not is_cross_end:
        return False, "non_portable_source_ref_for_shared"
    if not is_cross_end and not end:
        return False, "local_ref_requires_end_tag"

    return True, "ok"


def filter_core_facts(
    entries: Iterable[Dict[str, Any]],
    *,
    allow_private_owner: bool = False,
    max_items: int = MAX_CORE_FACTS,
) -> List[Dict[str, Any]]:
    """Validate, scope-filter, and cap core facts (strictly <= MAX_CORE_FACTS)."""
    cap = min(max(0, max_items), MAX_CORE_FACTS)
    allowed_scopes = VALID_SCOPES if allow_private_owner else frozenset({"shared_non_sensitive"})
    accepted: List[Dict[str, Any]] = []
    seen_ids = set()

    for raw in entries:
        ok, _ = validate_fact_entry(raw)
        if not ok:
            continue
        if raw["scope"] not in allowed_scopes:
            continue
        fid = str(raw.get("id") or raw["fact"][:32]).strip()
        if fid in seen_ids:
            continue
        seen_ids.add(fid)
        item = {
            "id": fid,
            "fact": str(raw["fact"]).strip(),
            "reason": str(raw["reason"]).strip(),
            "confidence": round(float(raw["confidence"]), 3),
            "source_ref": str(raw["source_ref"]).strip(),
            "scope": raw["scope"],
            "updated_at": str(raw.get("updated_at") or "").strip(),
        }
        if raw.get("end"):
            item["end"] = str(raw["end"]).strip()
        accepted.append(item)
        if len(accepted) >= cap:
            break
    return accepted


def load_core_facts_with_status(
    file_path: str | pathlib.Path,
    *,
    allow_private_owner: bool = False,
) -> Tuple[List[Dict[str, Any]], str]:
    path = pathlib.Path(file_path)
    if not path.exists():
        return [], "missing"
    try:
        raw_text = path.read_text(encoding="utf-8-sig")
        payload = json.loads(raw_text)
    except (OSError, ValueError):
        return [], "invalid_json"
    items = payload.get("facts") if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        return [], "invalid_schema"
    return filter_core_facts(items, allow_private_owner=allow_private_owner), "ok"


def load_core_facts(
    file_path: str | pathlib.Path,
    *,
    allow_private_owner: bool = False,
) -> List[Dict[str, Any]]:
    facts, _ = load_core_facts_with_status(file_path, allow_private_owner=allow_private_owner)
    return facts


def format_core_facts_block(
    facts: Iterable[Dict[str, Any]],
    *,
    max_chars: int = 900,
) -> str:
    lines = [f"- {item['fact']}" for item in facts if isinstance(item, dict) and item.get("fact")]
    if not lines:
        return ""
    block = "\n".join(lines)
    if max_chars > 0 and len(block) > max_chars:
        return block[: max_chars - 1].rstrip() + "…"
    return block


def main(argv: Iterable[str] | None = None) -> int:
    """Emit the validated card for host cold-start injection.

    ``--json`` prints one machine-readable object::

        {"status": "ok", "count": 6, "facts": [...], "block": "- ..."}

    ``--allow-private-owner`` is opt-in and must only be passed when the caller
    has already verified a private session and its audience. Without it the
    output is limited to ``shared_non_sensitive`` entries.
    """
    parser = argparse.ArgumentParser(
        description="Emit validated LANTERN core facts (P1-80 W2-C.3).")
    parser.add_argument(
        "--file", default=str(pathlib.Path(__file__).with_name("core_facts.json")))
    parser.add_argument(
        "--allow-private-owner", action="store_true",
        help="include private_owner facts; verified private session + audience only")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args(list(argv) if argv is not None else None)

    facts, status = load_core_facts_with_status(
        args.file, allow_private_owner=args.allow_private_owner)
    block = format_core_facts_block(facts)
    if args.json:
        print(json.dumps({
            "status": status,
            "count": len(facts),
            "allow_private_owner": bool(args.allow_private_owner),
            "facts": facts,
            "block": block,
        }, ensure_ascii=False))
    else:
        print(block)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
