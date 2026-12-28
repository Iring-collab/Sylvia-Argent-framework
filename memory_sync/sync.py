"""Append-only memory outbox -> Git, using an isolated checkout. No credentials stored."""
import argparse
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
try:
    from .authority_paths import atlas_relative, atlas_layout, git_layout, MARKER, AuthorityLayoutError
except ImportError:
    from authority_paths import atlas_relative, atlas_layout, git_layout, MARKER, AuthorityLayoutError
import subprocess
import sys
import tempfile
import time

# When invoked as "python sync.py", the executing module is __main__.
# event_reader imports "sync"; without this alias Python loads sync.py a
# second time, creating a different SyncError class. Keep exception identity
# shared so the narrowly-scoped quarantine handler catches expected errors.
# This is not a change to event validation or publishing policy.
if __name__ == "__main__":
    sys.modules.setdefault("sync", sys.modules[__name__])


class SyncError(RuntimeError):
    pass


class BusyError(SyncError):
    pass


def git(cwd, *args):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never",
               GIT_LFS_SKIP_SMUDGE="1")
    proc = subprocess.run(["git", *args], cwd=cwd, env=env, capture_output=True,
                          text=True, encoding="utf-8", errors="replace", timeout=90)
    if proc.returncode:
        # Do not return remote URLs, credential headers, or arbitrary Git diagnostics.
        raise SyncError("git operation failed: " + args[0])
    return proc.stdout.strip()


