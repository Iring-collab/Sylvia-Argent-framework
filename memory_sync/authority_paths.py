"""Compatibility entry for the ATLAS authority path contract."""
from pathlib import Path
import sys

_root = str(Path(__file__).resolve().parents[1])
if _root not in sys.path:
    sys.path.insert(0, _root)
from argent.atlas.core.authority_paths import (
    AuthorityLayoutError, LEGACY, MODULE, MARKER, LAYOUT, COLLECTIONS, FILES,
    managed_name, logical_path, relative_for, atlas_layout, atlas_root,
    atlas_relative, atlas_path, git_layout, git_relative,
)
