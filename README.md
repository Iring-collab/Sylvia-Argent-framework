# ARGENT · 银辉框架

让 AI 在更换会话、底模、设备和运行宿主后，仍能接续同一套可核验的人格规则、有来源的记忆与克制的自主行动。

ARGENT 提供**十个职责正交的领域子模块**，以及配套的机器可读注册表、实例治理模板、离线双宿主同步演练与合成回归测试。你可以使用现有支持文件或 MCP 的客户端按需接入，也可以自研宿主逐步挂载，无需一次性部署全部十个模块。

**当前版本：0.5.0 开源源码快照。** 覆盖十模块完整架构（含常态化记忆治理、768d 软白化混合检索、保缓存上下文虚拟内存、五维情绪动力学、时序自愈观测与自主意向闭环）。本仓库为通用架构参考实现，不是一键托管的商业 SaaS 产品。

[![ARGENT 银辉体系 · 十模块架构总览](docs/assets/argent-framework-v050.png)](docs/assets/argent-framework-v050.png)

*十模块逻辑架构总览 · 点击查看原图。逻辑分层不代表特定宿主的单机部署拓扑。*

## 从这里开始

[**中文构筑手册**](docs/CONSTRUCTION_MANUAL.md) · [架构图册（五张图）](docs/ARCHITECTURE_MAPS.md) · [典型应用场景](docs/USE_CASES.md) · [源码发行清单](docs/RELEASE_SCOPE.md)

如果你尚未确定如何裁剪采用范围，先看构筑手册和应用场景；想直接验证代码闭环，可立即在本地运行下方离线实验。

## 先做一次离线实验

环境要求：Linux / WSL / macOS，Git、Python 3.10+、Node.js 22.13+（内置 `node:sqlite` 与 `node:test`，核心零第三方 npm 依赖）。

```sh
git clone https://github.com/Iring-collab/Sylvia-Argent-framework.git
cd Sylvia-Argent-framework
bash examples/run-memory-lifecycle.sh
```

第一个离线实验在隔离临时目录内演练「首次决定落盘 → 派生合并索引 → 新房间明确更正（`supersedes`） → 验证旧事件原件 SHA-256 零篡改且检索自动切换至最新有效安排」，全程无需模型 API Key 或外部网络。

第二个离线实验（双宿主跨端同步）：

```sh
bash examples/run-two-hosts.sh
```

使用本地裸 Git 仓库模拟私有权威远端、两个隔离数据根模拟两个异构宿主，演练双向不可变事件同步与修订收敛。随后可运行十模块注册表校验与全套单元回归测试：

```sh
npm test
python3 -m unittest discover -s tests -p 'test_*.py'
```

## 十个领域子模块

| 模块 | 代号 | 核心职责与 0.5.0 关键实现 |
|---|---|---|
| [**POLARIS**](argent/polaris/README.md) | 北辰 · 人格选源 | 版本化正式人格选源、双语言治理路径解析、只读资产清单契约 |
| [**AEGIS**](argent/aegis/README.md) | 守界 · 隐私围栏 | 内部读取与对外披露分离裁决、受众/场景 fail-closed 隔离、凭据与路径双向脱敏 |
| [**ATLAS**](argent/atlas/README.md) | 星图 · 记忆与治理 | 不可变事件、三原语记忆物理锁（护情防覆盖）、冷帧无损金库、四支柱常态化治理、公开环境平行分仓与一键切口 |
| [**WEAVE**](argent/weave/README.md) | 织网 · 跨端同步 | Git 事件增量同步、十模块变更范围分类器、不可变字节冲突守卫、分域游标 |
| [**LANTERN**](argent/lantern/README.md) | 引灯 · 记忆检索 | 768d 自适应软白化中轴、跨源加权 RRF、Z-score 门控、置信崖联想二跳、核心事实卡，以及 **DejaVu 3.0** 与 **ECHO-HMM** 扩展 |
| [**SILVERLINE**](argent/silverline/README.md) | 银线 · 上下文连续性 | 会话焦点与预算装配、保 KV 缓存大工具/思考帧无损指针折叠、历史推理裁剪、回合并发锁 |
| [**MORPH**](argent/morph/README.md) | 演化 · 心境与适配 | Affect V4 五维情绪动力学与 Deadzone 行为张力投影（零好感度打分）、证据门控长期倾向引擎、多底模控制包编译 |
| [**PULSE**](argent/pulse/README.md) | 脉搏 · 健康与观测 | 十模块统一健康采集、SQLite 时序审计库、5 态迟滞信号总线、流式 StallGuard、ACP 假活巡检、L0 取证与 L1 白名单自愈护栏 |
| [**BEACON**](argent/beacon/README.md) | 信标 · 端际协同 | 本地 Relay 消息队列、Todo 协同账本、Handoff 人工交接、投递去重、三级回执契约与执行恢复预算 |
| [**VOLITION**](argent/volition/README.md) | 意志 · 自主意向 | 非任务型慢循环意向、**常驻主动意图快循环（HPA v1.2）**、工程态半自主 **RSI**（L3 红线+沙盒五门禁）、跨端表达门控（「想了想算了」草稿箱）与奇思阁 |

