"""Authority layout relocation preflight: Git metadata only; never moves or reads source bodies."""
import argparse
import json
import re
import subprocess
from argent.atlas.core.authority_paths import logical_path, relative_for, MODULE

# Current candidate scope only; retained data roots are not relocated.
HOLD = ("memory/archive/", "memory/identity/", "memory/profiles/",
        "memory/exports/", "memory/private/")
SCAN_ROOTS = ("AGENTS.md", "README.md", ".agents", ".github", "memory_sync",
              "integrations", "plugins", "ops", "tools", "tests", "argent")
PATTERN = r"persona/|memory/|['\"]persona['\"]|['\"]memory['\"]"

def destination(path):
    # Current scope: recognized governance assets and managed
    # ATLAS shared sources. Historical assets and protected roots stay put.
    if path in ("persona/Privacy_Fence.md", "persona/Interim_Directives.md"):
        return "argent/aegis/rules/" + path.rsplit("/", 1)[1]
    if re.fullmatch(r"persona/Persona_v\d+(?:\.\d+)*\.md", path) or path == "persona/Boot_Card.md":
        return "argent/polaris/assets/" + path
    if path.startswith("memory/") and logical_path(path):
        return relative_for(MODULE, path)
    return None


def git(root, *args, allow_no_match=False):
    p = subprocess.run(["git", "-C", str(root), *args], capture_output=True, timeout=90)
    if p.returncode and not (allow_no_match and p.returncode == 1):
        raise RuntimeError("git_metadata_unavailable")
    return p.stdout

def tree(root, ref):
    if not re.fullmatch(r"[0-9a-f]{40,64}", ref):
        raise ValueError("exact_commit_required")
    result = {}
    for entry in git(root, "ls-tree", "-r", "-z", ref).split(b"\0"):
        if not entry:
            continue
        header, path = entry.split(b"\t", 1)
        mode, kind, oid = header.decode("ascii").split()
        result[path.decode("utf-8")] = (mode, kind, oid)
    return result

def plan(entries):
    moves = {}
    targets = set()
    held = []
    conflicts = []
    for old, meta in entries.items():
        new = destination(old)
        if new is None:
            if old.startswith(HOLD) or old.startswith(("memory/resources/", "memory/protocol/", "persona/")):
                held.append(old)
            continue
        if meta[0] not in ("100644", "100755") or meta[1] != "blob" or new in entries or new in targets:
            conflicts.append(old)
        moves[old] = new
        targets.add(new)
    return moves, held, conflicts

def compare(base, candidate):
    moves, held, conflicts = plan(base)
    missing = changed = 0
    duplicate = sum(destination(p) is not None for p in candidate)
    for old, new in moves.items():
        if new not in candidate:
            missing += 1
        elif base[old] != candidate[new]:
            changed += 1
    held_changed = sum(base[p] != candidate.get(p) for p in held)
    targets = set(moves.values())
    layout_roots = ("argent/polaris/assets/persona/",
                    "argent/aegis/rules/", "argent/atlas/memory/")
    unexpected = sum(p.startswith(layout_roots) and p not in targets and p not in base for p in candidate)
    return dict(planned=len(moves), missing=missing, changed=changed,
                old_paths_remaining=duplicate, held_changed=held_changed,
                unexpected_target_files=unexpected,
                base_conflicts=len(conflicts),
                bytes_and_single_location_verified=not any((missing, changed, duplicate, held_changed, unexpected, conflicts)))

def consumer_hits(root, ref):
    raw = git(root, "grep", "-I", "-l", "-z", "-E", PATTERN, ref, "--",
              *SCAN_ROOTS, allow_no_match=True)
    paths = []
    for raw_path in raw.split(b"\0"):
        if raw_path:
            name = raw_path.decode("utf-8")
            paths.append(name[len(ref)+1:] if name.startswith(ref+":") else name)
    return sorted(set(paths))

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", default=".")
    p.add_argument("--base", required=True)
    p.add_argument("--candidate")
    a = p.parse_args()
    entries = tree(a.root, a.base)
    moves, held, conflicts = plan(entries)
    hits = consumer_hits(a.root, a.base)
    out = {"base": a.base, "proposed_moves": len(moves), "held_sources": len(held),
           "base_conflicts": len(conflicts), "consumer_reference_files": hits,
           "production_cutover_authorized": False}
    if a.candidate:
        out["candidate"] = a.candidate
        out["comparison"] = compare(entries, tree(a.root, a.candidate))
        out["candidate_reference_files"] = consumer_hits(a.root, a.candidate)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 2 if conflicts or (a.candidate and not out["comparison"]["bytes_and_single_location_verified"]) else 0

if __name__ == "__main__":
    raise SystemExit(main())