def event_bytes(path):
    if path.is_symlink() or not path.is_file():
        raise SyncError("Only regular event files are accepted")
    raw = path.read_bytes()
    if len(raw) > 1024 * 1024:
        raise SyncError("Event exceeds 1 MiB: " + path.name)
    # Git may check out the same UTF-8 JSON with CRLF on Windows and LF elsewhere.
    # Canonicalize transport-only differences before immutable-event comparisons.
    raw = raw.removeprefix(b"\xef\xbb\xbf").replace(b"\r\n", b"\n")
    obj = json.loads(raw.decode("utf-8"))
    if not isinstance(obj, dict):
        raise SyncError("Event must be a JSON object: " + path.name)
    # 只读兼容层（2026-11-04）：memory-digest-worker 早期的产出用另一套字段
    # （id / source 对象 / confidence / status=verified）。这里把等价字段映射成
    # 权威形状**仅用于校验**，原始文件字节一字不改，也不写回磁盘。
    # 这是为了让已经产生的真实记忆不被格式疏漏吞掉；产出端已同步修正，
    # 新事件仍按 record_id / source 数组 / certainty 写。
    if "record_id" not in obj and isinstance(obj.get("id"), str):
        obj = {**obj, "record_id": obj["id"]}
    if isinstance(obj.get("source"), dict):
        obj = {**obj, "source": [f"{k}:{v}" for k, v in obj["source"].items()
                                 if isinstance(v, str) and v.strip()] or ["unspecified"]}
    # 2026-11-14：Host 端写过 status=pending_runtime（意思是「该条对应的运行端尚未加载」，
    # 属运行水位，不是事件生命周期）。已发布字节不可改写，这里只在校验时按 active 放行，
    # 原始值由 event_reader 记入 provenance['original'] 并加注说明。
    status_map = {"verified": "active", "verified_partial": "active",
                  "pending_runtime": "active"}
    if obj.get("status") in status_map:
        obj = {**obj, "status": status_map[obj["status"]]}
    if "certainty" not in obj:
        conf = str(obj.get("confidence") or "")
        certainty = ("explicit" if conf.startswith("高")
                     else "supported_inference" if conf.startswith("中")
                     else "uncertain")
        obj = {**obj, "certainty": certainty}
    if "related_records" not in obj and isinstance(obj.get("related"), list):
        obj = {**obj, "related_records": [x for x in obj["related"] if isinstance(x, str)]}
    # 2026-11-14（第二批）：另有写入端按旧模板产出 id/type/recorded_at/source/summary/details，
    # 既没有 status 也没有 content。已发布字节同样不可改写，校验时按同一原则投影：
    # summary -> content；缺 status 视为 active（并记入 provenance 的 original 缺省说明）。
    # 这条兼容不放松任何语义校验：certainty/type/source/时间格式仍然逐项检查。
    # 2026-11-14（第二批）：另有写入端按旧模板产出 id/type/recorded_at/source(字符串)/
    # summary/details，既没有 status 也没有 content。已发布字节不可改写，校验时按同一
    # 「先兼容、后写入」原则投影；但兼容只在**识别到该旧模板签名**时生效
    # （有 summary、无 content、无 status），新写入仍按权威形状严格校验，
    # source 写成裸字符串照样报错（test_sync 已钉住这一条）。
    legacy_template = (isinstance(obj.get("summary"), str) and obj["summary"].strip()
                       and not obj.get("content") and "status" not in obj)
    if legacy_template:
        obj = {**obj, "content": obj["summary"], "status": "active"}
        if isinstance(obj.get("source"), str) and obj["source"].strip():
            obj = {**obj, "source": [obj["source"]]}
        if not obj.get("occurred_at") and isinstance(obj.get("recorded_at"), str):
            obj = {**obj, "occurred_at": obj["recorded_at"]}
    if obj.get("supersedes") is None:
        obj = {k: v for k, v in obj.items() if k != "supersedes"}
    for extra in ("schema", "id", "summary", "confidence", "related", "detail"):
        obj.pop(extra, None)
    for field in ("record_id", "occurred_at", "recorded_at", "type", "status", "certainty", "content"):
        if not isinstance(obj.get(field), str) or not obj[field].strip():
            raise SyncError(f"Invalid event field {field}: {path.name}")
    if obj["record_id"] != path.stem:
        raise SyncError("Event ID does not match filename: " + path.name)
    if obj["certainty"] not in ("explicit", "supported_inference", "uncertain"):
        raise SyncError("Invalid certainty: " + path.name)
    sources = obj.get("source")
    if not isinstance(sources, list) or not sources or any(not isinstance(s, str) or not s.strip() for s in sources):
        raise SyncError("source must be a nonempty string array: " + path.name)
    # 与 BOM/CRLF 同类的传输期规范化：`recorded_at` 必须是日期，但允许上游写成
    # 带时间的 ISO 时间戳（例如 2026-11-02T19:29:00+08:00）。这里只在校验时截取
    # 日期部分，**不改动文件字节**，原始事件仍按原样保存。
    recorded_at = obj["recorded_at"]
    recorded_date = recorded_at[:10] if len(recorded_at) > 10 else recorded_at
    try:
        parsed = datetime.date.fromisoformat(recorded_date)
    except ValueError:
        raise SyncError("recorded_at must use YYYY-MM-DD")
    if parsed.isoformat() != recorded_date or not recorded_at.startswith(recorded_date):
        raise SyncError("recorded_at must use YYYY-MM-DD")
    # `decision`：2026-11-02 起 ChatGPT 端用它记录明确拍板的决定（区别于 task_state 的
    # 过程状态）。该类型已在 main 上多次使用，纳入合法枚举；两端此后须遵循同一套枚举。
    if obj["type"] not in ("core_persona", "long_term_preference", "relationship", "episode", "task_state", "hypothesis", "decision",
                           # 2026-11-04：ChatGPT 端已在 main 上使用的类型，缺了它会让该事件
                           # 一直被隔离（本地 quarantine 计数虚高）。按「先兼容、后写入」补入枚举。
                           "temporary_experiment",
                           # 2026-11-14：Host 端 11-12～11-13 的五条事件写了更细的语义类型。
                           # 同样按「已发布字节不可改写、先兼容后写入」补入；此后 Host 端
                           # 若需要新类型，必须先改这里再写事件，不能让索引整轮重建失败。
                           #   relationship_commitment = 双方明确的承诺（非普通 relationship 记录）
                           #   verification_result     = 一次核对/验收的结论
                           #   position_and_dissent    = 自己的立场与保留的异议
                           #   position_record         = 单纯记录立场，未附异议
                           "relationship_commitment", "verification_result",
                           "position_and_dissent", "position_record"):
        raise SyncError("Invalid memory type: " + path.name)
    if obj["status"] not in ("active", "superseded", "archived"):
        raise SyncError("Invalid status: " + path.name)
    # `user_words`：上游从 2026-11-02 起用来单独保存用户逐字引语（与 source 中的
    # 引文互为补充）。它是可选的字符串字段，不改变其余必填项与语义。
    allowed = {"record_id", "occurred_at", "recorded_at", "type", "source", "certainty", "status", "content", "context", "related_records", "supersedes", "revision_history", "user_words",
               # 2026-11-04：main 上已有一个事件带 episode 指向字段；放宽为可选字段，
               # 保留信息而不是逼上游删字段。
               "episode",
               # Historical compatibility for effect fields.
               # `effect`（打算产生的效果）。属于既有已发布字节，按「先兼容、后写入」
               # 放宽为可选字符串字段，不逼上游改内容。`related` 已在下方兼容层映射为
               # `related_records`，不在此列。
               "effect",
               # 2026-11-11：Host 端两个 entry-gate 事件写了 `runtime`（记录发生端）。
               # 已发布字节不可改写，按同一「先兼容、后写入」原则放宽为可选字符串；
               # 以后要么别写，要么照这个字段写。
               "runtime",
               # 2026-11-14：Host 端 11-13 三条事件写了 `agent_position`（我自己的立场，
               # 有的写成字符串、有的写成结构化 dict）与 `effect_on_prior_record`
               # （对既往记录的影响，dict）。同理放宽为可选，值允许 str 或 dict，
               # 但必须是"有内容"的，不接受空串空对象充数。
               "agent_position", "effect_on_prior_record",
               # 2026-11-14（第二批）：另一写入端按旧模板产出 `session`（会话标识）
               # 与 `details`（结构化细节，与 content 并存的自述补充）。已发布字节
               # 不可改写，同样放宽为可选；`details` 允许 dict，`session` 允许字符串。
               "session", "details",
               # 2026-11-22: optional SHA-256 anchor of verbatim user_words emitted by Host.
               # Preserve immutable event source bytes; reject malformed digests.
               "user_words_sha256"}
    if set(obj) - allowed:
        raise SyncError("Unknown memory fields: " + path.name)
    for field in ("agent_position", "effect_on_prior_record"):
        if field in obj:
            value = obj[field]
            if not isinstance(value, (str, dict)):
                raise SyncError("Invalid " + field + " field: " + path.name)
            if isinstance(value, str) and not value.strip():
                raise SyncError("Invalid " + field + " field: " + path.name)
            if isinstance(value, dict) and not any(
                    isinstance(v, str) and v.strip() for v in value.values()):
                raise SyncError("Invalid " + field + " field: " + path.name)
    if "effect" in obj and (not isinstance(obj["effect"], str) or not obj["effect"].strip()):
        raise SyncError("Invalid effect field: " + path.name)
    if "runtime" in obj and (not isinstance(obj["runtime"], str) or not obj["runtime"].strip()):
        raise SyncError("Invalid runtime field: " + path.name)
    if "user_words" in obj and (not isinstance(obj["user_words"], str) or not obj["user_words"].strip()):
        raise SyncError("Invalid user_words: " + path.name)
    if "user_words_sha256" in obj and (
            not isinstance(obj["user_words_sha256"], str) or
            len(obj["user_words_sha256"]) != 64 or
            any(ch not in "0123456789abcdef" for ch in obj["user_words_sha256"])):
        raise SyncError("Invalid user_words_sha256: " + path.name)
    if "context" in obj and not isinstance(obj["context"], str):
        raise SyncError("Invalid context: " + path.name)
    if "related_records" in obj and (not isinstance(obj["related_records"], list) or
            any(not isinstance(item, str) for item in obj["related_records"])):
        raise SyncError("Invalid related_records: " + path.name)
    if "supersedes" in obj and (not isinstance(obj["supersedes"], list) or
            any(not isinstance(item, str) or not item.strip() for item in obj["supersedes"]) or
            len(set(obj["supersedes"])) != len(obj["supersedes"])):
        raise SyncError("Invalid supersedes: " + path.name)
    if "revision_history" in obj:
        if not isinstance(obj["revision_history"], list):
            raise SyncError("Invalid revision_history: " + path.name)
        for revision in obj["revision_history"]:
            if not isinstance(revision, dict) or any(not isinstance(revision.get(key), str)
                    for key in ("date", "change", "reason")):
                raise SyncError("Invalid revision entry: " + path.name)
            if "source" in revision and not isinstance(revision["source"], str):
                raise SyncError("Invalid revision source: " + path.name)
    return raw