机器可读的唯一组件归属清册位于 [`argent/registry.json`](argent/registry.json)，由 `node tools/check-argent-registry.mjs` 自动校验。

## 推荐阅读顺序

| 你想做什么 | 入口文档 |
|---|---|
| 系统理解十模块建设路径 | [持续 AI 人格构筑手册](docs/CONSTRUCTION_MANUAL.md) |
| 直观查看系统分层与回合数据流 | [架构图册（五张 Mermaid 图）](docs/ARCHITECTURE_MAPS.md) |
| 按自身规模裁剪模块组合 | [典型应用场景](docs/USE_CASES.md) · [设计思想](docs/DESIGN_RATIONALE.md) |
| 从零建立独立数据根并接入现有客户端 | [从零开始](docs/GETTING_STARTED.md) · [实例模板](examples/starter/) |
| 了解人格、隐私围栏与临时规则如何并行生效 | [规则体系](docs/GOVERNANCE.md) |
| 了解不可变事件、三原语、冷帧金库与常态化治理 | [记忆体系](docs/MEMORY_SYSTEM.md) · [文件编制契约](docs/FILE_CONTRACT.md) |
| 了解十模块职责边界与源码目录 | [十模块架构总览](docs/ARCHITECTURE.md) |
| 自研宿主或接入本地 MCP / 模型路由 | [宿主装配蓝图](docs/INTEGRATION_BLUEPRINT.md) · [宿主接入指南](docs/HOST_INTEGRATION.md) · [安装与配置](docs/CONFIGURATION.md) |
| 了解五维心境动力学与长期倾向演化 | [心境与人格演化](docs/PERSONALITY_EVOLUTION.md) |
| 日常记录、召回、双端同步与故障定位 | [操作手册](docs/OPERATOR_PLAYBOOK.md) · [多宿主接续](docs/MULTI_HOST.md) · [故障排查](docs/TROUBLESHOOTING.md) |
| 核对 0.5.0 交付边界、排除项与许可证 | [源码发行清单](docs/RELEASE_SCOPE.md) · [第三方声明](THIRD_PARTY_NOTICES.md) |

## 三层分离原则

```mermaid
flowchart LR
  A[公开框架源码<br/>十模块核心与扩展] --> H[可信宿主 Runtime]
  D[独立受控权威数据根<br/>人格 · 围栏 · 原件记忆] --> H
  H --> M[可替换底模与工具]
  H --> C[本地派生索引与运行缓存]
  D <--> E[授权私有远端与异地备份]
```

公开源码只定义通用领域逻辑与协议契约；受控数据根由使用者自己私有保管；宿主负责真实身份认证、模型调用、权限强制拦截与通道投递。任何本地 SQLite / 向量缓存均为可重建派生物，绝不充当第二套事实权威。

## 使用与维护边界

使用者自行负责运行环境、宿主适配、身份鉴权、模型配置与安全审计。本仓库为纯静态开源快照，不建立与任何私有实例的自动同步，不存放任何真实私人记忆、人格原文、密钥凭据或私有提交历史。自有核心代码采用 [Apache-2.0](LICENSE) 许可，所收录的 MIT 扩展组件保留原版权与许可声明（详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)）。
