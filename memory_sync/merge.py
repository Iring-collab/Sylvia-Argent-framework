"""Build a deterministic, provenance-preserving view from immutable memory events."""
import argparse
import hashlib
import json
import os
from pathlib import Path
try:
    from .authority_paths import atlas_path, atlas_relative
except ImportError:
    from authority_paths import atlas_path, atlas_relative
import re
import tempfile

from sync import safe_directory, SyncError
from event_reader import read_event


def _normalized_content(value):
    return re.sub(r"\s+", " ", value).strip()


def _atomic_write(path, content):
    fd, name = tempfile.mkstemp(prefix=".merge-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _cycles(edges):
    """Detect directed supersession cycles without Python recursion limits."""
    found = set()
    state = {}
    for start in sorted(edges):
        if state.get(start, 0):
            continue
        state[start] = 1
        path = [start]
        positions = {start: 0}
        frames = [(start, iter(sorted(edges.get(start, ()))))]
        while frames:
            node, neighbors = frames[-1]
            try:
                target = next(neighbors)
            except StopIteration:
                frames.pop()
                positions.pop(node)
                path.pop()
                state[node] = 2
                continue
            if target not in edges:
                continue
            mark = state.get(target, 0)
            if mark == 0:
                state[target] = 1
                positions[target] = len(path)
                path.append(target)
                frames.append((target, iter(sorted(edges.get(target, ())))))
            elif mark == 1:
                cycle = tuple(path[positions[target]:])
                rotations = [cycle[i:] + cycle[:i]
                             for i in range(len(cycle))]
                found.add(min(rotations))
    return [list(cycle) + [cycle[0]] for cycle in sorted(found)]


def _record_groups(records, effective_status):
    groups = {}
    for record_id, record in records.items():
        key = (record["type"], record["certainty"], effective_status[record_id],
               _normalized_content(record["content"]))
        groups.setdefault(key, []).append(record_id)

    result = []
    for key, record_ids in sorted(groups.items(), key=lambda item: item[0]):
        record_ids.sort()
        exemplar = records[record_ids[0]]
        sources = sorted({source for record_id in record_ids for source in records[record_id]["source"]})
        contexts = sorted({records[record_id]["context"] for record_id in record_ids
                           if records[record_id].get("context", "").strip()})
        entry = {
            "type": key[0],
            "certainty": key[1],
            "status": key[2],
            "content": exemplar["content"].strip(),
            "record_ids": record_ids,
            "sources": sources,
            "last_recorded_at": max(records[record_id]["recorded_at"] for record_id in record_ids),
        }
        # 2026-11-25：user_words 此前完全不进索引，检索词全落在原话上时召不回那条
        # 记录。分组键仍只用 content（同一事实不因原话不同拆成多条），原话只作为
        # 可检索字段随条目带出。
        words = sorted({records[record_id]["user_words"].strip()
                        for record_id in record_ids
                        if isinstance(records[record_id].get("user_words"), str)
                        and records[record_id]["user_words"].strip()})
        if words:
            entry["user_words"] = words
        if contexts:
            entry["contexts"] = contexts
        if len(record_ids) > 1:
            fingerprint = "\0".join((key[0], key[1], key[2], key[3])).encode("utf-8")
            entry["duplicate_group"] = hashlib.sha256(fingerprint).hexdigest()[:16]
        result.append(entry)
    return result


def load_adjudications(root):
    """Curated resolutions of competing supersession branches.

    Events are immutable, so a fork cannot be edited away. This versioned file
    records which successor governs and why; it is reviewable data, not a silent
    override. Unknown, partial or stale entries are ignored, which keeps the
    fork visible in the review list instead of hiding it.
    """
    path = atlas_path(root, "memory/supersession_adjudications.json")
    if not path.is_file() or path.is_symlink():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        return {}
    decisions = {}
    for entry in raw.get("adjudications", []):
        if not isinstance(entry, dict):
            continue
        record_id = entry.get("record_id")
        successor = entry.get("canonical_successor")
        if isinstance(record_id, str) and isinstance(successor, str):
            decisions[record_id] = entry
    return decisions


def load_void_supersessions(root):
    """取代边被裁决作废：(from, to) 对，`from` 不再压掉 `to`。

    事件不可变，自动抽取器误挂的 supersedes 改不动事件本身（2026-11-11：
    自动件把「推广 operator」误挂成对权威原件的取代，且正文把方向写反）。
    裁决与 forks 裁决同放一个文件，本合并器与宿主词法召回共读。
    """
    path = atlas_path(root, "memory/supersession_adjudications.json")
    if not path.is_file() or path.is_symlink():
        return set()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        return set()
    voids = set()
    for entry in raw.get("void_supersessions", []):
        if not isinstance(entry, dict):
            continue
        source, target = entry.get("from"), entry.get("to")
        if isinstance(source, str) and isinstance(target, str):
            voids.add((source, target))
    return voids


def build_index(root, *, allow_partial=False):
    """Strict by default. Partial mode is read-only, never materialized."""
    root = Path(root).resolve()
    events_dir = safe_directory(root, "memory/events")
    records = {}
    provenance = {}
    unreadable = []
    for path in sorted(events_dir.glob("*.json")):
        try:
            _, record, source = read_event(path)
        except (SyncError, UnicodeError):
            if not allow_partial:
                raise
            unreadable.append(path.stem)
            continue
        if record["record_id"] in records:
            raise ValueError("Duplicate record_id across event files: " + record["record_id"])
        records[record["record_id"]] = record
        provenance[record["record_id"]] = source

    superseders = {}
    edges = {}
    unresolved, voided = [], []
    voids = load_void_supersessions(root)
    for record_id, record in sorted(records.items()):
        targets = record.get("supersedes", []) if record["status"] == "active" else []
        edges[record_id] = set()
        for target in targets:
            if target == record_id:
                unresolved.append({"record_id": record_id, "target": target, "reason": "self_reference"})
            elif target not in records:
                unresolved.append({"record_id": record_id, "target": target, "reason": "missing_record"})
            elif (record_id, target) in voids:
                # Keep adjudicated edges in the audit view, not the effective graph.
                voided.append({"record_id": record_id, "target": target,
                               "reason": "supersession_voided"})
            else:
                edges[record_id].add(target)
                superseders.setdefault(target, []).append(record_id)

    effective_status = {}
    for record_id, record in records.items():
        status = record["status"]
        if status == "active" and superseders.get(record_id):
            status = "superseded"
        effective_status[record_id] = status

    grouped = _record_groups(records, effective_status)
    active = [entry for entry in grouped if entry["status"] == "active"]
    history = [entry for entry in grouped if entry["status"] != "active"]
    forks = [{"record_id": old_id, "superseded_by": sorted(new_ids)}
             for old_id, new_ids in sorted(superseders.items()) if len(set(new_ids)) > 1]
    cycle_list = _cycles(edges)
    # Per-source, derived revision projection for host indexes. Raw event status
    # remains immutable: a valid later supersedes edge may make it ineffective.
    # Conflicts are flagged rather than selecting a winning correction.
    revision_flags = {record_id: set() for record_id in records}
    for fork in forks:
        revision_flags[fork["record_id"]].add("competing_successors")
        for successor in fork["superseded_by"]:
            revision_flags[successor].add("competing_correction")
    for issue in unresolved + voided:
        revision_flags[issue["record_id"]].add(issue["reason"])
    for cycle in cycle_list:
        for record_id in cycle[:-1]:
            revision_flags[record_id].add("revision_cycle")

    # Adjudicated forks stay flagged as a structural fact but leave the
    # outstanding-review list, so "review_required" keeps meaning "someone still
    # has to decide something".
    adjudications = load_adjudications(root)
    adjudicated, outstanding = [], []
    for fork in forks:
        decision = adjudications.get(fork["record_id"])
        if decision and decision["canonical_successor"] in fork["superseded_by"]:
            adjudicated.append(dict(fork,
                                    canonical_successor=decision["canonical_successor"],
                                    reason=decision.get("reason"),
                                    decided_at=decision.get("decided_at"),
                                    ruled_by=decision.get("ruled_by")))
            revision_flags[fork["record_id"]].add("adjudicated_supersession")
        else:
            outstanding.append(fork)
    forks = outstanding

    index = {
        "schema_version": 1,
        "effective_record_status": {rid: effective_status[rid] for rid in sorted(records)},
        "revision_flags_by_id": {rid: sorted(flags) for rid, flags in sorted(revision_flags.items()) if flags},
        "source_directory": atlas_relative(root, "memory/events"),
        "input_count": len(records),
        "source_records": provenance,
        "active": active,
        "history": history,
        "review": {
            "unresolved_supersedes": sorted(unresolved, key=lambda item: (item["record_id"], item["target"])),
            "supersession_forks": forks,
            "adjudicated_supersession_forks": adjudicated,
            "adjudicated_void_supersessions": sorted(voided, key=lambda item: (item["record_id"], item["target"])),
            "supersession_cycles": cycle_list,
        },
    }
    if unreadable:
        # A corrupt correction might supersede a healthy older event.
        # Keep intact memories retrievable but expose the uncertainty:
        # partial results are not proof that surviving versions are current.
        index["recovery_status"] = "partial_unverified_supersession"
        index["review"]["unreadable_sources"] = sorted(unreadable)
        index["source_files_seen"] = len(records) + len(unreadable)
    return index


def render_markdown(index):
    lines = [
        "# 合并后的记忆索引",
        "",
        "> 自动生成于 `memory/events/`。不要手工编辑；事件文件才是来源。",
        "> 相同内容只合并展示来源；矛盾内容并列保留；修订关系由 `supersedes` 明确标记。",
        "",
        f"共读取 {index['input_count']} 条事件；当前有效 {len(index['active'])} 组，历史 {len(index['history'])} 组。",
        "",
        "## 当前有效",
        "",
    ]
    for entry in index["active"]:
        ids = "、".join(entry["record_ids"])
        lines.extend([f"- **{entry['type']}**（{entry['certainty']}；{ids}）：{entry['content']}",
                      f"  - 来源：{'；'.join(entry['sources'])}"])
        if entry.get("contexts"):
            lines.append(f"  - 上下文：{'；'.join(entry['contexts'])}")
    if not index["active"]:
        lines.append("- （暂无）")

    lines.extend(["", "## 历史与归档", ""])
    for entry in index["history"]:
        ids = "、".join(entry["record_ids"])
        lines.extend([f"- **{entry['status']} / {entry['type']}**（{ids}）：{entry['content']}",
                      f"  - 来源：{'；'.join(entry['sources'])}"])
    if not index["history"]:
        lines.append("- （暂无）")

    review = index["review"]
    lines.extend(["", "## 待核对的关系", ""])
    if not (review["unresolved_supersedes"] or review["supersession_forks"] or review["supersession_cycles"]):
        lines.append("- （暂无）")
    for item in review["unresolved_supersedes"]:
        lines.append(f"- `{item['record_id']}` 引用 `{item['target']}`：{item['reason']}")
    for item in review["supersession_forks"]:
        lines.append(f"- `{item['record_id']}` 有多个修订分支：{'、'.join(item['superseded_by'])}")
    for cycle in review["supersession_cycles"]:
        lines.append(f"- 修订关系成环：{' → '.join(cycle)}")
    adjudicated = review.get("adjudicated_supersession_forks") or []
    if adjudicated:
        lines.extend(["", "## 已裁决的修订分支", ""])
        for item in adjudicated:
            lines.append(f"- `{item['record_id']}` 的两个接替者中，以 `{item['canonical_successor']}` 为准"
                         f"（{item.get('decided_at') or '未记时间'}；{item.get('reason') or '未记理由'}）")
    voided = review.get("adjudicated_void_supersessions", [])
    if voided:
        lines.extend(["", "## 已裁决作废的取代关系", ""])
        for item in voided:
            lines.append(f"- `{item['record_id']}` 不取代 `{item['target']}`（详见裁决表）")
    lines.extend(['', '## 历史格式兼容提示', ''])
    for record_id, source in sorted(index.get('source_records', {}).items()):
        if source['compatibility_notes']:
            lines.append(f"- `{record_id}`：{'；'.join(source['compatibility_notes'])}")
    return "\n".join(lines) + "\n"



def render_bootstrap(index, max_chars=2400, max_records=8):
    """Secret-free startup hint. Full records remain in the internal index."""
    return ("# 事件索引提示（自动生成；不含记忆正文）\n\n"
            "内部记忆可在可信私有运行环境中按需检索；启动提示不展示事件内容、名称或来源。\n"
            "索引不是完整聊天历史，不能据此声称已恢复全部经历。\n")[:max_chars]


def render_shadow(index, index_text):
    """Serialise the derived V2 shadow for an index, or None if it cannot be built.

    Kept separate from writing so the two publication paths -- merge.materialize
    and index_trigger._stage -- share one implementation instead of each growing
    its own. Never raises: a derived cache must not be able to fail a rebuild.
    """
    try:
        from recall_v2 import build_shadow
    except ImportError:  # package import path
        try:
            from .recall_v2 import build_shadow
        except ImportError:
            return None
    try:
        shadow = build_shadow(index, index_text.encode("utf-8"))
        return json.dumps(shadow, ensure_ascii=False, sort_keys=True) + "\n"
    except (TypeError, ValueError):
        return None


def _materialize_shadow(output_dir, index, index_json):
    """Write the derived V2 shadow beside the index it was built from.

    hybrid_recall looks for memory/merged/recall_v2.json and rebuilds this exact
    shadow in memory whenever the file is missing, stale or invalid -- it
    records that fallback as lexical_v2_state=rebuilt_in_memory. Nothing used to
    write the file, so every memory_search paid the rebuild. Producing it here
    costs one build per merge instead, and search reads a validated cache.

    The shadow is derived, never authoritative: it stores no event body and no
    source_records, and search_refs() re-checks source_index_sha256 and
    document_count before trusting it. Any failure here therefore costs speed
    only, which is why it is reported rather than raised -- a merge must not
    fail because a cache could not be written.
    """
    text = render_shadow(index, index_json)
    if text is None:
        return "unavailable"
    try:
        _atomic_write(output_dir / "recall_v2.json", text)
    except OSError:
        return "failed"
    return "written"


def materialize(root, *, allow_partial=False):
    root = Path(root).resolve()
    index = build_index(root, allow_partial=allow_partial)
    # Partial source recovery is a preview, never the published index.
    # A missing correction may change the effective status of a healthy event.
    shadow_state = "skipped_partial"
    if not allow_partial:
        output_dir = safe_directory(root, "memory/merged")
        index_json = json.dumps(index, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        _atomic_write(output_dir / "index.json", index_json)
        _atomic_write(output_dir / "index.md", render_markdown(index))
        _atomic_write(output_dir / "bootstrap.md", render_bootstrap(index))
        shadow_state = _materialize_shadow(output_dir, index, index_json)
    result = {"records": index["input_count"], "active_groups": len(index["active"]),
              "history_groups": len(index["history"]), "review_items": sum(len(items) for items in index["review"].values()),
              "review_counts": {kind: len(items) for kind, items in sorted(index["review"].items())},
              "derived_shadow": shadow_state}
    if allow_partial:
        result["materialized"] = False
        result["preview_only"] = True
    if index.get("recovery_status"):
        result["recovery_status"] = index["recovery_status"]
        result["unreadable_sources"] = index["review"].get("unreadable_sources", [])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--allow-partial", action="store_true", help="Read-only recovery preview; never replace existing merged indexes")
    args = parser.parse_args()
    print(json.dumps(materialize(args.root, allow_partial=args.allow_partial), ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
