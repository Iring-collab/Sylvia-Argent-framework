# ARGENT v0.6.0 · 发行范围与迁移

本次公开快照按 2026 年 12 月 28 日的运行架构整理。源码包采用四层十一个模块，包含可独立使用的实现、宿主适配示例和可执行契约。实际运行需要使用者自己的数据、模型、权限和执行环境。

## 从 v0.5 升级

| 改动 | 接入方需要做什么 |
|---|---|
| 新增 [INCARNATION](../argent/incarnation/README.md) | 移除写死的模块数量。需要执行工具时，为每次尝试保留授权、回执、回读和效果依据。只做对话可先不接执行器。 |
| [LANTERN](../argent/lantern/README.md) 增加修订判断、证据投递和二跳排序 | 提供完整相关修订链及已核验的来源。分叉、缺失与环路先处理冲突。可单独采用 JS 和 Python 部分，Rust 构建按需开启。 |
| [SILVERLINE](../argent/silverline/README.md) 的周边感知与背景折叠 | 首步成功送达后再保存对应快照。后续只折叠相同背景，改口、新图和直接召回保留。 |
| [BEACON](../argent/beacon/README.md) 的持续任务与 [VOLITION](../argent/volition/README.md) 的草稿状态 | 读取进度时区分暂停、结束和未取得进展。消费草稿的宿主要识别 `spoken`，避免把已在对话中说过的内容再次主动发出。 |
| [PULSE](../argent/pulse/README.md) 的覆盖报告 | 查看 `probeCoverage`。10 组内置采集定义覆盖部分模块，缺探针时不能据此判断健康。`memory.coverage.events` 仅报告目录 `available` 或 `missing`。 |
| [ATLAS](../argent/atlas/README.md) 的条件规则与来源分类 | 先确认本地词表与保留策略。示例词已改为虚构内容，升级框架时保留自己的策略文件和事件原件。 |
| [WEAVE](../argent/weave/README.md) 的变更范围与本地 MCP 读路径 | 组件清单与具身目录纳入变更分类。模板实例按逻辑资产名解析，不要把实体路径再拼一遍。 |

PULSE 改为读取实例 `AGENTS.md` 的 `Persona` 声明，按 `retiredEndpoints` 配置判断哪些端点退役。仅存在一个同名文件或端点不能确定当前状态。

独立检索适配器的个人资料目录示例统一为 `personal_memories/`，默认关闭检索。旧实例若显式启用该资料源，请在私有配置中保留自己的 `personalCollectionPath`。

无需为本次演练迁移历史事件。升级已有宿主时，先在独立数据副本运行更正、同步和行动示例。生产实例自己的规则、索引路径及模型设置留在原处。

## 目录兼容

`argent/registry.json` 按职责标明主模块与协作模块。旧导入路径继续有效。

| 路径 | 职责归属 |
|---|---|
| [volition/rsi/](../argent/volition/rsi/) | MORPH 负责改进方法，VOLITION 决定目标与停止条件 |
| [pulse/core/stallguard.mjs](../argent/pulse/core/stallguard.mjs) | SILVERLINE 判断回合是否停滞，PULSE 记录观测 |
| [pulse/core/l1-remediator.mjs](../argent/pulse/core/l1-remediator.mjs) | INCARNATION 执行获准的修复，PULSE 提供诊断和后续观测 |

## 交付边界

- [架构表](ARCHITECTURE.md) 列明全部模块。POLARIS 提供人格版本与资产选择，AEGIS 提供策略接口，MORPH 保留通用五维心境与方法评估实现。
- 具身提供两份 JSON Schema、Node 参考实现、判定对照测试和一次本地文件操作。它没有接入真实设备、外部账户或自动恢复服务。持续任务组件不启动后台调度。
- 可选 [Rust 证据库](../argent/lantern/evidence-rs/README.md) 和联想排序内核交付源代码与构建测试。其他实现仍使用各自的 Python、JavaScript 或既有扩展。没有预编译 Wasm 和运行实例的原生部署包。
- 公开仓库不包含私人实例的正式人格、真实记忆、通道配置、凭据、私有服务、模型权重或在线运维环境。示例和夹具用于本地复现。
- [验证指南](GETTING_STARTED.md#验证源码) 列出可以自行执行的命令，涵盖清单、文档、Node、Python、Rust、Wasm 和三个离线演练。

核心按 [Apache-2.0](../LICENSE) 发行。DejaVu、ECHO-HMM 与 always-on-intent 保留 [MIT 扩展许可](../THIRD_PARTY_NOTICES.md)。
