# ARGENT · 银辉框架

**让 AI 换个窗口、换台设备、换个模型，仍然能接上同一段经历。**

你在电脑上说“周五演示”，后来在手机上改成了周一。再开一个窗口，问“哪天演示？原来是哪天？为什么改？”

按仓库里的[两条虚构消息](examples/fixtures/meeting/conversation.md)，有依据的回答是：**周一下午两点。原定周五，后来取消了。消息里没说原因。**

ARGENT 把人格规则、带来源的记忆和任务进度放在你控制的数据目录里。更正会留下原件，别的设备可以同步，宿主能核对当前生效的是哪一条。要让 AI 动手修改会议卡，还能检查它究竟只是接了任务，还是已经把卡片改对了。

[上手指南](docs/GETTING_STARTED.md) · [四层架构](docs/ARCHITECTURE.md) · [宿主接入](docs/HOST_INTEGRATION.md) · [v0.6.0 更新与迁移](docs/RELEASE_SCOPE.md)

**想直接用？** [下载 Silverveil 个人版（Windows x64）](https://github.com/Iring-collab/Silverveil/releases/tag/v0.3.1)，解压后双击就能试着改一次约定。没有模型也能查原话。已经有自己的聊天窗口？看[这个应用怎样接入 ARGENT](docs/SILVERVEIL.md)，或者直接跑下面的示例。

## 一分钟试试

装有 Git 和 Node.js 22.13+ 就能运行。下载后无需联网、安装 npm 依赖或配置模型密钥。

```sh
git clone https://github.com/Iring-collab/Sylvia-Argent-framework.git
cd Sylvia-Argent-framework
node examples/run-action.mjs
```

[这段程序](examples/run-action.mjs) 故意让旧安排的检索分数更高。它先用更正关系选出周一，再改写一张临时卡片，最后重新从磁盘读取，对照原文。

| 终端里出现的结果 | 发生了什么 |
|---|---|
| `claimed` | 已接单，卡片上还写着周五 |
| `await_effect` | 执行端报告完成，还要检查是否改对 |
| `achieved` | 卡片上是周一，原来那条周五的记录也还在 |
| `reconcile` | 另一次尝试丢了回执，先核对现状，避免重复执行 |

整个演练由代码和虚构资料驱动，结束后清理临时文件。它不会发送消息或修改你的日历。

## 再开一个窗口试试

在 Linux 或 WSL 上准备好 Bash、Python 3.10+ 和 Git。两个实验都在本机完成。

```sh
bash examples/run-memory-lifecycle.sh
bash examples/run-two-hosts.sh
```

第一条命令写入原决定、追加更正、重新启动查询进程，检查旧记录的字节没有变化。第二条命令建立两个独立目录和一个本地 Git 远端。A 写下周五，B 收到后更正为周一，两端最终都只查到最新安排。

## 四层，十一个模块

[![ARGENT v0.6.0 四层架构，按职责查看十一个模块](docs/assets/argent-framework-v060.svg)](docs/ARCHITECTURE.md)

[五张流程图](docs/ARCHITECTURE_MAPS.md) · [源码与职责对照表](argent/registry.json) · [具身模块的行动与恢复契约](argent/incarnation/README.md)

## 用在自己的项目里

| 你现在需要什么 | 从哪里入手 |
|---|---|
| 让现有助手记得更正 | [实例模板](examples/starter/) · [规则](docs/GOVERNANCE.md) · [记忆的写入和回读](docs/MEMORY_SYSTEM.md) |
| 在多个设备或模型上接着聊 | [多宿主接续](docs/MULTI_HOST.md) · [接入蓝图](docs/INTEGRATION_BLUEPRINT.md) · [配置](docs/CONFIGURATION.md) |
| 自己设计人格和长期变化 | [构筑手册](docs/CONSTRUCTION_MANUAL.md) · [心境与人格演化](docs/PERSONALITY_EVOLUTION.md) |
| 只取几个组件 | [典型场景](docs/USE_CASES.md) · [设计取舍](docs/DESIGN_RATIONALE.md) · [Rust 与 Wasm 证据内核](argent/lantern/evidence-rs/README.md) |
| 日常维护与排查 | [文件约定](docs/FILE_CONTRACT.md) · [操作手册](docs/OPERATOR_PLAYBOOK.md) · [故障排查](docs/TROUBLESHOOTING.md) |

`npm test` 检查组件清单、文档链接并运行 Node 测试。在 Linux 或 WSL 运行 `npm run demo` 可观察宿主如何组装一轮离线对话。Windows 原生可直接运行 `npm run demo:action`，Unix 权限与套接字测试需要在 WSL 运行。完整的 Python、Rust 和 Wasm 测试步骤见[验证指南](docs/GETTING_STARTED.md#验证源码)。

这是可嵌入现有客户端或服务的源码包。你选择模型、宿主和授权方式。把[空白实例](examples/starter/)复制到源码仓库外，再填自己的资料。公开仓库和任何运行中的私人实例之间都没有自动同步。

核心采用 [Apache-2.0](LICENSE)。三套 MIT 扩展保留各自声明，见[第三方许可](THIRD_PARTY_NOTICES.md)。
