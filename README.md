# Sylvia · ARGENT 银辉框架

让 AI 在更换会话、模型、设备和宿主后，仍能够接续同一套人格、规则和有来源的记忆。

ARGENT 提供九个领域模块，以及一套可复制的实例规则、记忆目录、接入方法和真实源码演练。你可以用现有 AI 客户端手工接入，也可以自行开发宿主；不必一次部署所有模块。

**当前版本：0.4.3 开源源码快照。** 包含从零教程、规则与记忆规范、实例模板、日常操作、双宿主同步演练及人格演化设计。它是参考框架，不是已经完成生产验收的一键部署产品。

[![ARGENT 银辉体系 · 最新框架图](docs/assets/argent-framework-v043.png)](docs/assets/argent-framework-v043.png)

*九模块逻辑架构总览 · 点击查看原图。图示不等于生产部署状态。*

## 从这里开始

[**中文构筑手册**](docs/CONSTRUCTION_MANUAL.md) · [架构图册（五张图）](docs/ARCHITECTURE_MAPS.md) · [五个典型应用场景](docs/USE_CASES.md)

如果你尚未确定如何使用 ARGENT，先看构筑手册和应用场景；已有明确目标则直接运行下面的实验。

## 先做一次实验

Linux / WSL，Git、Python 3.10+；后续 Node 服务需 Node.js 22.13+。

```sh
git clone https://github.com/Iring-collab/Sylvia-Argent-framework.git
cd Sylvia-Argent-framework
bash examples/run-memory-lifecycle.sh
```

这个离线示例通过现有源码演练一次会议安排的记录、更正、索引和下一房间召回，检查旧事件不被覆盖。无需模型 API Key 或真实个人资料。预期结果和实际接入步骤见 [从零开始](docs/GETTING_STARTED.md)。

第二个离线实验（需要 Git）：

```sh
bash examples/run-two-hosts.sh
```

使用本地裸 Git 仓库模拟共享权威、两个独立数据根模拟两个宿主，演示双向事件传输及修订后重新召回。详见 [多宿主接续](docs/MULTI_HOST.md)。两个演练是提供给使用者运行的参考脚本，完整执行状态见发行清单。

## 推荐阅读顺序

| 你想做什么 | 从哪里开始 |
|---|---|
| 系统理解整套构筑方法 | [构筑手册](docs/CONSTRUCTION_MANUAL.md) |
| 直观了解系统与数据流 | [架构图册](docs/ARCHITECTURE_MAPS.md) |
| 选择适合自己的建设路线 | [典型应用](docs/USE_CASES.md) |
| 建立自己的 AI 人格，接入已有客户端 | [从零开始](docs/GETTING_STARTED.md) |
| 了解人格、权限、临时规则如何生效 | [规则体系](docs/GOVERNANCE.md) |
| 了解事件、Episodes、长短期、修订和跨端接续 | [记忆体系](docs/MEMORY_SYSTEM.md) |
| 直接复制一份新实例文件结构 | [实例模板](examples/starter/) |
| 了解九模块的责任边界和源码入口 | [架构与九模块](docs/ARCHITECTURE.md) |
| 自己接入宿主、模型、生成前后流程 | [宿主装配蓝图](docs/INTEGRATION_BLUEPRINT.md) |
| 配置独立服务、本地 MCP | [安装与配置](docs/CONFIGURATION.md) · [宿主接入](docs/HOST_INTEGRATION.md) |
| 理解为什么这样设计 | [设计思想](docs/DESIGN_RATIONALE.md) |
| 日常如何主动记录、回忆和更新规则 | [操作手册](docs/OPERATOR_PLAYBOOK.md) · [客户端指令模板](examples/client-instructions.md) |
| 文件与工作记录怎样编写 | [文件编制契约](docs/FILE_CONTRACT.md) |
| 两个宿主如何共享记忆 | [多宿主接续](docs/MULTI_HOST.md) |
| 人格倾向如何形成与演化 | [MORPH 六层设计](docs/PERSONALITY_EVOLUTION.md) |
| 接入时遇到故障 | [故障排查](docs/TROUBLESHOOTING.md) |
| 核对发行范围和测试状态 | [源码发行清单](docs/RELEASE_SCOPE.md) |

## 三层分离

```mermaid
flowchart LR
  A[公开框架源码] --> H[用户自己的宿主]
  D[独立受控数据根] --> H
  H --> M[模型及工具]
  H --> C[本地索引与运行缓存]
  D <--> E[授权的私有远端与备份]
```

源码定义通用能力；数据根保管你自己的人格、规则与记忆；宿主负责真实模型调用、认证、工具、权限、上下文及状态。索引和运行缓存不是第二份权威。

## 九模块

POLARIS 人格治理 · AEGIS 隐私授权 · ATLAS 记忆证据 · WEAVE 同步 · LANTERN 检索 · SILVERLINE 连续性 · MORPH 人格演化 · PULSE 诊断 · BEACON 协作。

## 使用与维护边界

使用者自行负责环境配置、宿主与模型适配、二次开发、安全配置、部署及测试。本仓库为手动发行源码快照，不承诺持续更新或个别部署支持。不存放真实私人记忆、人格原文、凭据、生产配置或私库 Git 历史。自有框架代码采用 [Apache-2.0](LICENSE)，第三方既有声明保留其原授权条件。
