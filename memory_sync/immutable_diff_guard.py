"""Audit Git tree changes to detect modification of canonical memory sources.

Inspect name/status metadata only. No source text, secret or personal memory
content is read or printed. The guard protects routine merges and CI; GitHub
branch rules must enforce required checks to prevent bypass.
"""
import argparse
import re
import subprocess
try:
    from .authority_paths import git_layout, relative_for, LEGACY, MODULE
except ImportError:
    from authority_paths import git_layout, relative_for, LEGACY, MODULE

HEX = re.compile(r"^[0-9a-f]{40,64}$")


def is_immutable(path):
    return (
        (path.startswith(("memory/events/", "argent/atlas/memory/events/")) and path.endswith(".json"))
        or (path.startswith("memory/identity/") and path.endswith(".json"))
        or (path.startswith("personal_memories/")
            and path != "personal_memories/README.md")
        or path == "memory/archive/openai_export_filtered.jsonl"
    )


def violations(name_status):
    """Return opaque change categories, never protected filenames or contents."""
    issues = []
    for line in name_status.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            raise ValueError("Malformed Git name-status line")
        status = parts[0]
        if not status or status[0] not in "ACDMRTU":
            raise ValueError("Unexpected Git change status")
        paths = parts[1:]
        if status[0] in "RC" and len(paths) != 2:
            raise ValueError("Malformed Git rename/copy change")
        if status[0] not in "RC" and len(paths) != 1:
            raise ValueError("Malformed Git change")
        # New file additions are safe; renames still remove an old canonical
        # path, so they must not be used to shuffle original source records.
        if status == "A":
            continue
        if any(is_immutable(p) for p in paths):
            issues.append(status[0])
    return issues


def event_tree(ref, layout):
    """Map relative event paths to exact Git mode/type/blob; read no bodies."""
    prefix = relative_for(layout, "memory/events")
    result = subprocess.run(
        ["git", "ls-tree", "-r", "-z", "--full-tree", ref, "--", prefix],
        capture_output=True, timeout=45, check=False,
    )
    if result.returncode:
        raise RuntimeError("Git event tree unavailable")
    files = {}
    for row in result.stdout.split(b"\0"):
        if not row:
            continue
        meta, raw_path = row.split(b"\t", 1)
        mode, kind, oid = meta.split()
        path = raw_path.decode("utf-8")
        if (not path.startswith(prefix + "/") or
                mode != b"100644" or kind != b"blob"):
            raise ValueError("Unsafe event tree entry")
        files[path[len(prefix)+1:]] = (mode, kind, oid)
    return files


def event_tree_violations(before, after, before_layout, after_layout):
    # Only the explicit legacy -> ARGENT transition may change paths, and
    # exactly the complete original tree must survive without added/changed bytes.
    if before_layout == MODULE and after_layout != MODULE:
        return ["layout_reversal"]
    if before_layout != after_layout:
        return [] if before == after else ["relocation_not_byte_identical"]
    return ["D" if name not in after else "M"
            for name, value in before.items() if after.get(name) != value]


def audit(base, head):
    if not HEX.fullmatch(base) or not HEX.fullmatch(head):
        raise ValueError("Commit references must be exact hex hashes")
    old_layout = git_layout(".", base)
    new_layout = git_layout(".", head)
    events = event_tree_violations(event_tree(base, old_layout),
                                   event_tree(head, new_layout),
                                   old_layout, new_layout)
    result = subprocess.run(
        ["git", "diff", "--name-status", "--no-renames", base, head, "--",
         "memory/identity", "memory/archive", "personal_memories"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=45, check=False,
    )
    if result.returncode:
        raise RuntimeError("Git tree diff unavailable")
    return events + violations(result.stdout)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--base", required=True)
    p.add_argument("--head", required=True)
    args = p.parse_args()
    try:
        issues = audit(args.base, args.head)
    except (ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
        p.exit(2, "Integrity audit unavailable: " + type(exc).__name__ + "\n")
    if issues:
        p.exit(1, "Canonical memory source mutation detected: " +
               str(len(issues)) + " changes; review separately\n")
    print("Canonical memory source metadata audit passed.")


if __name__ == "__main__":
    main()
