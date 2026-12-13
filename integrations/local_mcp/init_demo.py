"""创建完全虚构的本地 MCP 演示目录；不读取任何现有用户资料。"""
import argparse
import json
from pathlib import Path

def init(root):
    root = Path(root).absolute()
    root.mkdir(mode=0o700,parents=False,exist_ok=False)
    (root/".argent-local-authority").write_text("argent-local-v1\n",encoding="utf-8")
    events=root/"argent/atlas/memory/events"
    events.mkdir(parents=True,mode=0o700)
    (events.parent/"episodes").mkdir(mode=0o700)
    marker=root/"argent/atlas/core/authority-layout.json"
    marker.parent.mkdir(parents=True)
    marker.write_text('{"schema_version":1,"layout":"argent"}',encoding="utf-8")
    persona=root/"argent/polaris/assets/persona"
    persona.mkdir(parents=True)
    rules=root/"argent/aegis/rules"
    rules.mkdir(parents=True)
    record = {"record_id":"demo-orchid","occurred_at":"2026-01-01T00:00:00Z","recorded_at":"2026-01-01T00:00:00Z","type":"episode","source":["虚构演示"],"certainty":"explicit","status":"active","content":"虚构温室中有一株兰花。An orchid grows in a fictional greenhouse."}
    (events/"demo-orchid.json").write_text(json.dumps(record,ensure_ascii=False),encoding="utf-8")
    for name,body in {"Persona_v1.0.md":"# 示例助手\n以可核验信息协助用户。","Privacy_Fence.md":"# 示例边界\n本目录仅含虚构资料。","Interim_Directives.md":"# 临时规则\n无。"}.items():
        ((persona if name.startswith("Persona_") else rules)/name).write_text(body+"\n",encoding="utf-8")
    return root

if __name__ == "__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("root",type=Path)
    print(init(p.parse_args().root))
