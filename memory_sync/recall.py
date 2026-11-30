"""On-demand keyword/CJK retrieval from the existing derived memory index.

No network, model calls, database, or new canonical memory files. Events remain
the source of truth. This is a relevance aid, not identity authorization.
"""
import argparse
import json
import os
from pathlib import Path
import re
import unicodedata


def _normalize(text):
    return unicodedata.normalize("NFKC", text).casefold()


def _terms(text):
    """Chinese bigrams and English words; no third-party segmenter required."""
    text = _normalize(text)
    terms = set(re.findall(r"[a-z0-9_]{2,}", text))
    for run in re.findall(r"[\u3400-\u9fff]+", text):
        terms.update(run[i:i + 2] for i in range(len(run) - 1))
        if len(run) == 1:
            terms.add(run)
    return terms


def _entry_text(entry):
    """检索用文本：正文加用户原话。

    user_words 单独存在、不并入 content，但「按我说过的话找」必须能命中，
    所以词面匹配把两者一起算；返回给调用方的 content 仍是正文，不混入原话。
    """
    body = entry.get("content", "")
    words = entry.get("user_words")
    if isinstance(words, list):
        extra = " ".join(word for word in words if isinstance(word, str) and word.strip())
        if extra:
            body = body + " " + extra
    return body


def search(index, query, limit=5):
    """Return only matching active entries; history requires direct source review."""
    if not isinstance(query, str) or not query.strip():
        return []
    query_normal = _normalize(query.strip())
    query_terms = _terms(query)
    if not query_terms:
        return []
    matches = []
    for entry in index.get("active", []):
        content = _entry_text(entry)
        content_normal = _normalize(content)
        overlap = query_terms & _terms(content)
        exact = len(query_normal) >= 3 and query_normal in content_normal
        if not overlap and not exact:
            continue
        # Prefer precision: sharing a few common characters is not enough to
        # answer a specific multi-character factual query.
        if len(query_terms) >= 4 and len(overlap) / len(query_terms) < 0.7 and not exact:
            continue
        score = len(overlap) * 2
        if exact:
            score += 10
        if entry.get("certainty") == "explicit":
            score += 1
        matches.append((score, entry.get("last_recorded_at", ""),
                        entry.get("record_ids", [""])[0], entry))
    matches.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    results = []
    for score, _, _, entry in matches[:max(1, min(int(limit), 20))]:
        results.append({
            "score": score,
            "record_ids": entry.get("record_ids", []),
            "recorded_at": entry.get("last_recorded_at"),
            "type": entry["type"],
            "certainty": entry["certainty"],
            "content": entry["content"],
            "sources": entry.get("sources", []),
            "source_records": {record_id: index.get('source_records', {}).get(record_id, {})
                               for record_id in entry.get('record_ids', [])},
        })
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("query", help="Keywords or a phrase to find in active memories")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--limit", type=int, default=5)
    args = parser.parse_args()
    if os.environ.get('ARGENT_TRUSTED_PRIVATE') != '1':
        parser.error('Internal recall requires a trusted private runtime; no index was read')
    path = args.root.resolve() / "memory/merged/index.json"
    if path.is_symlink() or not path.is_file():
        parser.error("No derived index; run python memory_sync/merge.py first")
    index = json.loads(path.read_text(encoding="utf-8-sig"))
    print(json.dumps({"query": args.query, "results": search(index, args.query, args.limit)},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
