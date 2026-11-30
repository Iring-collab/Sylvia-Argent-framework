"""Pure source-checked rank fusion; no host or filesystem access."""

RRF_K = 40


def _source_rows(index):
    manifest = index.get("source_records")
    if not isinstance(manifest, dict):
        raise ValueError("Verified source manifest required")
    active = {}
    for entry in index.get("active", []):
        ids = entry.get("record_ids")
        if not isinstance(ids, list) or not ids:
            raise ValueError("Invalid active event")
        ids = tuple(ids)
        if not all(isinstance(i, str) and i in manifest for i in ids):
            raise ValueError("Unverifiable active event")
        for rid in ids:
            active[rid] = (ids, entry.get("last_recorded_at", ""))
    return active


def fuse_rankings(index, ranking_sources, limit=5):
    """Source-checked reciprocal-rank fusion, with provenance per result."""
    if not isinstance(limit, int) or not 1 <= limit <= 20:
        raise ValueError("Invalid result limit")
    active = _source_rows(index)
    scores, channels, missing = {}, {}, set()
    weights = {"lexical_v1": 1.0, "lexical_v2": 1.0, "semantic": 1.15}
    for channel, rows in ranking_sources.items():
        if channel not in weights or not isinstance(rows, list):
            raise ValueError("Invalid ranking channel")
        used_groups = set()
        for pos, row in enumerate(rows[:20]):
            if not isinstance(row, dict):
                raise ValueError("Invalid candidate row")
            identifiers = row.get("record_ids")
            if (not isinstance(identifiers, list) or not identifiers or
                    not all(isinstance(x, str) for x in identifiers)):
                raise ValueError("Malformed candidate references")
            verified = [x for x in identifiers if x in active]
            missing.update(x for x in identifiers if x not in active)
            if not verified:
                continue
            group, date = active[verified[0]]
            if tuple(group) in used_groups:
                continue
            used_groups.add(group)
            weight = weights[channel] / (RRF_K + pos + 1)
            scores[group] = scores.get(group, 0.0) + weight
            channels.setdefault(group, set()).add(channel)
    ordered = sorted(scores, key=lambda x: (
        -scores[x], -len(channels[x]), active[x[0]][1], x[0]))
    return {
        "candidates": [{
            "record_ids": list(key), "fused_score": round(scores[key], 7),
            "retrieved_by": sorted(channels[key]),
            "relevance_verified": False,
        } for key in ordered[:limit]],
        "unverifiable_source_ids": sorted(missing),
        "candidate_only": True,
        "identity_verified": False,
    }


