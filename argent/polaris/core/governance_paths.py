"""Canonical governance document path resolver (POLARIS + AEGIS)."""
from pathlib import Path, PurePosixPath
import re

_FIXED = {"Privacy_Fence.md", "Interim_Directives.md"}
_PERSONA_RE = re.compile(r"^Persona_v\d+(?:\.\d+)*\.md\Z")


def governance_path(root: Path | str, logical: str) -> Path:
    base = Path(root)
    rel = PurePosixPath(logical)
    if rel.is_absolute() or ".." in rel.parts or len(rel.parts) != 2 or rel.parts[0] != "persona":
        raise ValueError(f"Unsupported logical governance path: {logical}")
    name = rel.parts[1]
    if _PERSONA_RE.fullmatch(name):
        mod_path = base / "argent" / "polaris" / "assets" / "persona" / name
    elif name in _FIXED:
        mod_path = base / "argent" / "aegis" / "rules" / name
    else:
        raise ValueError(f"Unsupported governance document: {logical}")
    if mod_path.is_file():
        return mod_path
    legacy = base / "persona" / name
    if legacy.is_file():
        return legacy
    return mod_path
