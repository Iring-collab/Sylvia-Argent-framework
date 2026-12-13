"""Audit git paths against ATLAS / POLARIS / AEGIS module authority."""
import argparse
import json
import re
import subprocess
from argent.atlas.core.authority_paths import logical_path, relative_for, MODULE


def classify_git_path(path: str) -> str:
    if path in ("argent/aegis/rules/Privacy_Fence.md", "argent/aegis/rules/Interim_Directives.md",
                "persona/Privacy_Fence.md", "persona/Interim_Directives.md"):
        return "AEGIS"
    if re.fullmatch(r"(?:argent/polaris/assets/)?persona/Persona_v\d+(?:\.\d+)*\.md", path):
        return "POLARIS"
    if path.startswith(("argent/atlas/", "memory/")):
        return "ATLAS"
    return "OTHER"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=".")
    args = parser.parse_args()
    out = subprocess.run(["git", "ls-files"], cwd=args.root, capture_output=True, text=True, check=True).stdout
    counts: dict[str, int] = {}
    for line in out.splitlines():
        bucket = classify_git_path(line.strip())
        counts[bucket] = counts.get(bucket, 0) + 1
    print(json.dumps({"layout": MODULE, "counts": counts, "sample_events_rel": relative_for(MODULE, logical_path("memory/events"))}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
