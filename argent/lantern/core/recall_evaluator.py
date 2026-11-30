"""Metadata-only M2 retrieval comparison; never imports or prints private source text.

Input is an authorized, locally prepared JSON fixture of case IDs and canonical
source IDs, not conversation excerpts. Results are aggregate counts and rates.
This measures retrieval/injection only, not source authenticity or answer truth.
"""
import argparse
import json
from pathlib import Path


class EvaluationError(ValueError):
    pass


def _ids(value, field):
    if not isinstance(value, list) or len(value) > 100:
        raise EvaluationError(field + " must be a list of at most 100 IDs")
    if any(not isinstance(v, str) or not v or len(v) > 256 for v in value):
        raise EvaluationError(field + " has an invalid ID")
    if len(set(value)) != len(value):
        raise EvaluationError(field + " contains duplicate IDs")
    return value


def _rate(numerator, denominator):
    return round(numerator / denominator, 4) if denominator else None


def evaluate(payload):
    if not isinstance(payload, dict) or payload.get("schema_version") != 1:
        raise EvaluationError("Expected schema_version=1")
    k = payload.get("k", 5)
    if type(k) is not int or not 1 <= k <= 20:
        raise EvaluationError("k must be an integer from 1 to 20")
    cases = payload.get("cases")
    runs = payload.get("runs")
    if not isinstance(cases, list) or not 1 <= len(cases) <= 1000:
        raise EvaluationError("cases must contain 1 to 1000 items")
    if not isinstance(runs, list) or not 1 <= len(runs) <= 12:
        raise EvaluationError("runs must contain 1 to 12 items")

    cases_by_id = {}
    for case in cases:
        if not isinstance(case, dict):
            raise EvaluationError("case must be an object")
        cid = case.get("id")
        if not isinstance(cid, str) or not cid or len(cid) > 128 or cid in cases_by_id:
            raise EvaluationError("invalid or duplicate case id")
        expected = _ids(case.get("expected"), "case.expected")
        forbidden = _ids(case.get("forbidden", []), "case.forbidden")
        if set(expected) & set(forbidden):
            raise EvaluationError("expected and forbidden IDs overlap")
        cases_by_id[cid] = (set(expected), set(forbidden))

    output = {"schema_version": 1, "k": k, "case_count": len(cases_by_id),
              "runs": [], "interpretation": (
                  "ID-based retrieval/injection diagnostic only; no source verification, "
                  "identity authorization, semantic correctness, or answer-use claim.")}
    seen_runs = set()
    for run in runs:
        if not isinstance(run, dict):
            raise EvaluationError("run must be an object")
        name = run.get("name")
        if (not isinstance(name, str) or not name or len(name) > 64
                or name in seen_runs):
            raise EvaluationError("invalid or duplicate run name")
        seen_runs.add(name)
        responses = run.get("responses")
        if not isinstance(responses, list) or len(responses) != len(cases_by_id):
            raise EvaluationError("run must have exactly one response per case")

        response_by_id = {}
        for response in responses:
            if not isinstance(response, dict):
                raise EvaluationError("response must be an object")
            cid = response.get("id")
            if cid not in cases_by_id or cid in response_by_id:
                raise EvaluationError("unknown or duplicate response case id")
            retrieved = _ids(response.get("retrieved"), "response.retrieved")
            injected = _ids(response.get("injected"), "response.injected")
            response_by_id[cid] = (retrieved, injected)
        if set(response_by_id) != set(cases_by_id):
            raise EvaluationError("missing response case")

        positives = negatives = hit1 = hitk = injection_hits = 0
        negative_injections = stale_injections = 0
        reciprocal_rank = 0.0
        for cid, (expected, forbidden) in cases_by_id.items():
            retrieved, injected = response_by_id[cid]
            top = retrieved[:k]
            if expected:
                positives += 1
                rank = next((i for i, item in enumerate(top, 1) if item in expected), None)
                if rank is not None:
                    hitk += 1
                    reciprocal_rank += 1.0 / rank
                    if rank == 1:
                        hit1 += 1
                injection_hits += bool(expected.intersection(injected))
            else:
                negatives += 1
                negative_injections += bool(injected)
            stale_injections += bool(forbidden.intersection(injected))

        output["runs"].append({
            "name": name,
            "positive_cases": positives,
            "negative_cases": negatives,
            "hit_at_1": _rate(hit1, positives),
            "hit_at_k": _rate(hitk, positives),
            "mrr_at_k": round(reciprocal_rank / positives, 4) if positives else None,
            "expected_source_injected_rate": _rate(injection_hits, positives),
            "zero_injection_negative_rate": _rate(negatives - negative_injections, negatives),
            "negative_injection_cases": negative_injections,
            "forbidden_source_injection_cases": stale_injections,
        })
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    args = parser.parse_args()
    result = evaluate(json.loads(args.input.read_text(encoding="utf-8")))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
