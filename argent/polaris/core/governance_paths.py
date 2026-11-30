"""Read compatibility for the current and proposed governance-file layouts."""
from pathlib import Path
import re

_PERSONA = re.compile(r"Persona_v\d+(?:\.\d+)*\.md\Z")
_FIXED = {"Boot_Card.md", "Privacy_Fence.md", "Interim_Directives.md"}
_POLARIS = "argent/polaris/assets/persona/"
_AEGIS = "argent/aegis/rules/"

def governance_pair(relative):
    value = str(relative).replace("\\", "/")
    for prefix in ("persona/", _POLARIS, _AEGIS):
        if value.startswith(prefix):
            name = value[len(prefix):]
            break
    else:
        return None
    if not (_PERSONA.fullmatch(name) or name in _FIXED):
        return None
    target = (_AEGIS if name in {"Privacy_Fence.md", "Interim_Directives.md"} else _POLARIS) + name
    pair = ("persona/" + name, target)
    return pair if value in pair else None

def governance_path(root, relative):
    """Recognize only known aliases. Reject conflicting or unsafe files."""
    root = Path(root)
    pair = governance_pair(relative)
    if pair is None:
        return root / relative
    found = []
    for candidate in pair:
        item = root
        for part in candidate.split("/"):
            item = item / part
            if item.is_symlink():
                raise ValueError("unsafe_governance_symlink")
        if item.exists():
            if not item.is_file():
                raise ValueError("unsafe_governance_type")
            found.append(item)
    if len(found) > 1:
        raise ValueError("governance_layout_conflict")
    return found[0] if found else root / relative