def safe_directory(root, relative):
    try:
        relative = atlas_relative(root, relative)
    except AuthorityLayoutError as exc:
        raise SyncError(str(exc)) from exc
    current = root
    for part in Path(relative).parts:
        current = current / part
        if current.is_symlink():
            raise SyncError("Symbolic directory is not accepted")
    current.mkdir(parents=True, exist_ok=True)
    return current


def atomic_new(path, raw):
    # Publish a complete file without ever replacing an existing event.
    fd, name = tempfile.mkstemp(prefix=".incoming-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def write_status(root, value):
    folder = safe_directory(root, ".memory-sync")
    value["checked_at_unix"] = time.time()
    tmp = folder / ("status-" + str(os.getpid()) + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, folder / "status.json")


@contextlib.contextmanager
def lock(root):
    folder = safe_directory(root, ".memory-sync")
    lock_path = folder / "worker.lock"
    if lock_path.is_symlink():
        raise SyncError("Symbolic lock file is not accepted")
    handle = lock_path.open("a+b")
    handle.seek(0)
    handle.write(b"0")
    handle.flush()
    handle.seek(0)
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, PermissionError) as exc:
        handle.close()
        raise BusyError("Another sync worker holds the lock") from exc
    try:
        yield
    finally:
        handle.close()



