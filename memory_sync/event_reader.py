"""Lossless reads of pinned historical formats; new publication stays strict.

Pins identify existing source bytes, not privacy classes or memory permissions.
Only explicitly hash-pinned historical blobs receive compatibility projections.
"""
import hashlib
import json
from pathlib import Path
try:
    from .authority_paths import atlas_path
except ImportError:
    from authority_paths import atlas_path

if __package__:
    from .sync import event_bytes, SyncError
else:
    from sync import event_bytes, SyncError

LEGACY_HASHES = json.loads(Path(__file__).with_name('legacy_event_hashes.json').read_text())

def read_event(path):
    path = Path(path)
    notes = []
    try:
        transport = event_bytes(path)
    except (SyncError, ValueError):
        if path.is_symlink() or not path.is_file():
            raise SyncError('Only regular event files are accepted')
        raw = path.read_bytes()
        if len(raw) > 1024 * 1024:
            raise SyncError('Event exceeds 1 MiB: ' + path.name)
        transport = raw.removeprefix(b'\xef\xbb\xbf').replace(b'\r\n', b'\n')
        if LEGACY_HASHES.get(path.name) != hashlib.sha256(transport).hexdigest():
            raise SyncError('Unrecognized historical event: ' + path.name)
        notes.append('pinned_legacy_format')
        notes.append('original fields retained without semantic recategorization')
    original = json.loads(transport)
    record = dict(original)
    record_id = record.get('record_id') or record.get('id') or record.get('event_id')
    if record_id != path.stem:
        raise SyncError('Event ID does not match filename: ' + path.name)
    record['record_id'] = record_id
    # Preserve original bytes/fields; project known historical aliases only
    # after an exact source hash confirms this is an existing legacy record.
    # 2026-11-14（第二批）：有写入端只写 recorded_at，未写 occurred_at。发生时间
    # 因此未知，只能按记录时间排序，并显式标注 occurrence_date_unknown。
    aliases = {'occurred_at': ('date', 'recorded_at'),
               'recorded_at': ('date', 'occurred_at'),
               'content': ('summary', 'record', 'hypothesis')}
    for field, choices in aliases.items():
        if field not in record:
            found = next(((name, record[name]) for name in choices
                          if isinstance(record.get(name), str) and record[name].strip()),
                         None)
            if found is None:
                raise SyncError('Missing historical field: ' + field)
            alias, value = found
            record[field] = value
            notes.append('field_alias:' + field)
            if field == 'occurred_at' and alias == 'recorded_at':
                notes.append('occurrence_date_unknown; using recording date for ordering')
            if field == 'recorded_at' and alias == 'occurred_at':
                notes.append('recording_date_unknown; using occurrence date for ordering')
            if field == 'content' and alias == 'hypothesis':
                notes.append('hypothesis_projection; not an approved task')
    # 2026-11-14（第二批）：旧模板把 supersedes 写成 null。保留 null 会让下游把
    # 「没有取代任何记录」误当成一个空集合去迭代（merge.build_index 会崩）。
    # 这里只把 null 视作「未声明」，原始值仍在 provenance['original'] 里。
    if record.get('supersedes') is None:
        record.pop('supersedes', None)
        notes.append('supersedes_null_dropped')
    if 'effect' in record:
        effect = record['effect']
        if not isinstance(effect, str) or not effect.strip() or 'context' in record:
            raise SyncError('Ambiguous historical effect field: ' + path.name)
        record['context'] = effect
        notes.append('field_alias:effect->context')
    for field, default in [('type', 'legacy_untyped'), ('certainty', 'uncertain'),
                           ('status', 'active')]:
        if field not in record:
            record[field] = default
            notes.append('projection_default:' + field + '=' + default)
    # Nonstandard legacy status labels are provenance, not deletion states.
    # Keep their exact value in provenance['original']; the searchable view is
    # active while its task/idea semantics remain in the original record.
    original_status = record['status']
    if original_status in ('pending_migration', 'event', 'idea_only_not_scheduled',
                           # 2026-11-14：Host 端把「该条对应的运行端尚未加载」写进了 status。
                           # 那是运行水位，不是事件生命周期；可检索视图按 active，
                           # 真实水位保留在 provenance['original'] 里，不假装已经生效。
                           'pending_runtime'):
        record['status'] = 'active'
        notes.append('historical_status_projection:' + original_status + '=active')
        if original_status == 'pending_runtime':
            notes.append('runtime load state recorded as status; not an event lifecycle state')
        if original_status == 'idea_only_not_scheduled':
            notes.append('hypothesis only; not a scheduled or approved task')
    if isinstance(record.get('source'), str):
        record['source'] = [record['source']]
        notes.append('source_string_to_list')
    elif isinstance(record.get('source'), dict):
        # 2026-11-04：digest worker 早期把 source 写成 {end,host,session} 对象。
        # 等价投影成字符串数组，原文与字段都不改，只在这里补齐可读形状。
        record['source'] = [f'{k}:{v}' for k, v in record['source'].items()
                            if isinstance(v, str) and v.strip()] or ['unspecified']
        notes.append('source_object_to_list')
    if 'related_records' not in record and isinstance(record.get('related'), list):
        record['related_records'] = [item for item in record['related']
                                     if isinstance(item, str)]
        notes.append('field_alias:related->related_records')
    if isinstance(record.get('supersedes'), str):
        record['supersedes'] = [record['supersedes']]
        notes.append('supersedes_string_to_list')
    for field in ('occurred_at', 'recorded_at', 'content', 'type', 'certainty', 'status'):
        if not isinstance(record.get(field), str) or not record[field].strip():
            raise SyncError('Invalid historical field: ' + field)
    if not isinstance(record.get('source'), list) or not record['source']:
        raise SyncError('Missing historical source')
    source_raw = path.read_bytes()
    if source_raw.removeprefix(b'\xef\xbb\xbf').replace(b'\r\n', b'\n') != transport:
        raise SyncError('Event changed during read: ' + path.name)
    provenance = {'path': 'memory/events/' + path.name,
                  'sha256': hashlib.sha256(source_raw).hexdigest(),
                  'transport_sha256': hashlib.sha256(transport).hexdigest(),
                  'compatibility_notes': notes, 'original': original}
    return transport, record, provenance


def source_event_bytes(path):
    """Validate a stored source without converting its original representation."""
    return read_event(path)[0]


def inspect_event_corpus(root):
    """On-demand redacted preflight of the *existing* event reader.

    Counts cannot establish that a separate MCP provider/index is healthy;
    they only distinguish source-reader errors from downstream failures.
    No event text, path, or filename appears in the returned diagnostics.
    """
    folder = atlas_path(Path(root).resolve(), "memory/events")
    if not folder.is_dir():
        return {"state": "missing", "checked": 0, "failed": 0, "error_kinds": {}}
    checked = 0
    errors = {}
    for path in sorted(folder.glob("*.json")):
        checked += 1
        try:
            read_event(path)
        except (SyncError, OSError, ValueError, UnicodeError, TypeError) as exc:
            kind = type(exc).__name__
            errors[kind] = errors.get(kind, 0) + 1
    return {
        "state": "ready" if checked and not errors else
                 "partial" if checked else "missing",
        "checked": checked,
        "failed": sum(errors.values()),
        "error_kinds": errors,
    }
