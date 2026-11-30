#!/usr/bin/env bash
# 仅在临时目录内使用虚构事件；复用现有写入、合并及指针检索实现。
set -euo pipefail
CODE_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PYTHON="${PYTHON:-python3}"
DATA_ROOT="$(mktemp -d)"
trap 'rm -rf -- "$DATA_ROOT"' EXIT
chmod 700 "$DATA_ROOT"
cp -R "$CODE_ROOT/examples/starter/." "$DATA_ROOT/"
FIXTURE="$CODE_ROOT/examples/fixtures/meeting"
mkdir -p "$DATA_ROOT/memory/archive"
cp "$FIXTURE/conversation.md" "$DATA_ROOT/memory/archive/demo-conversation.md"
EVENTS="$DATA_ROOT/argent/atlas/memory/events"
echo "阶段一：首次决定"
"$PYTHON" "$CODE_ROOT/memory_sync/write_event.py" --root "$DATA_ROOT" --candidate "$FIXTURE/demo-meeting-v1.json"
"$PYTHON" "$CODE_ROOT/memory_sync/merge.py" --root "$DATA_ROOT"
ARGENT_TRUSTED_PRIVATE=1 "$PYTHON" "$CODE_ROOT/memory_sync/recall_v2.py" --root "$DATA_ROOT" --build
ARGENT_TRUSTED_PRIVATE=1 "$PYTHON" "$CODE_ROOT/memory_sync/recall_v2.py" --root "$DATA_ROOT" --query "项目演示" > "$DATA_ROOT/query-before.json"
"$PYTHON" - "$DATA_ROOT" <<'PY'
import hashlib,json,sys
from pathlib import Path
root=Path(sys.argv[1])
source=root/"argent/atlas/memory/events/demo-meeting-v1.json"
assert any("demo-meeting-v1" in hit["record_ids"] for hit in json.loads((root/"query-before.json").read_text())["results"])
(root/"old-sha.txt").write_text(hashlib.sha256(source.read_bytes()).hexdigest())
print("首次查询找到旧安排；已保存旧事件哈希。")
PY
echo "阶段二：新房间明确更正"
"$PYTHON" "$CODE_ROOT/memory_sync/write_event.py" --root "$DATA_ROOT" --candidate "$FIXTURE/demo-meeting-v2.json"
"$PYTHON" "$CODE_ROOT/memory_sync/merge.py" --root "$DATA_ROOT"
ARGENT_TRUSTED_PRIVATE=1 "$PYTHON" "$CODE_ROOT/memory_sync/recall_v2.py" --root "$DATA_ROOT" --build
ARGENT_TRUSTED_PRIVATE=1 "$PYTHON" "$CODE_ROOT/memory_sync/recall_v2.py" --root "$DATA_ROOT" --query "项目演示" > "$DATA_ROOT/query-after.json"
"$PYTHON" - "$DATA_ROOT" <<'PY'
import hashlib,json,sys
from pathlib import Path
root=Path(sys.argv[1])
events=root/"argent/atlas/memory/events"
old=events/"demo-meeting-v1.json"
new=events/"demo-meeting-v2.json"
assert hashlib.sha256(old.read_bytes()).hexdigest()==(root/"old-sha.txt").read_text()
index=json.loads((root/"memory/merged/index.json").read_text())
assert index["effective_record_status"]["demo-meeting-v1"]=="superseded"
assert index["effective_record_status"]["demo-meeting-v2"]=="active"
hits=json.loads((root/"query-after.json").read_text())["results"]
ids={rid for hit in hits for rid in hit["record_ids"]}
assert "demo-meeting-v2" in ids and "demo-meeting-v1" not in ids
raw=new.read_bytes()
assert index["source_records"]["demo-meeting-v2"]["sha256"]==hashlib.sha256(raw).hexdigest()
event=json.loads(raw)
assert event["supersedes"]==["demo-meeting-v1"]
archive=root/"memory/archive/demo-conversation.md"
assert "message-002" in archive.read_text(encoding="utf-8")
print("当前有效："+event["content"])
print("旧原件保留，旧 SHA 未变，当前来源 SHA 核验一致。")
print("记忆生命周期演练通过。")
PY