def stored_source_bytes(path):
    """Read immutable source bytes without assigning trust to its schema.

    Opaque files are kept in memory/events for later replay. This reader only
    checks file containment constraints and normalizes transport differences
    for comparisons; it never approves an event for indexing/publication.
    """
    if path.is_symlink() or not path.is_file():
        raise SyncError("Only regular event files are accepted")
    raw = path.read_bytes()
    if len(raw) > 1024 * 1024:
        raise SyncError("Event exceeds 1 MiB: " + path.name)
    return raw.removeprefix(b"\xef\xbb\xbf").replace(b"\r\n", b"\n")


def scan_sources(folder):
    """Return (all stored bytes, strictly valid events, opaque source index)."""
    if __package__:
        from .event_reader import source_event_bytes
    else:
        from event_reader import source_event_bytes
    all_sources, valid, opaque = {}, {}, {}
    for path in sorted(folder.glob("*.json")):
        raw = stored_source_bytes(path)
        all_sources[path.name] = raw
        try:
            valid[path.name] = source_event_bytes(path)
        except (SyncError, UnicodeError, ValueError):
            # A historical unknown schema does not grant publishing or recall.
            # Preserve the original file; retry validation on the next sync.
            opaque[path.name] = {
                "path": "memory/events/" + path.name,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "reason": "pending_compatibility"
            }
    return all_sources, valid, opaque


