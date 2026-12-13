"""Pure guard for the known-invalid M3 V1 projection snapshot."""
from __future__ import annotations

LEGACY_REVISION = 1858
LEGACY_TRAITS = 18


class QuarantinedProjectionError(ValueError):
    pass


def is_legacy_snapshot(state):
    """Conservative known-shape guard; not an identity proof by itself."""
    if isinstance(state, dict):
        algorithm, revision, tendencies = (
            state.get("algorithm_version"), state.get("revision"), state.get("tendencies"))
    else:
        algorithm = getattr(state, "algorithm_version", None)
        revision = getattr(state, "revision", None)
        tendencies = getattr(state, "tendencies", None)
    return (algorithm == "0.1.0" and type(revision) is int
            and revision == LEGACY_REVISION
            and isinstance(tendencies, dict) and len(tendencies) == LEGACY_TRAITS)


def assert_not_legacy_snapshot(state):
    if is_legacy_snapshot(state):
        raise QuarantinedProjectionError(
            "M3 V1 historical projection is invalid; active consumption forbidden")
