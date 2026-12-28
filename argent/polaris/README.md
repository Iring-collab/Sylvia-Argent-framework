# POLARIS · 北辰（人格选源）

负责正式人格版本选源、治理文档逻辑路径解析与只读资产清单契约。不负责动态情绪计算（归 `MORPH`）或披露权限裁决（归 `AEGIS`）。

## 目录入口

- `core/governance_paths.py` & `adapters/node-fs/governance-paths.mjs`：解析 `persona/Persona_v<X.Y>.md`、`Privacy_Fence.md`、`Interim_Directives.md` 的模块权威路径（已清退早期退役的 `Boot_Card` 固定入口）。
- `core/asset-manifest.schema.json` & `core/asset-manifest.json`：治理与表达资产的元数据指针清单（显式标注 `source_of_truth`，公开示例一律为 `false`）。
- `assets/persona/Persona.example.md`：虚构示例人格骨架。
- `test/test_asset_manifest.py`：仅通过 Git tree 元数据校验清单完整性的只读测试。

[Node 适配器](adapters/node-fs/governance-paths.mjs) 的 `declaredPersona(root)` 读取[实例入口示例](../../examples/starter/AGENTS.md)所示的版本声明。缺失、格式错误或出现多个不同的声明时返回 `null`。宿主还需复核文件内容和当前版本。
