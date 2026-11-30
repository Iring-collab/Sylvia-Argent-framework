"""ATLAS shared-memory authority layout. Explicit cutover; never infer from data.

The old logical addresses remain valid identifiers. Only this adapter maps
them to filesystem or pinned Git paths. Derived caches and protected archive,
identity, profiles, protocol and private collections retain their own paths.
"""
import json
from pathlib import Path, PurePosixPath
import re
import subprocess

LEGACY = "memory"
MODULE = "argent/atlas/memory"
MARKER = "argent/atlas/core/authority-layout.json"
LAYOUT = {"schema_version": 1, "layout": "argent"}
COLLECTIONS = frozenset(("events", "episodes", "event_variants"))
FILES = frozenset(("working_state.md", "working_content.md", "working_history.md",
                   "working_view_manifest.json", "working_view_intake.jsonl",
                   "working_view_drafts.jsonl", "supersession_adjudications.json",
                   "change_log.md"))
SHARD = re.compile(r"(?:long_term|short_term)(?:_[a-z0-9_-]+)?\.md\Z")


class AuthorityLayoutError(ValueError):
    pass


def managed_name(name):
    return name in COLLECTIONS or name in FILES or bool(SHARD.fullmatch(name))


def logical_path(relative):
    """Return the legacy logical address for managed sources only."""
    value = str(relative).replace("\\", "/")
    for prefix in (MODULE + "/", LEGACY + "/"):
        if value.startswith(prefix):
            tail = value[len(prefix):]
            break
    else:
        return None
    parts = tail.split("/")
    if any(p in ("", ".", "..") for p in parts) or not managed_name(parts[0]):
        return None
    if len(parts) > 1 and parts[0] not in COLLECTIONS:
        return None
    return LEGACY + "/" + tail


def relative_for(layout, relative):
    logical = logical_path(relative)
    if logical is None:
        return str(relative)
    if layout not in (LEGACY, MODULE):
        raise AuthorityLayoutError("unknown_authority_layout")
    return layout + logical[len(LEGACY):]


def _safe(root, relative):
    p = Path(root)
    for part in PurePosixPath(relative).parts:
        p = p / part
        if p.is_symlink():
            raise AuthorityLayoutError("authority_symlink")
    return p


def _marker_layout(raw):
    if raw is None:
        return LEGACY
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError) as exc:
        raise AuthorityLayoutError("authority_marker_invalid") from exc
    if value != LAYOUT:
        raise AuthorityLayoutError("authority_marker_invalid")
    return MODULE


def _assert_absent_sources(root, other):
    folder = _safe(root, other)
    if not folder.exists():
        return
    if not folder.is_dir():
        raise AuthorityLayoutError("authority_root_not_directory")
    if any(managed_name(p.name) for p in folder.iterdir()):
        raise AuthorityLayoutError("authority_layout_split")


def atlas_layout(root):
    root = Path(root)
    marker = _safe(root, MARKER)
    if marker.exists():
        if not marker.is_file() or marker.stat().st_size > 4096:
            raise AuthorityLayoutError("authority_marker_invalid")
        layout = _marker_layout(marker.read_bytes())
    else:
        layout = LEGACY
    _assert_absent_sources(root, MODULE if layout == LEGACY else LEGACY)
    return layout


def atlas_root(root):
    return _safe(root, atlas_layout(root))


def atlas_relative(root, relative):
    logical = logical_path(relative)
    if logical is None:
        return str(relative)
    result = relative_for(atlas_layout(root), logical)
    _safe(root, result)
    return result


def atlas_path(root, relative):
    return Path(root) / atlas_relative(root, relative)


def _git(root, *args):
    p = subprocess.run(["git", "-C", str(root), *args], capture_output=True,
                       timeout=30)
    if p.returncode:
        raise AuthorityLayoutError("authority_git_unavailable")
    return p.stdout


def git_layout(root, ref):
    """Check a pinned Git snapshot, even before worktree checkout."""
    commit = _git(root, "rev-parse", "--verify", ref + "^{commit}").decode("ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{40,64}", commit):
        raise AuthorityLayoutError("authority_git_commit_invalid")
    marker = _git(root, "ls-tree", "-z", commit, "--", MARKER)
    if marker:
        mode, kind, _ = marker.split(b"\t", 1)[0].split()
        if mode != b"100644" or kind != b"blob":
            raise AuthorityLayoutError("authority_marker_invalid")
        raw = _git(root, "show", commit + ":" + MARKER)
        if len(raw) > 4096:
            raise AuthorityLayoutError("authority_marker_invalid")
    else:
        raw = None
    layout = _marker_layout(raw)
    other = MODULE if layout == LEGACY else LEGACY
    # ls-tree of a directory lists just its immediate children; no source bytes.
    if _git(root, "ls-tree", "-z", commit, "--", other):
        entries = _git(root, "ls-tree", "-z", commit + ":" + other)
        for line in entries.split(b"\0"):
            if line and managed_name(line.split(b"\t", 1)[1].decode("utf-8")):
                raise AuthorityLayoutError("authority_git_layout_split")
    return layout


def git_relative(root, ref, relative):
    return relative_for(git_layout(root, ref), relative)
