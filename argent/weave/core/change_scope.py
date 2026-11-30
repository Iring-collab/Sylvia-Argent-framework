"""WEAVE pure change-scope classification and task contract.

This module classifies repository paths only. Git execution, cursor persistence,
and host acknowledgement remain in memory_sync.incremental_sync.
"""
import re

ACTIONS = {
    "rules": ("P0", ("load_rules", "verify_active_version")),
    "persona": ("P0", ("reload_persona_and_privacy", "verify_loaded_sha")),
    "identity": ("P0", ("verify_source_integrity", "refresh_identity_links")),
    "events": ("P0", ("verify_immutable_sources", "refresh_event_index")),
    "sync_runtime": ("P0", ("run_sync_compatibility_smoke", "verify_hook_configuration")),
    "long_term": ("P1", ("read_all_long_term_shards", "refresh_recall_index")),
    "short_term": ("P1", ("read_all_short_term_shards", "refresh_recent_context")),
    "episodes": ("P1", ("refresh_episode_index", "read_related_episode_on_demand")),
    "raw_archive": ("P1", ("verify_archive_manifest_if_present", "refresh_history_pointer")),
    "personal": ("P1", ("refresh_personal_locator", "retain_on_demand_only")),
    "private": ("P1", ("verify_private_manifest", "refresh_private_index_if_authorized")),
    "other_runtime": ("P2", ("consider_adapter_reload",)),
    "other": ("P2", ("review_if_relevant",)),
}
ORDER = tuple(ACTIONS)

def scope(path):
    if path == "argent/atlas/core/authority-layout.json":
        return "sync_runtime"
    if path.startswith("argent/atlas/memory/"):
        path = "memory/" + path[len("argent/atlas/memory/"):]
    if path == "AGENTS.md" or path in {"memory/README.md", "docs/FILE_COMPONENT_AUTHORING_STANDARD.md"}:
        return "rules"
    if path.startswith(("persona/", "argent/polaris/assets/persona/", "argent/aegis/rules/")):
        return "persona"
    if path.startswith("memory/identity/") or path == "memory/memory_record.schema.json":
        return "identity"
    if path.startswith("memory/events/"):
        return "events"
    if path in {"memory_sync/sync.py", "memory_sync/merge.py",
                "memory_sync/event_reader.py", "memory_sync/session_start_hook.py",
                "memory_sync/incremental_sync.py", "integrations/dsh/memory_gates/effective_revision_gate.cjs"}:
        return "sync_runtime"
    if re.fullmatch(r"memory/long_term(?:_[a-z0-9_-]+)?\.md", path):
        return "long_term"
    if re.fullmatch(r"memory/short_term(?:_[a-z0-9_-]+)?\.md", path):
        return "short_term"
    if path.startswith("memory/episodes/"):
        return "episodes"
    if path.startswith("memory/archive/"):
        return "raw_archive"
    if path.startswith("personal_memories/"):
        return "personal"
    if path.startswith("private_memories/"):
        return "private"
    # Newly migrated ARGENT modules must never vanish from the Git delta
    # planner. Route privacy/persona owners to P0 persona verification,
    # memory/coordination owners to P0 sync smoke, diagnostic/unknown to P2.
    if path.startswith("argent/"):
        module = path.split("/", 2)[1]
        if module in {"polaris", "aegis", "morph"}:
            return "persona"
        if module in {"atlas", "weave", "lantern", "silverline", "beacon"}:
            return "sync_runtime"
        return "other_runtime"
    if path.startswith(("memory_sync/", "integrations/", ".github/", "docs/")):
        return "other_runtime"
    return None

