"""Validate event candidates before atomically publishing immutable memories."""
import argparse
import datetime
import json
import os
from pathlib import Path
try:
    from .authority_paths import atlas_path
except ImportError:
    from authority_paths import atlas_path
import re
import subprocess
import sys
try:
    from .sync import event_bytes, atomic_new, SyncError, safe_directory
except ImportError:
    from sync import event_bytes, atomic_new, SyncError, safe_directory


def trigger_index(root, debounce=5.0):
    """Public edition does not install a background index trigger."""
    return False


# JSON Schema recorded_at is a calendar date or an offset-aware ISO date-time.
# Historical event readers intentionally accept some older formats; new writers
# must not make an invalid timestamp immutable merely because its date prefix parses.
_CANONICAL_RECORDED_AT = re.compile(
    r"^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$"
)


def _valid_canonical_recorded_at(value):
    if not isinstance(value, str) or not _CANONICAL_RECORDED_AT.fullmatch(value):
        return False
    try:
        if "T" not in value:
            return datetime.date.fromisoformat(value).isoformat() == value
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.tzinfo is not None and parsed.utcoffset() is not None
    except ValueError:
        return False


def validate_canonical_candidate(raw):
    """Keep new publication strict even when the sync reader accepts legacy projections."""
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SyncError("New event must be canonical UTF-8 JSON") from exc
    if not isinstance(obj, dict):
        raise SyncError("New event must be a JSON object")
    schema_path = Path(__file__).resolve().parents[1] / "memory" / "memory_record.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    properties = schema.get("properties", {})
    required = set(schema.get("required", ()))
    unknown = set(obj) - set(properties)
    missing = required - set(obj)
    if unknown or missing:
        raise SyncError("New event does not match the canonical memory schema")
    if obj.get("type") not in properties.get("type", {}).get("enum", ()):
        raise SyncError("New event type is not approved by the canonical schema")
    if not isinstance(obj.get("source"), list):
        raise SyncError("New event source must be a canonical string array")
    if not _valid_canonical_recorded_at(obj.get("recorded_at")):
        raise SyncError("New event recorded_at must be ISO date or offset-aware date-time")


def publish(root, candidate):
    root = Path(root).resolve()
    candidate = Path(candidate)
    if candidate.suffix != '.json':
        raise SyncError('Event candidate must use a .json filename')
    raw = event_bytes(candidate)  # compatibility projection is read-only
    validate_canonical_candidate(raw)
    folder = safe_directory(root, 'memory/events')
    target = folder / candidate.name
    if target.exists():
        if event_bytes(target) == raw:
            return 'unchanged'
        raise SyncError('Immutable event collision: ' + candidate.name)
    atomic_new(target, raw)
    return 'created'


def validate_all(root):
    # Existing pinned sources may predate the candidate schema. Publication above
    # still uses event_bytes unconditionally, including for a pinned filename.
    from event_reader import source_event_bytes
    files = sorted(atlas_path(root, 'memory/events').glob('*.json'))
    for path in files:
        source_event_bytes(path)
    return len(files)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--candidate', type=Path)
    args = parser.parse_args()
    try:
        result = publish(args.root, args.candidate) if args.candidate else validate_all(args.root)
        if result == 'created':
            # 相对 --root 会因触发子进程的 cwd=memory_sync 而被解析到错误目录
            trigger_index(Path(args.root).resolve())
        print(json.dumps({'validated': result}))
    except (SyncError, ValueError, OSError) as exc:
        parser.exit(1, type(exc).__name__ + ': event validation/publication failed\n')


if __name__ == '__main__':
    main()
