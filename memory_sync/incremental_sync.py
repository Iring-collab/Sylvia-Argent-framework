#!/usr/bin/env python3
"""Lightweight Git change->memory tasks planner. Not a second sync transport.

No memory text is read into output. "ack" is a host claim, not proof of use.
One cursor per endpoint, stored outside tracked memory files.
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import sys

SCHEMA = 2
LEGACY_SCHEMA = 1
SHA = re.compile(r"[0-9a-f]{40}\Z")
MAX_PATHS = 100000

# This script is also launched directly by the existing session-start hook.
# Add the repository root before importing the host-neutral WEAVE core.
_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))
from argent.weave.core.change_scope import ACTIONS, ORDER, scope




def git(root, *args, allow_failure=False):
    x = subprocess.run(["git", *args], cwd=root, capture_output=True, timeout=15)
    if x.returncode and not allow_failure:
        raise RuntimeError("git_command_failed")
    return x.stdout if x.returncode == 0 else None


def commit(root, ref):
    raw = git(root, "rev-parse", "--verify", ref + "^{commit}", allow_failure=True)
    if raw is None:
        raise ValueError("target_ref_unavailable")
    sha = raw.decode("ascii").strip()
    if not SHA.fullmatch(sha):
        raise ValueError("invalid_commit")
    return sha


def list_tree(root, to):
    out = git(root, "ls-tree", "-r", "--name-only", "-z", to)
    return [x.decode("utf-8", "surrogateescape") for x in out.split(b"\0") if x]


def diff_names(root, before, after):
    raw = git(root, "diff", "--name-only", "-z", "--no-renames", before, after, "--")
    return [x.decode("utf-8", "surrogateescape") for x in raw.split(b"\0") if x]


def read_cursor(path):
    path = Path(path)
    if path.is_symlink():
        raise ValueError("cursor_symlink")
    if not path.is_file():
        return {}
    if path.stat().st_size > 16384:
        raise ValueError("cursor_too_large")
    obj = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(obj, dict):
        raise ValueError("cursor_schema_mismatch")
    if obj.get("schema") == LEGACY_SCHEMA:
        # A v1 endpoint-wide cursor only proves the scopes explicitly listed
        # as completed. Do not promote its global commit to unacknowledged
        # scopes during migration.
        commit = obj.get("last_completed_commit")
        completed = obj.get("completed_scopes", [])
        if not isinstance(completed, list) or any(x not in ACTIONS for x in completed):
            raise ValueError("cursor_schema_mismatch")
        cursors = {scope: commit for scope in completed
                   if isinstance(commit, str) and SHA.fullmatch(commit)}
        return {**obj, "schema": SCHEMA, "scope_cursors": cursors}
    if obj.get("schema") != SCHEMA:
        raise ValueError("cursor_schema_mismatch")
    if not isinstance(obj.get("scope_cursors", {}), dict):
        raise ValueError("cursor_schema_mismatch")
    return obj


def tasks(root, target="HEAD", cursor_path=None):
    root = Path(root).resolve()
    if cursor_path is None:
        cursor_path = root / ".memory-sync/incremental_cursor.json"
    cursor = read_cursor(cursor_path)
    to = commit(root, target)
    tree_paths = list_tree(root, to)
    if len(tree_paths) > MAX_PATHS:
        raise ValueError("excessive_changes")
    present_scopes = {category for path in tree_paths
                      if (category := scope(path)) is not None}
    scope_cursors = cursor.get("scope_cursors", {})
    counts, scope_from = {}, {}
    any_cursor, all_incremental = bool(scope_cursors), True
    for name in ORDER:
        before = scope_cursors.get(name)
        if before is not None and not SHA.fullmatch(before):
            raise ValueError("cursor_commit_invalid")
        paths = []
        if before:
            check = subprocess.run(["git", "merge-base", "--is-ancestor", before, to],
                                   cwd=root, capture_output=True, timeout=15)
            if check.returncode == 0:
                paths = diff_names(root, before, to)
            else:
                all_incremental = False
                paths = tree_paths
        else:
            all_incremental = False
            paths = tree_paths
        count = sum(scope(path) == name for path in paths)
        if count or not before:
            counts[name] = count
            scope_from[name] = before
    mode = "incremental" if any_cursor and all_incremental else "full_baseline"
    aggregate_from = next(iter(set(scope_from.values()))) if scope_from and len(set(scope_from.values())) == 1 else None
    actions = [{"scope": name, "priority": ACTIONS[name][0],
                "from": scope_from.get(name), "to": to,
                "changed_files": counts[name], "steps": ACTIONS[name][1]}
               for name in ORDER if name in counts]
    return {"schema": SCHEMA, "from": aggregate_from, "to": to, "mode": mode,
            "state": "changes_pending" if actions else "up_to_date",
            "changed_scopes": actions, "changed_files_total": sum(counts.values()),
            "present_scopes": sorted(present_scopes),
            "cursor_is_host_claim": True, "raw_memory_content_in_output": False}


def acknowledge(root, target, cursor_path, completed):
    result = tasks(root, target, cursor_path)
    required = {a["scope"] for a in result["changed_scopes"]}
    present = set(result["present_scopes"])
    completed = set(completed)
    # A host may reprocess an unchanged scope (for example, rebuild and verify
    # its index) and must be able to record that completed waterline too.
    # Changed scopes still require the caller's explicit completed receipt.
    if not completed or not completed <= (required | present):
        raise ValueError("invalid_scope_receipt")
    path = Path(cursor_path)
    if path.is_symlink():
        raise ValueError("cursor_symlink")
    path.parent.mkdir(parents=True, exist_ok=True)
    old_cursor = read_cursor(path)
    scope_cursors = dict(old_cursor.get("scope_cursors", {}))
    for name in completed:
        scope_cursors[name] = result["to"]
    fully_current = all(scope_cursors.get(name) == result["to"]
                        for name in result["present_scopes"])
    receipt = {
        "schema": SCHEMA,
        "last_completed_commit": (result["to"] if fully_current
                                  else old_cursor.get("last_completed_commit")),
        "completed_scopes": sorted(completed),
        "scope_cursors": scope_cursors,
        "recorded_at": datetime.now(timezone.utc).isoformat(),
        "evidence": "self_reported_by_host_not_independent_verification"
    }
    fd, tmp = tempfile.mkstemp(prefix=".incremental-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(receipt, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return {"state": "cursor_recorded", "to":result["to"],
            "completed_scopes":sorted(completed),
            "pending_scopes": sorted(required - completed),
            "last_completed_commit": receipt["last_completed_commit"],
            "independently_verified": False}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    p.add_argument("--ref", default="HEAD", help="Git commit or ref already fetched locally")
    p.add_argument("--cursor", type=Path)
    p.add_argument("--ack", action="store_true", help="Record only after host actually executes tasks")
    p.add_argument("--completed", nargs="*", default=[])
    a = p.parse_args()
    root = a.root.resolve()
    cursor = a.cursor or (root / ".memory-sync/incremental_cursor.json")
    try:
        result = acknowledge(root, a.ref, cursor, a.completed) if a.ack else tasks(root, a.ref, cursor)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        # Never echo paths, remote URLs, memory content or arbitrary git stderr.
        print(json.dumps({"state": "unverified", "reason": type(exc).__name__}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
