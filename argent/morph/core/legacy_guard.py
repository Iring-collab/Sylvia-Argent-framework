"""Public projection guard. Deployment-specific historical deny-lists are not shipped."""

class QuarantinedProjectionError(ValueError):
    pass


def is_legacy_snapshot(state):
    if isinstance(state, dict):
        return state.get("quarantined") is True
    return getattr(state, "quarantined", False) is True


def assert_not_legacy_snapshot(state):
    if is_legacy_snapshot(state):
        raise QuarantinedProjectionError("Quarantined projection cannot be consumed")
