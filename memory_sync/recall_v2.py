"""Experimental pointer-only, local inverted recall index (V2 shadow).

Canonical events and V1 indexes remain untouched. The shadow is private derived
data: CJK bigrams may encode secrets, so it must never be published or echoed.
No model/network calls and no authentication claims.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
try:
    from .authority_paths import atlas_path
except ImportError:
    from authority_paths import atlas_path
import tempfile

import re
import unicodedata


def _normalize(text):
    return unicodedata.normalize("NFKC", text).casefold()


def _terms(text):
    text = _normalize(text)
    terms = set(re.findall(r"[a-z0-9_]{2,}", text))
    for run in re.findall(r"[\u3400-\u9fff]+", text):
        terms.update(run[i:i + 2] for i in range(len(run) - 1))
        if len(run) == 1:
            terms.add(run)
    return terms


def _entry_text(entry):
    body = entry.get("content", "")
    words = entry.get("user_words")
    if isinstance(words, list):
        extra = " ".join(word for word in words if isinstance(word, str) and word.strip())
        if extra:
            body = body + " " + extra
    return body

SCHEMA = 2
MAX_QUERY_CHARS = 1200
MAX_INDEX_BYTES = 128 * 1024 * 1024
# Generic non-secret expansions only. Never store real private names/passphrases.
ALIASES = {
    "回忆": ("记忆", "经历"),
    "往事": ("经历", "记忆"),
    "承诺": ("约定",),
    "昵称": ("称呼", "名字"),
    "叫法": ("称呼", "名字"),
    "同步": ("更新", "保存"),
    "记录": ("记忆", "档案"),
    "改过": ("修订", "修改"),
    "说过": ("交流", "约定"),
}


def _query_terms(query):
    if not isinstance(query, str) or not query.strip():
        return set()
    normalized = _normalize(query[:MAX_QUERY_CHARS])
    expanded = [normalized]
    for cue, alternatives in ALIASES.items():
        if cue in normalized:
            expanded.extend(alternatives)
    return set().union(*(_terms(text) for text in expanded))


def _digest(payload):
    return hashlib.sha256(payload).hexdigest()


def build_shadow(index, source_bytes):
    """Build metadata/postings only. Never copy event body or source_records."""
    if not isinstance(index, dict) or not isinstance(index.get("active"), list):
        raise ValueError("Invalid source index")
    postings = {}
    documents = []
    for entry in index["active"]:
        if not isinstance(entry, dict):
            raise ValueError("Malformed active entry")
        ids = entry.get("record_ids")
        body = _entry_text(entry)
        if not isinstance(ids, list) or not ids or not all(
                isinstance(rid, str) and rid for rid in ids):
            raise ValueError("Malformed source pointers")
        if not isinstance(body, str):
            raise ValueError("Malformed event body")
        terms = sorted(_terms(body))
        number = len(documents)
        documents.append({
            "record_ids": ids,
            "type": entry.get("type", "unknown"),
            "certainty": entry.get("certainty", "uncertain"),
            "recorded_at": entry.get("last_recorded_at", ""),
            "term_count": len(terms),
            "terms": terms,
        })
        for term in terms:
            postings.setdefault(term, []).append(number)
    return {
        "schema_version": SCHEMA,
        "source_index_sha256": _digest(source_bytes),
        "source_event_count": index.get("input_count"),
        "document_count": len(documents),
        "postings": postings,
        "documents": documents,
    }


def search_refs(shadow, source_bytes, query, limit=5):
    """Validated shadow -> relevance-ranked pointers, no event body/snippets."""
    if (shadow.get("schema_version") != SCHEMA
            or shadow.get("source_index_sha256") != _digest(source_bytes)
            or shadow.get("document_count") != len(shadow.get("documents", []))):
        raise ValueError("Stale or invalid shadow index")
    terms = _query_terms(query)
    if not terms:
        return []
    docs = shadow["documents"]
    postings = shadow["postings"]
    candidates = {}
    n = len(docs)
    for token in terms:
        refs = postings.get(token, [])
        if not isinstance(refs, list):
            raise ValueError("Invalid posting list")
        weight = math.log1p((n + 1) / (len(refs) + 1))
        for number in refs:
            if not isinstance(number, int) or not 0 <= number < n:
                raise ValueError("Posting points outside document set")
            row = candidates.setdefault(number, [0.0, 0])
            row[0] += weight
            row[1] += 1
    ranking = []
    for number, (total, hits) in candidates.items():
        doc = docs[number]
        # Avoid a single irrelevant common character passing as a good match.
        if hits == 1 and len(terms) >= 4:
            continue
        coverage = hits / len(terms)
        precision = hits / max(1, doc["term_count"])
        certainty_boost = 0.12 if doc["certainty"] == "explicit" else 0
        score = total + (2 * coverage) + (0.3 * precision) + certainty_boost
        ranking.append((score, doc["recorded_at"], number))
    ranking.sort(key=lambda x: (-x[0], x[1], x[2]))
    selected, used = [], []
    for score, _, number in ranking:
        doc = docs[number]
        current = set(doc["terms"])
        # Do not allow many virtually identical updates to crowd out alternatives.
        if sum(len(current & old) / max(1, len(current | old)) >= 0.83
               for old in used) >= 2:
            continue
        selected.append({
            "record_ids": list(doc["record_ids"]),
            "score": round(score, 4),
            "recorded_at": doc["recorded_at"],
            "type": doc["type"],
        })
        used.append(current)
        if len(selected) >= max(1, min(int(limit), 20)):
            break
    return selected


def read_source(root):
    index = root / "memory/merged/index.json"
    if index.is_symlink() or not index.is_file():
        raise ValueError("Missing V1 index")
    if index.stat().st_size > MAX_INDEX_BYTES:
        raise ValueError("Source index too large")
    raw = index.read_bytes()
    data = json.loads(raw.decode("utf-8-sig"))
    # Do not construct a shadow from stale, corrupted, or missing local events.
    events = atlas_path(root, "memory/events")
    if not events.is_dir():
        raise ValueError("Missing canonical event directory")
    paths = sorted(events.glob("*.json"))
    sources = data.get("source_records")
    if not isinstance(sources, dict):
        raise ValueError("Missing source manifest")
    for path in paths:
        if path.is_symlink() or not path.is_file():
            raise ValueError("Unsafe event path")
    manifest = set(sources)
    unlisted = [path for path in paths if path.stem not in manifest]
    # merge --allow-partial deliberately writes an index that excludes events the
    # strict validator rejected. Those excluded files are not a stale or tampered
    # index; only a file that *would* validate but is absent from the manifest
    # proves the derived index lags real writes. Count-only equality cannot tell
    # the two apart, so validate only the unlisted remainder.
    for path in unlisted:
        try:
            from event_reader import read_event
        except ImportError:  # package import path used by unittest -m
            from memory_sync.event_reader import read_event
        try:
            read_event(path)
        except Exception:
            continue
        raise ValueError("Event count differs from source index")
    present = {path.stem for path in paths}
    if manifest - present:
        raise ValueError("Event source file missing")
    if len(paths) - len(unlisted) != data.get("input_count"):
        raise ValueError("Event count differs from source index")
    for path in paths:
        if path.stem not in sources:
            continue
        meta = sources[path.stem]
        if not isinstance(meta, dict) or meta.get("sha256") != _digest(path.read_bytes()):
            raise ValueError("Event source differs from derived index")
    if unlisted:
        data = dict(data, unindexed_event_count=len(unlisted),
                    coverage_state="partial_source_corpus")
    return data, raw


def atomic_write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError("Refusing symlink shadow")
    fd, temporary = tempfile.mkstemp(prefix=".recall-v2-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--build", action="store_true", help="Build private shadow only")
    parser.add_argument("--query", help="Pointer-only comparison query")
    parser.add_argument("--limit", type=int, default=5)
    args = parser.parse_args()
    if os.environ.get("ARGENT_TRUSTED_PRIVATE") != "1":
        parser.error("V2 requires an independently trusted private host")
    root = args.root.resolve()
    index, raw = read_source(root)
    path = root / "memory/merged/recall_v2.json"
    if args.build:
        value = build_shadow(index, raw)
        atomic_write(path, value)
        print(json.dumps({"state": "shadow_built", "documents": value["document_count"]}))
        return
    if not args.query:
        parser.error("--query or --build is required")
    if path.is_symlink() or not path.is_file():
        parser.error("No shadow; run --build")
    shadow = json.loads(path.read_text(encoding="utf-8"))
    print(json.dumps({"state": "shadow_only", "results": search_refs(
        shadow, raw, args.query, args.limit)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
