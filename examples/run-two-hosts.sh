#!/usr/bin/env bash
# 两个临时数据根、一个本地裸 Git 仓库；无网络、无模型调用。
set -euo pipefail
CODE_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PYTHON="${PYTHON:-python3}"
LAB="$(mktemp -d)"
trap 'rm -rf -- "$LAB"' EXIT
chmod 700 "$LAB"
A="$LAB/host-a"
B="$LAB/host-b"
SEED="$LAB/seed"
REMOTE="$LAB/authority.git"
mkdir -m 700 "$A" "$B" "$SEED"
for root in "$A" "$B" "$SEED"; do
  cp -R "$CODE_ROOT/examples/starter/." "$root/"
done
FIXTURE="$CODE_ROOT/examples/fixtures/meeting"
for root in "$A" "$B"; do
  mkdir -p "$root/memory/archive"
  cp "$FIXTURE/conversation.md" "$root/memory/archive/demo-conversation.md"
done
git init --quiet --bare --initial-branch=main "$REMOTE"
git init --quiet --initial-branch=main "$SEED"
# A WSL mount may expose every file as executable. Pin the demo's Git modes
# without changing the source or weakening the authority-layout check.
git -C "$SEED" add --chmod=-x -- argent/atlas/core/authority-layout.json argent/atlas/memory/events/.gitkeep
git -C "$SEED" -c user.name="ARGENT demo" -c user.email="demo@local.invalid" commit -qm "Synthetic authority layout"
git -C "$SEED" push -q "$REMOTE" main
sync_events() {
  "$PYTHON" "$CODE_ROOT/memory_sync/sync.py" --root "$1" --remote "$REMOTE" --branch main
}
query() {
  ARGENT_TRUSTED_PRIVATE=1 "$PYTHON" "$CODE_ROOT/memory_sync/recall_v2.py" --root "$1" --build
  ARGENT_TRUSTED_PRIVATE=1 "$PYTHON" "$CODE_ROOT/memory_sync/recall_v2.py" --root "$1" --query "项目演示" > "$2"
}
echo "A 写入首次决定，B 接收"
"$PYTHON" "$CODE_ROOT/memory_sync/write_event.py" --root "$A" --candidate "$FIXTURE/demo-meeting-v1.json"
sync_events "$A"
sync_events "$B"
cmp "$A/argent/atlas/memory/events/demo-meeting-v1.json" "$B/argent/atlas/memory/events/demo-meeting-v1.json"
query "$B" "$LAB/b-before.json"
echo "B 追加明确更正，A 接收"
"$PYTHON" "$CODE_ROOT/memory_sync/write_event.py" --root "$B" --candidate "$FIXTURE/demo-meeting-v2.json"
sync_events "$B"
sync_events "$A"
query "$A" "$LAB/a-after.json"
query "$B" "$LAB/b-after.json"
"$PYTHON" - "$A" "$B" "$LAB" "$FIXTURE" <<'PY'
import hashlib,json,sys
from pathlib import Path
a,b,lab,fixture=map(Path,sys.argv[1:])
def ids(path):
    return {rid for hit in json.loads(path.read_text())["results"] for rid in hit["record_ids"]}
assert "demo-meeting-v1" in ids(lab/"b-before.json")
for root,query in ((a,"a-after.json"),(b,"b-after.json")):
    events=root/"argent/atlas/memory/events"
    index=json.loads((root/"memory/merged/index.json").read_text())
    for name in ("demo-meeting-v1.json","demo-meeting-v2.json"):
        raw=(events/name).read_bytes()
        expected=(fixture/name).read_bytes()
        assert raw==expected
        assert index["source_records"][Path(name).stem]["sha256"]==hashlib.sha256(raw).hexdigest()
    assert index["effective_record_status"]["demo-meeting-v1"]=="superseded"
    assert index["effective_record_status"]["demo-meeting-v2"]=="active"
    assert "demo-meeting-v2" in ids(lab/query) and "demo-meeting-v1" not in ids(lab/query)
print("双端原件及当前修订一致；两端查询均返回最新安排。")
print("双宿主事件同步演练通过。")
PY
