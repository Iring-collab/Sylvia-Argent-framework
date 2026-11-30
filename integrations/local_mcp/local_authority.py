"""本地 MCP 数据访问层：仅使用操作者显式选定的独立目录。"""
from pathlib import Path
import hashlib
import json
import re
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from argent.atlas.core.authority_paths import atlas_layout
from argent.polaris.core.governance_paths import governance_path

ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,179}\Z")
MAX_FILE = 1024 * 1024
DOCS = {
    "persona": "argent/polaris/assets/persona/Persona_v1.0.md",
    "privacy_fence": "argent/aegis/rules/Privacy_Fence.md",
    "interim_directives": "argent/aegis/rules/Interim_Directives.md",
}

class LocalAuthority:
    def __init__(self, root, *, allow_content=False):
        root = Path(root)
        if not root.is_absolute() or root.is_symlink() or root.resolve() != root:
            raise ValueError("必须指定绝对、非符号链接的数据目录")
        if not root.is_dir() or root.stat().st_mode & 0o077:
            raise ValueError("数据目录必须为操作者独占（0700）")
        self.root = root
        self.layout = atlas_layout(root)
        self.allow_content = allow_content
        if self.read(".argent-local-authority").strip() != b"argent-local-v1":
            raise ValueError("缺少明确的数据目录标记")

    def read(self, relative):
        target = self.root
        for part in Path(relative).parts:
            if part in ("..", ".", "/") or Path(part).is_absolute():
                raise ValueError("非法来源路径")
            target = target / part
            if target.is_symlink():
                raise ValueError("拒绝符号链接")
        if not target.is_file() or target.stat().st_size > MAX_FILE:
            raise ValueError("来源不存在或超出大小限制")
        return target.read_bytes()

    def event(self, record_id):
        if not isinstance(record_id, str) or not ID.fullmatch(record_id):
            raise ValueError("无效的事件 ID")
        relative = self.layout + "/events/" + record_id + ".json"
        raw = self.read(relative)
        row = json.loads(raw)
        if not isinstance(row, dict) or row.get("record_id") != record_id:
            raise ValueError("事件 ID 不匹配")
        if row.get("status") not in ("active", "archived", "superseded") or not isinstance(row.get("content"), str):
            raise ValueError("无效的事件状态或内容")
        edges = row.get("supersedes", [])
        if not isinstance(edges, list) or not all(isinstance(x,str) for x in edges):
            raise ValueError("无效修订关系")
        return relative, raw, row

    def active_events(self):
        folder = self.root / self.layout / "events"
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError("无效的事件目录")
        rows = []
        paths = sorted(folder.glob("*.json"))
        if len(paths) > 20000:
            raise ValueError("事件过多，请改用 LANTERN 索引服务")
        total_bytes = 0
        for p in paths:
            item = self.event(p.stem)
            total_bytes += len(item[1])
            if total_bytes > 32 * 1024 * 1024:
                raise ValueError("事件语料过大，请使用 LANTERN 索引")
            rows.append(item)
        hidden = {ref for _, _, row in rows
                  for ref in (row.get("supersedes") or [])
                  if isinstance(ref, str)}
        return [item for item in rows if item[2]["record_id"] not in hidden and item[2]["status"] == "active"]

    def search(self, query, limit=8):
        if not self.allow_content:
            raise PermissionError("未授权本地事件访问")
        query = query.strip().casefold()
        if not query or len(query) > 1000:
            raise ValueError("无效查询")
        # 轻量演示：短语精确命中优先，英文单词与中文双字组用于补充。
        def terms(t):
            result = set(re.findall(r"[a-z0-9_]{2,}", t))
            for run in re.findall(r"[\u3400-\u9fff]+", t):
                result.update(run[i:i+2] for i in range(max(1,len(run)-1)))
            return result
        q = terms(query)
        hits = []
        for _, _, row in self.active_events():
            text = row["content"].casefold()
            score = 10 * int(query in text) + len(q & terms(text))
            if score:
                hits.append({"reference": "events:"+row["record_id"], "kind":"event", "score":score})
        hits.sort(key=lambda x:(-x["score"],x["reference"]))
        return {"results":hits[:max(1,min(int(limit),20))], "candidate_only":True}

    def resolve(self, references, max_chars=3500):
        if not self.allow_content:
            raise PermissionError("未授权本地事件读取")
        budget = max(1,min(int(max_chars),12000))
        evidence = []
        active = {r["record_id"]:(p,raw,r) for p,raw,r in self.active_events()}
        for ref in list(dict.fromkeys(references))[:20]:
            if not isinstance(ref,str) or not ref.startswith("events:"):
                continue
            item = active.get(ref[7:])
            if item is None:
                continue
            path,raw,row = item
            content = row["content"]
            if len(content)>budget:
                continue
            budget -= len(content)
            evidence.append({"reference":ref,"record_id":row["record_id"],"kind":"event","source_path":path,"source_sha256":hashlib.sha256(raw).hexdigest(),"source_verified":True,"content":content})
        return {"evidence":evidence,"basis":"local_operator_selected_corpus"}

    def persona(self, document):
        if not self.allow_content:
            raise PermissionError("未授权本地人格读取")
        if document not in DOCS:
            raise ValueError("未知治理文档")
        path = str(governance_path(self.root,DOCS[document]).relative_to(self.root))
        raw = self.read(path)
        return {"document":document,"path":path,"sha256":hashlib.sha256(raw).hexdigest(),"text":raw.decode("utf-8")}
