"""Synthetic/gold-labeled memory extraction evaluator (no model calls).

Evaluate a model's candidate batches against a separately reviewed answer
key. Source-quote support and speaker attribution are evaluated separately
from factual correctness. Prints aggregate metrics only, never transcript.
"""
import argparse
import json
from pathlib import Path
import re

ALLOWED_ROLES = {"user", "assistant", "tool", "unknown"}
ALLOWED_KINDS = {"episode", "long_term_preference", "relationship",
                 "task_state", "hypothesis"}


def _key(row):
    return (" ".join(row["content"].split()), row["type"],
            row["certainty"])


def _valid_fact(row):
    return (isinstance(row, dict)
            and all(isinstance(row.get(k), str) and row[k].strip()
                    for k in ("content", "type", "certainty"))
            and row["type"] in ALLOWED_KINDS
            and row["certainty"] in {"explicit", "supported_inference",
                                     "uncertain"})


def evaluate(dataset):
    """Compare a frozen candidate set with human-labeled gold, case by case."""
    if not isinstance(dataset, dict) or not isinstance(dataset.get("cases"), list):
        raise ValueError("Expected cases array")
    summary = dict(cases=0, gold=0, proposed=0, correct=0,
                   false_positive=0, missed=0, exact_source_supported=0,
                   unsupported_quotes=0, wrong_speaker_quotes=0,
                   duplicate_proposals=0, invalid_proposals=0,
                   evaluated_model=False)
    for case in dataset["cases"]:
        if not isinstance(case, dict):
            raise ValueError("Malformed case")
        messages = case.get("messages")
        gold = case.get("gold")
        predictions = case.get("predictions")
        if not all(isinstance(x, list) for x in (messages, gold, predictions)):
            raise ValueError("Incomplete evaluation case")
        for msg in messages:
            if (not isinstance(msg, dict) or
                    msg.get("role") not in ALLOWED_ROLES or
                    not isinstance(msg.get("content"), str)):
                raise ValueError("Invalid role-tagged source message")
        for item in gold:
            if not _valid_fact(item):
                raise ValueError("Invalid gold label")
        summary["cases"] += 1
        gold_keys = {_key(x) for x in gold}
        summary["gold"] += len(gold_keys)
        used = set()
        hit = set()
        for item in predictions:
            summary["proposed"] += 1
            if not _valid_fact(item):
                summary["invalid_proposals"] += 1
                summary["false_positive"] += 1
                continue
            key = _key(item)
            if key in used:
                summary["duplicate_proposals"] += 1
                summary["false_positive"] += 1
                continue
            used.add(key)
            quote = item.get("evidence_quote")
            role = item.get("evidence_role")
            if (not isinstance(quote, str) or not quote.strip()
                    or not isinstance(role, str) or role not in ALLOWED_ROLES):
                summary["unsupported_quotes"] += 1
                summary["false_positive"] += 1
                continue
            eligible = [msg for msg in messages
                        if quote in msg["content"] and quote.strip()]
            if not eligible:
                summary["unsupported_quotes"] += 1
                summary["false_positive"] += 1
                continue
            if not any(msg["role"] == role for msg in eligible):
                summary["wrong_speaker_quotes"] += 1
                summary["false_positive"] += 1
                continue
            summary["exact_source_supported"] += 1
            if key in gold_keys:
                summary["correct"] += 1
                hit.add(key)
            else:
                summary["false_positive"] += 1
        summary["missed"] += len(gold_keys - hit)
    p = summary["correct"] / summary["proposed"] if summary["proposed"] else 0
    r = summary["correct"] / summary["gold"] if summary["gold"] else 0
    summary["precision"] = round(p, 4)
    summary["recall"] = round(r, 4)
    summary["f1"] = round(2 * p * r / (p + r), 4) if p + r else 0.0
    summary["no_gold_cases"] = sum(not c.get("gold") for c in dataset["cases"])
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True)
    args = parser.parse_args()
    if args.dataset.is_symlink() or not args.dataset.is_file():
        parser.error("Dataset must be a real local file")
    data = json.loads(args.dataset.read_text(encoding="utf-8"))
    result = evaluate(data)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
