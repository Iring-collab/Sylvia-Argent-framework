# 源码发行清单 · 0.5.0

本版本提供 ARGENT 银辉框架**全部十个一级子模块**的公开通用核心源码、三套保留 MIT 声明的宿主级主动扩展、离线演练脚本与合成单元测试。本仓库为清洁单根快照，不保留旧过渡草案，不与私有生产库自动同步。

## 十模块交付总表

| 模块 | 0.5.0 公开交付内容 |
|---|---|
| **POLARIS** | 双语言治理路径解析（已移除退役 `Boot_Card`）、资产清单 Schema 与虚构人格示例 |
| **AEGIS** | Python 宿主披露门控核心、Node 多通道受众/场景 fail-closed 隔离策略、双向脱敏与虚构隐私围栏模板 |
| **ATLAS** | 唯一权威路径契约、三原语记忆物理锁（`normative` / `supersede` / `append_only`）、冷帧无损金库（SQLite WAL + gzip）、四支柱常态化治理与长期层保守代谢、公开环境平行分仓与两级一键切口、简洁单文件原始会话写入器 |
| **WEAVE** | 十模块变更范围分类器、不可变事件写入与合并、Git 双向事件同步、不可变字节冲突守卫 |
| **LANTERN** | 768d 自适应软白化中轴、跨源加权 RRF、Z-score + 2-gram OOV 门控、零词表置信崖联想二跳、头尾双段 ONNX 精排客户端、三源引用核验、冷启动核心事实卡、独立 SQLite 召回服务，以及 **DejaVu 3.0**（MIT）与 **ECHO-HMM**（MIT）扩展 |
| **SILVERLINE** | 上下文准入与焦点提取、统一回合预算装配器、保 KV 缓存大工具/思考帧折叠摘要、历史推理链剔除、回合文件锁 |
| **MORPH** | **Affect V4** 五维情绪动力学与 Deadzone L0–L3 行为张力投影、跨端情绪钩子护栏、证据门控长期倾向引擎、45D 基线与底模动态控制包编译器、脱敏校准示例 |
| **PULSE** | 十模块健康探针、SQLite WAL 时序审计库、5 态迟滞信号引擎（含冷启动禁火）、L0 脱敏取证、L1 五动作白名单微修与熔断护栏、ACP 假活巡检器、流式 StallGuard |
| **BEACON** | 投递重放状态分类、有界执行恢复预算、独立本地 Relay + Todo + Handoff 服务与轻量中文管理台、投递去重与三级 ACK 校验 |
| **VOLITION** | 慢循环自主意向内核、工程态半自主 **RSI**（L3 物理红线 + 沙盒五门禁 + 自动回滚）、跨端表达欲阈值门控与「想了想算了」草稿箱、奇思阁（五格非任务灵感账本），以及 **常驻主动意图状态机 HPA v1.2**（MIT，Node 兼容引擎 + 可选 Rust 源码） |

## 明确排除的内容（安全与隐私边界）

- 任何真实个人身份信息、正式私有人格全文、私人对话原文、真实事件/剧集、核心事实卡实例数据、未发草稿箱与奇思阁真实记录。
- 生产服务器路径、域名、OAuth/API 密钥、第三方中转路由配置、私有语音声线样本与云存储加密密钥。
- 私库历史提交链、已废弃的早期多文件并发实验草案（如旧 `b4/`、旧 `recall.py` v1、旧 `Affect V2` 与旧版本增量补丁笔记）。

## 本地实机验证范围

本快照在发布前已通过以下自动化门禁实跑验证：
1. `node tools/check-argent-registry.mjs`：十模块目录、注册表组件路径 100% 双向对齐，零旧版模块数口径残留。
2. 全仓语法静态检查：全部 `.mjs` / `.js` 通过 `node --check`，全部 `.py` 通过 `python3 -m py_compile`。
3. `npm test` 与 `npm run demo`：覆盖十模块、三套扩展及独立回合接缝的 Node 合成单测全绿。
4. `python3 -m unittest`：覆盖 `tests/`、`memory_sync/`、`argent/*/` 与 `integrations/local_mcp/` 的 Python 单测全绿。
5. `bash examples/run-memory-lifecycle.sh` 与 `bash examples/run-two-hosts.sh`：单机更正生命周期与双宿主裸 Git 同步演练实跑通过。
6. 静态隐私与品牌中性化扫描：全仓零私人路径、零个人标识、零凭据泄漏，Markdown 内部相对链接 100% 可达。

自有代码采用 [Apache-2.0](../LICENSE) 许可；所含 MIT 扩展组件详见 [`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)。