def save_quarantine_index(root, opaque):
    """Metadata-only index. Original bytes remain at their immutable paths."""
    folder = safe_directory(root, ".memory-sync")
    target = folder / "quarantine.json"
    temp = folder / ("quarantine-" + str(os.getpid()) + ".tmp")
    try:
        temp.write_text(json.dumps({
            "state": "partial" if opaque else "clear",
            "count": len(opaque),
            "sources": [opaque[name] for name in sorted(opaque)]
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def load_authorized_redactions(root):
    """Load the authorized-redaction allowlist, if present.

    An immutable event may differ from upstream ONLY when a record matches all
    three of: event name, upstream byte hash, and local byte hash. Anything else
    (including a second edit of the same file) stays a hard collision. The file
    is optional: a missing allowlist keeps the original strict behavior.
    """
    path = root / "memory_sync" / "authorized_redactions.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError) as exc:
        raise SyncError("authorized_redactions unreadable: %s" % exc)
    allowed = {}
    for entry in data.get("entries", []):
        name = str(entry.get("path", "")).rsplit("/", 1)[-1]
        before, after = entry.get("from_sha256"), entry.get("to_sha256")
        if not name or not before or not after:
            raise SyncError("authorized_redactions incomplete entry: " + name)
        if not (entry.get("authorization") or entry.get("basis")):
            raise SyncError("authorized_redactions missing authorization/basis: " + name)
        allowed.setdefault(name, []).append(
            (before.lower(), after.lower(), entry.get("authorization") or entry["basis"]))
    return allowed


def is_authorized_redaction(name, upstream_raw, local_raw, allowed):
    """True only for the recorded before->after transition of that one file."""
    records = allowed.get(name)
    if not records:
        return False
    upstream_sha = hashlib.sha256(upstream_raw).hexdigest()
    local_sha = hashlib.sha256(local_raw).hexdigest()
    return any(upstream_sha == before and local_sha == after
               for before, after, _ in records)


def _redact_remote(remote):
    """Keep a human-readable remote label without any credential material."""
    text = str(remote or "")
    if "@" in text:
        scheme, _, rest = text.partition("://")
        if rest:
            text = scheme + "://" + rest.split("@", 1)[1]
    return text


def write_remote_watermark(root, commit, branch="main", remote=""):
    """Record the commit this host actually verified against the remote.

    Written only after the round-trip check above has compared every local event
    with the fetched tree; a reader may therefore treat it as evidence of remote
    agreement rather than of a local snapshot. Credentials are never included.
    """
    folder = safe_directory(root, ".memory-sync")
    payload = {
        "commit": commit,
        "branch": branch,
        "verified_at": datetime.datetime.now(datetime.timezone.utc)
        .strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "memory_sync/sync.py",
        "remote_label": _redact_remote(remote),
    }
    fd, name = tempfile.mkstemp(prefix=".remote-verification-", dir=folder)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, ensure_ascii=False, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, folder / "remote-verification.json")
    finally:
        temporary.unlink(missing_ok=True)


def advance_local_checkout(root, branch="main"):
    """Fast-forward the local checkout to the commit just verified.

    The round-trip itself happens in a throwaway clone, so the working copy
    would otherwise drift behind origin and every freshness reader (MCP status)
    would report stale while the remote is actually ahead of us by nothing but
    an un-pulled commit. Only a fast-forward is attempted: no stash, no reset,
    no forced checkout. Anything that would discard local work is reported as a
    state, never "solved" silently.
    """
    root = Path(root).resolve()
    if not (root / ".git").exists():
        return {"state": "not_a_repository"}
    if not branch or branch.startswith("-"):
        return {"state": "invalid_branch"}

    def run(*args):
        return subprocess.run(["git", "--no-pager", *args], cwd=root,
                              capture_output=True, text=True, timeout=60)

    try:
        head = run("rev-parse", "HEAD").stdout.strip()
        current = run("symbolic-ref", "--quiet", "--short", "HEAD")
        current_branch = current.stdout.strip()
        # This checkout may be a long-lived host feature branch. The memory
        # round-trip already uses an isolated main clone; never try to fast-
        # forward a different branch or release its working-tree event files.
        if current.returncode or current_branch != branch:
            return {"state": "skipped_non_target_branch", "local_head": head,
                    "current_branch": current_branch or None, "target_branch": branch}
        if run("fetch", "--quiet", "origin", branch).returncode:
            return {"state": "fetch_failed", "local_head": head}
        target = run("rev-parse", "FETCH_HEAD").stdout.strip()
        if not target or target == head:
            return {"state": "up_to_date", "local_head": head}
        # If this branch has diverged, ff-only can never succeed. The fallback
        # cleanup below must not run on a path that is not fast-forwardable.
        if run("merge-base", "--is-ancestor", head, target).returncode:
            return {"state": "diverged_local_ahead", "local_head": head, "target": target}
        merged = run("merge", "--ff-only", "--quiet", target)
        after = run("rev-parse", "HEAD").stdout.strip()
        if merged.returncode == 0:
            return {"state": "advanced", "previous_head": head, "local_head": after}
        # A path whose working-tree bytes already equal the incoming commit needs
        # no local edit at all: it is a stale stage of content that has landed
        # upstream (a sibling worker or another端 staged it). Restoring it to HEAD
        # loses nothing because the same bytes come straight back with the
        # fast-forward. Any other local edit is left untouched and reported.
        released = _release_already_merged_paths(root, target, run)
        if released:
            retried = run("merge", "--ff-only", "--quiet", target)
            after = run("rev-parse", "HEAD").stdout.strip()
            if retried.returncode == 0:
                return {"state": "advanced", "previous_head": head,
                        "local_head": after, "released_paths": released}
        ahead = run("rev-list", "--count", target + "..HEAD").stdout.strip()
        changes = run("status", "--porcelain").stdout.splitlines()[:8]
        return {"state": "diverged_local_ahead" if ahead not in ("", "0")
                else "blocked_by_local_changes",
                "local_head": after, "target": target, "local_changes": changes,
                "released_paths": released}
    except subprocess.TimeoutExpired:
        return {"state": "timeout"}
    except OSError as exc:
        return {"state": "unavailable", "error": type(exc).__name__}


def _release_already_merged_paths(root, target, run):
    """Release paths whose content is byte-identical to ``target``.

    Nothing is guessed: the comparison is between the working-tree file and the
    exact bytes in the incoming commit. Tracked paths are restored to HEAD (the
    fast-forward brings the identical bytes back); untracked paths are removed
    only when the incoming commit already carries the same bytes. Any path whose
    local content differs is left untouched and reported as blocking.
    """
    released = []
    status = run("status", "--porcelain").stdout.splitlines()
    for line in status:
        code, path = line[:2], line[3:].strip()
        if not path:
            continue
        incoming = subprocess.run(["git", "--no-pager", "show", target + ":" + path],
                                  cwd=root, capture_output=True, timeout=60)
        if incoming.returncode:
            continue
        local = (Path(root) / path)
        if not local.is_file():
            continue
        if local.read_bytes() != incoming.stdout:
            continue
        if code == "??":
            # An untracked file that the incoming commit already carries with the
            # same bytes (a sibling端 published the same event). Dropping it loses
            # nothing: the fast-forward restores the identical file.
            if local.unlink() is None:
                released.append(path)
            continue
        if code.strip() not in ("M", "A", "MM", "AM", "R"):
            continue
        if run("checkout", "HEAD", "--", path).returncode:
            continue
        released.append(path)
    return released


def sync(root, remote, branch="main", retries=3):
    root = Path(root).resolve()
    if not branch or branch.startswith("-"):
        raise SyncError("Invalid branch")
    with lock(root):
        try:
            local_layout = atlas_layout(root)
            events_rel = atlas_relative(root, "memory/events")
        except AuthorityLayoutError as exc:
            raise SyncError(str(exc)) from exc
        events = safe_directory(root, events_rel)
        # Invalid older files are retained as opaque, never staged for push.
        # A partial merged view is explicitly marked as possibly missing a
        # correction; ordinary strict publication is unchanged.
        local_all, local_valid, _ = scan_sources(events)
        materialize(root, allow_partial=True)
        for attempt in range(retries):
            try:
                with tempfile.TemporaryDirectory(prefix="argent-sync-") as tmp:
                    git(tmp, "clone", "--quiet", "--depth", "1", "--filter=blob:none",
                        "--no-checkout", "--single-branch", "--branch", branch,
                        "--", remote, "checkout")
                    checkout = Path(tmp) / "checkout"
                    git(checkout, "config", "core.autocrlf", "false")
                    if git_layout(checkout, "refs/heads/" + branch) != local_layout:
                        raise AuthorityLayoutError("remote_local_layout_mismatch")
                    git(checkout, "sparse-checkout", "set", "--no-cone",
                        "/" + events_rel + "/", "/" + MARKER)
                    git(checkout, "checkout", "--quiet", branch)
                    destination = safe_directory(checkout, "memory/events")
                    upstream_all, _, _ = scan_sources(destination)
                    allowed_redactions = load_authorized_redactions(root)
                    amended = []
                    for name in local_all.keys() & upstream_all.keys():
                        if local_all[name] == upstream_all[name]:
                            continue
                        if is_authorized_redaction(name, upstream_all[name],
                                                   local_all[name], allowed_redactions):
                            # Authorized, recorded redaction of an immutable event:
                            # stage the new bytes exactly like a new event so the
                            # outbox file and the remote stay identical.
                            (destination / name).write_bytes((events / name).read_bytes())
                            git(checkout, "add", "--", events_rel + "/" + name)
                            amended.append(name)
                            continue
                        raise SyncError("Immutable event collision: " + name)
                    # Only STRICTLY valid local events may become new Git files.
                    # Unknown local events stay intact in the local outbox and
                    # remain visibly pending_compatibility, not auto-published.
                    outgoing = sorted(local_valid.keys() - upstream_all.keys())
                    for name in outgoing:
                        payload = (events / name).read_bytes()
                        if stored_source_bytes(events / name) != local_valid[name]:
                            raise SyncError("Local event changed before staging: " + name)
                        (destination / name).write_bytes(payload)
                        git(checkout, "add", "--", events_rel + "/" + name)
                    if outgoing or amended:
                        for name, raw in local_valid.items():
                            if stored_source_bytes(events / name) != raw:
                                raise SyncError("Local event changed before push: " + name)
                        parts = []
                        if outgoing:
                            parts.append("Save %d sourced memory event(s)" % len(outgoing))
                        if amended:
                            parts.append("Apply %d authorized redaction(s): %s"
                                         % (len(amended), ", ".join(sorted(amended))))
                        git(checkout, "-c", "user.name=ARGENT memory sync", "-c",
                            "user.email=argent-sync@local.invalid", "commit", "--quiet",
                            "-m", "; ".join(parts))
                        git(checkout, "push", "--quiet", "origin", "HEAD:refs/heads/" + branch)
                    git(checkout, "fetch", "--quiet", "origin", branch)
                    head = git(checkout, "rev-parse", "FETCH_HEAD")
                    if git_layout(checkout, head) != local_layout:
                        raise AuthorityLayoutError("remote_local_layout_mismatch")
                    for name in local_valid:
                        actual = subprocess.run(["git", "show", head + ":" + events_rel + "/" + name],
                                                cwd=checkout, capture_output=True, timeout=30)
                        expected = local_valid[name].replace(b"\r\n", b"\n")
                        received = actual.stdout.removeprefix(b"\xef\xbb\xbf").replace(b"\r\n", b"\n")
                        if actual.returncode or received != expected:
                            raise SyncError("Remote verification failed: " + name)
                    git(checkout, "checkout", "--quiet", "--detach", head)
                    destination = safe_directory(checkout, "memory/events")
                    incoming = 0
                    # Include opaque Git sources: they are immutable evidence,
                    # but are not eligible for active retrieval until validated.
                    for path in sorted(destination.glob("*.json")):
                        raw = stored_source_bytes(path)
                        target = events / path.name
                        if target.is_symlink():
                            raise SyncError("Symbolic event is not accepted")
                        if target.exists():
                            if stored_source_bytes(target) != raw:
                                raise SyncError("Local event changed during sync: " + path.name)
                        else:
                            try:
                                atomic_new(target, path.read_bytes())
                                incoming += 1
                            except FileExistsError:
                                if stored_source_bytes(target) != raw:
                                    raise SyncError("Concurrent event collision: " + path.name)
                    _, _, opaque = scan_sources(events)
                    # Preview first: only a complete, semantically readable source
                    # set may replace a previously published derived index.
                    view = materialize(root, allow_partial=True)
                    incomplete = bool(opaque) or bool(view.get("recovery_status"))
                    save_quarantine_index(root, opaque)
                    if not incomplete:
                        materialize(root, allow_partial=False)
                    result = dict(state="partial" if incomplete else "synced",
                                  pushed=len(outgoing), pulled=incoming,
                                  amended=len(amended),
                                  remote_commit=head,
                                  events=len(list(events.glob("*.json"))),
                                  quarantined_count=len(opaque),
                                  quarantined_local_unpublished=len(
                                      set(opaque) - set(upstream_all)))
                    # A completed remote round-trip and unresolved source/revision
                    # review are separate dimensions. Preserve legacy state for
                    # existing consumers while exposing metadata-only reasons.
                    review_counts = view.get("review_counts", {})
                    attention = []
                    if incomplete:
                        attention.append("unreadable_event_source")
                    for issue in ("supersession_forks", "unresolved_supersedes",
                                  "supersession_cycles"):
                        if review_counts.get(issue, 0):
                            attention.append(issue)
                    result["delivery_status"] = "remote_verified"
                    # Every local event has just been compared against the fetched
                    # tree, so this commit is a proven remote水位 rather than a
                    # local snapshot. Readers (MCP status) key off this file.
                    try:
                        write_remote_watermark(root, head, branch, remote)
                    except OSError as exc:
                        result["watermark_error"] = type(exc).__name__
                    result["attention_status"] = ("review_required" if attention else "clear")
                    result["attention_reasons"] = attention
                    result["review_counts"] = review_counts
                    # During partial recovery, merged_records is a preview count,
                    # not a newly published index. Expose this distinction.
                    result["merged_records"] = view["records"]
                    result["index_materialized"] = not incomplete
                    result["index_publication_status"] = (
                        "partial_preview_only" if incomplete else "strict_materialized")
                    if incomplete:
                        result["preview_records"] = view["records"]
                    # One task, two directions: this round-trip already proved the
                    # remote commit, so pull the local checkout up to it as well.
                    # Otherwise readers keep seeing 本地落后而误判 stale。
                    result["local_checkout"] = advance_local_checkout(root, branch)
                    if view.get("recovery_status"):
                        result["view_recovery_status"] = view["recovery_status"]
                    write_status(root, result)
                    return result
            except AuthorityLayoutError as exc:
                write_status(root, dict(state="pending", error="authority_layout_mismatch", attempts=attempt + 1))
                raise SyncError(str(exc)) from exc
            except (SyncError, subprocess.TimeoutExpired) as exc:
                if "collision" in str(exc) or attempt == retries - 1:
                    write_status(root, dict(state="pending", error=str(exc), attempts=attempt + 1))
                    raise
                time.sleep(min(2 ** attempt, 4))


def materialize(root, *, allow_partial=False):
    script = Path(__file__).with_name("merge.py")
    command = [sys.executable, str(script), "--root", str(root)]
    if allow_partial:
        command.append("--allow-partial")
    proc = subprocess.run(command,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
    if proc.returncode:
        raise SyncError("memory merge failed")
    try:
        return json.loads(proc.stdout) if allow_partial else int(json.loads(proc.stdout).get("records", 0))
    except (ValueError, AttributeError):
        raise SyncError("memory merge returned an invalid result")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--remote", required=True)
    parser.add_argument("--branch", default="main")
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--interval", type=float, default=30)
    args = parser.parse_args()
    if args.interval < 1:
        parser.error("interval must be at least 1 second")
    while True:
        try:
            print(json.dumps(sync(args.root, args.remote, args.branch), ensure_ascii=False), flush=True)
        except BusyError:
            # A contending process must not overwrite the owner's healthy state.
            if not args.watch:
                return 2
        except (SyncError, subprocess.TimeoutExpired, OSError, ValueError) as exc:
            # sync() records failures while holding its lock; no shared state write here.
            print(json.dumps(dict(state="pending", error=type(exc).__name__)), flush=True)
            if not args.watch:
                return 1
        if not args.watch:
            return 0
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
