"""Host-neutral PULSE effective revision diagnosis."""

def diagnose(index):
    statuses = index.get("effective_record_status", {})
    if not isinstance(statuses, dict):
        raise ValueError("Effective revision projection missing; update merge.py first")
    counts = {key: sum(value == key for value in statuses.values())
              for key in ("active", "superseded", "archived")}
    flags = index.get("revision_flags_by_id", {})
    review = index.get("review", {})
    return {
        "schema_version": 1,
        "input_count": index.get("input_count", 0),
        "files_seen": index.get("source_files_seen", index.get("input_count", 0)),
        "status_counts": counts,
        "flagged_record_count": len(flags),
        "review_counts": {key: len(items) for key, items in sorted(review.items())},
        "source_validation": ("partial_unverified" if index.get("recovery_status")
                              else "complete_for_readable_sources"),
        "reminder": ("Read-only diagnostic of the current source directory only; "
                     "supersession forks are not automatically resolved, "
                     "and no Host runtime integration is implied."),
    }

