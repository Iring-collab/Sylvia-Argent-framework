"""
ARGENT · LANTERN Citation Metadata Unifier (P1-80 W2-C.2).

Unifies heterogeneous recall candidates from three sources:
  - memory     (ATLAS events / long_term / short_term / episodes)
  - past_chat  (shared-history FTS5 / raw sessions / local room transcripts)
  - file       (repo docs / code / engineering files)

into a compact, verifiable citation object:
  {
    "source_type": "memory" | "past_chat" | "file",
    "title": str,
    "occurred_at": str,
    "snippet": str,
    "ref": str,
  }

Zero external dependencies, deterministic, fail-closed on missing or
secret-bearing ref, and strips credential patterns before projection.
"""

from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Optional

VALID_SOURCE_TYPES = frozenset({"memory", "past_chat", "file"})
DEFAULT_MAX_SNIPPET_CHARS = 240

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
_WS_RE = re.compile(r"\s+")


def _clean_text(value: Any, max_len: int = DEFAULT_MAX_SNIPPET_CHARS) -> str:
    if value is None:
        return ""
    text = SECRET_RE.sub("[REDACTED_SECRET]", str(value))
    text = _WS_RE.sub(" ", text).strip()
    if max_len > 0 and len(text) > max_len:
        return text[: max_len - 1].rstrip() + "…"
    return text


def infer_source_type(raw: Dict[str, Any], default: str = "memory") -> str:
    explicit = str(raw.get("source_type") or "").strip().lower()
    if explicit in VALID_SOURCE_TYPES:
        return explicit

    provider = str(raw.get("provider") or "").strip().lower()
    kind = str(raw.get("kind") or raw.get("type") or "").strip().lower()
    ref = str(raw.get("ref") or raw.get("reference") or "").strip().lower()

    if (
        provider in {"shared_history", "past_chat", "rooms", "sessions"}
        or kind in {"past_chat", "chat", "message", "session_chunk"}
        or ref.startswith(("chat:", "session:", "room:", "shared_history:"))
        or ("conversation_id" in raw and "message_id" in raw)
    ):
        return "past_chat"

    if (
        provider in {"fs", "file", "repo", "docs"}
        or kind in {"file", "doc", "code"}
        or ref.startswith(("file:", "repo:", "path:"))
        or ("path" in raw and "record_id" not in raw and "conversation_id" not in raw)
    ):
        return "file"

    return default if default in VALID_SOURCE_TYPES else "memory"


def normalize_citation(
    raw: Dict[str, Any],
    *,
    default_source_type: str = "memory",
    max_snippet_chars: int = DEFAULT_MAX_SNIPPET_CHARS,
) -> Optional[Dict[str, str]]:
    """Convert a raw candidate dict into a unified 5-field citation dict.

    Returns None if the candidate lacks a verifiable ref or if ref contains
    credential/secret material (fail-closed).
    """
    if not isinstance(raw, dict):
        return None

    source_type = infer_source_type(raw, default=default_source_type)

    ref = str(
        raw.get("ref")
        or raw.get("reference")
        or (
            f"shared_history:{raw['conversation_id']}:{raw['message_id']}"
            if raw.get("conversation_id") and raw.get("message_id")
            else ""
        )
        or (
            f"file:{raw['path']}"
            + (f"#L{raw['line']}" if raw.get("line") else "")
            if raw.get("path")
            else ""
        )
        or (
            f"{raw.get('provider', 'memory')}:{raw['record_id']}"
            if raw.get("record_id")
            else ""
        )
    ).strip()

    if not ref or SECRET_RE.search(ref):
        return None

    title = _clean_text(
        raw.get("title")
        or raw.get("summary")
        or raw.get("topic")
        or raw.get("path")
        or raw.get("record_id")
        or ref,
        max_len=96,
    )

    occurred_at = _clean_text(
        raw.get("occurred_at")
        or raw.get("last_recorded_at")
        or raw.get("recorded_at")
        or raw.get("created_at")
        or raw.get("updated_at")
        or raw.get("date")
        or "",
        max_len=40,
    )

    snippet = _clean_text(
        raw.get("snippet")
        or raw.get("content")
        or raw.get("body")
        or raw.get("text")
        or raw.get("excerpt")
        or "",
        max_len=max_snippet_chars,
    )

    return {
        "source_type": source_type,
        "title": title,
        "occurred_at": occurred_at,
        "snippet": snippet,
        "ref": ref,
    }


def dedupe_citations(citations: Iterable[Dict[str, str]]) -> List[Dict[str, str]]:
    """Deduplicate normalized citations by ref while preserving order.

    If a duplicate ref has a longer snippet or non-empty occurred_at, prefer it.
    """
    seen: Dict[str, int] = {}
    out: List[Dict[str, str]] = []
    for item in citations:
        if not isinstance(item, dict):
            continue
        ref = str(item.get("ref") or "").strip()
        if not ref or SECRET_RE.search(ref):
            continue
        if ref not in seen:
            seen[ref] = len(out)
            out.append(item)
        else:
            idx = seen[ref]
            cur = out[idx]
            if len(item.get("snippet", "")) > len(cur.get("snippet", "")) or (
                not cur.get("occurred_at") and item.get("occurred_at")
            ):
                out[idx] = item
    return out


def normalize_many(
    raw_items: Iterable[Dict[str, Any]],
    *,
    default_source_type: str = "memory",
    max_snippet_chars: int = DEFAULT_MAX_SNIPPET_CHARS,
) -> List[Dict[str, str]]:
    normalized = []
    for item in raw_items:
        cit = normalize_citation(
            item,
            default_source_type=default_source_type,
            max_snippet_chars=max_snippet_chars,
        )
        if cit is not None:
            normalized.append(cit)
    return dedupe_citations(normalized)


def format_citations_block(
    citations: Iterable[Dict[str, str]],
    *,
    max_items: int = 8,
    max_chars: int = 1800,
) -> str:
    """Format unified citations into a compact, token-efficient context block."""
    lines: List[str] = []
    for item in list(citations)[: max(0, max_items)]:
        st = item.get("source_type", "memory")
        ts = f" @ {item['occurred_at']}" if item.get("occurred_at") else ""
        title = item.get("title", "")
        ref = item.get("ref", "")
        snippet = item.get("snippet", "")
        line = f"[{st}] {title}{ts} ({ref})"
        if snippet:
            line += f": {snippet}"
        lines.append(line)

    if not lines:
        return ""
    block = "\n".join(lines)
    if max_chars > 0 and len(block) > max_chars:
        return block[: max_chars - 1].rstrip() + "…"
    return block
