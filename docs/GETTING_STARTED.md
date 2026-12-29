# 从零开始：建立自己的持续 AI 人格

想先在图形界面里试试？[Silverveil 个人版](https://github.com/Iring-collab/Silverveil/releases/tag/v0.3.1) 自带所需的 ARGENT 代码。Windows x64 用户直接下载程序包，解压后双击 `Silverveil.exe` 即可。无需另建实例。了解[它用了哪些模块](SILVERVEIL.md)。

如果只是想让自己的 AI 在换会话后仍能接续之前的决定，只需先接入与记忆有关的部分。完整建设路线见 [构筑手册](CONSTRUCTION_MANUAL.md)，按需求选择模块见 [应用场景](USE_CASES.md)。先建立规则和记忆数据根，再逐步接入检索、模型、同步与协作。

## 第一步：理解最小实例

建议 Linux / WSL，安装 Git、Python 3.10+。Node.js 22.13+ 用于后续 LANTERN、BEACON 和独立回合示例。

```sh
git clone https://github.com/Iring-collab/Sylvia-Argent-framework.git
cd Sylvia-Argent-framework
```

源码与数据分开。源码可以公开，自己的实例应留在本机受控目录或私有数据仓库。

## 第二步：试一次会议改期

只用 Node.js 就能运行下面的行动演练。脚本故意让旧记录排名靠前，选择有效更正，实际改一张临时卡片，再核对结果。最后打印“行动与回读演练通过”。详见[行动契约](../argent/incarnation/README.md)。

```sh
node examples/run-action.mjs
```

接下来可以用 Bash 和 Python 观察事件写入、查询和跨端更正的全过程。

从源码根目录运行：

```sh
bash examples/run-memory-lifecycle.sh
```

脚本只创建临时虚构实例，调用仓库现有事件写入、合并和指针检索工具，不访问外部网络，不修改源码目录，不读取真实私人资料，结束后删除临时目录。它演示：

- 第一房间明确决定：项目演示周五下午两点。
- 事件发布、合并、候选检索，回读该事件来源。
- 第二房间更正：项目演示改到周一下午两点。
- 追加新事件；检查旧文件 SHA 不变，派生索引标记旧安排 superseded、新安排 active。
- 从新的进程重新查询；只取当前版本，回读原文并核验源哈希。

预期最后出现“记忆生命周期演练通过”。再运行 `bash examples/run-two-hosts.sh`，可以确认另一台模拟设备也查到周一。

## 第三步：创建自己的实例目录

先复制一份**未包含会议数据的** starter：

```sh
CODE_ROOT="$(pwd -P)"
DATA_ROOT="$HOME/argent-instance"
mkdir -m 700 "$DATA_ROOT" && cp -R "$CODE_ROOT/examples/starter/." "$DATA_ROOT/"
```

如果目标已经存在，停止并选另一个目录，避免覆盖真实数据。starter 中包含虚构规则和空记忆视图；不要在公共源码库中编辑真实人格。

接下来编辑 DATA_ROOT 下的：

- AGENTS.md：选择自己实例的正式规则版本、工具路径、当前工作流程。
- argent/polaris/assets/persona/Persona_v1.0.md：写自己的身份、价值、表达和演化原则。
- argent/aegis/rules/Privacy_Fence.md：划分资料、身份、受众、内部读取和输出权限。
- argent/aegis/rules/Interim_Directives.md：初始保持无例外。
- memory/README.md：采用或调整记忆分层及修订规则。
- argent/atlas/memory/long_term_memory.md、short_term_memory.md：只填有依据的背景与近期事项。

这是一份独立数据根，目录结构遵守现有 ATLAS、POLARIS、AEGIS 路径契约。

## 第四步：选一种接入方法

**方式 A：已有能够读写本地文件和调用命令的 AI 客户端。** 不需另写宿主。为客户端配置实例数据根和源码路径，启动时明确要求它读取实例 AGENTS 并按其导航加载正式规则。只有实际拥有相关工具与权限时才可执行读写。可使用下面的初始任务说明（替换路径）：

> 你现在接入我的 ARGENT 实例。数据根为 DATA_ROOT，框架源码为 CODE_ROOT。先实际读取数据根 AGENTS.md，并按其导航核对正式人格、隐私、临时规则及记忆规范。加载必要背景，遇到历史事项按需检索并回读来源。重要事件按现行 Schema 构造候选，调用已有写入器，更新对应派生视图。不得把配置、检索结果或写入成功冒充实际加载、披露授权或其他宿主已同步。没有对应工具就明确说明，不要虚构操作。

这段说明不替代真实宿主权限，也不保证某个产品会自动执行规则。客户端应通过其实际支持的项目入口、系统提示、命令工具或手工启动方式接入；无需假定所有客户端有后台 Hook。

**方式 B：支持 stdio MCP 的客户端。** 按 [宿主接入](HOST_INTEGRATION.md) 安装 MCP SDK，把配置中的 --root 改为你的 DATA_ROOT。初次以虚构数据试验。MCP 当前只读；写入、事件验证、派生视图和同步仍由显式命令或获授权宿主承担。

**方式 C：自己开发宿主。** 参考 [宿主装配蓝图](INTEGRATION_BLUEPRINT.md)、现有 SandboxTurnRuntime 与模型适配器。先实现本地单会话，再引入持久化、来源检索和独立输出门；之后才考虑多端同步和协作。无需一次集成所有模块。

## 第五步：手工写入与召回

下面以虚构会议为例，说明一次实际工具调用。请在另一个临时演练数据根中操作（按第三步复制 starter），不要将虚构会议写入已投入使用的真实实例。使用真实资料时应自行创建有来源的候选 JSON，遵守隐私规则。

```sh
mkdir -p "$DATA_ROOT/memory/archive"
cp "$CODE_ROOT/examples/fixtures/meeting/conversation.md" "$DATA_ROOT/memory/archive/demo-conversation.md"
python3 "$CODE_ROOT/memory_sync/write_event.py" --root "$DATA_ROOT" --candidate "$CODE_ROOT/examples/fixtures/meeting/demo-meeting-v1.json"
python3 "$CODE_ROOT/memory_sync/merge.py" --root "$DATA_ROOT"
ARGENT_TRUSTED_PRIVATE=1 python3 "$CODE_ROOT/memory_sync/recall_v2.py" --root "$DATA_ROOT" --build
ARGENT_TRUSTED_PRIVATE=1 python3 "$CODE_ROOT/memory_sync/recall_v2.py" --root "$DATA_ROOT" --query "项目演示"
```

环境变量只表示操作者正在运行本地受控命令，**不是身份认证**。只在自己获授权的目录使用。查询返回候选 ID；随后按实际权限读取事件文件和原始证据。追加 v2 更正后重新 merge、build、query，即可验证当前版本。

首次使用可以人工维护短期视图。例如记入日期、当前会议安排和来源事件 demo-meeting-v2；不要把这次临时会议安排提升成稳定人格偏好。

## 第六步：逐渐扩展

- 想在新的设备上接续：先让两个宿主指向同一逻辑权威的数据源，再按 [记忆体系](MEMORY_SYSTEM.md) 配置 Git 事件传输与各端索引。
- 想提高召回性能：接入 LANTERN SQLite；有自己的语义模型后再接向量服务。
- 想控制模型上下文：接入 SILVERLINE 预算、焦点和回合持久化。
- 想多端分工：启用 BEACON Relay/Todo 及实际消费者；PULSE 提供状态观察。
- 想研究人格演化：为 MORPH 定义本地倾向基线，使用可核验的证据，不从普通情绪或建议自动改变人格。

更多入口见 [架构](ARCHITECTURE.md) 和 [安装与配置](CONFIGURATION.md)。你可以只采用部分模块，不必复制任何特定个人的身份或运行环境。

## 接入后每天怎么用

使用 [客户端指令模板](../examples/client-instructions.md) 与 [日常操作手册](OPERATOR_PLAYBOOK.md) 维护实例，按 [文件编制契约](FILE_CONTRACT.md) 管理版本和工作视图。两端接续可先运行 `bash examples/run-two-hosts.sh`，见 [多宿主接续](MULTI_HOST.md)。遇到问题先查 [故障排查](TROUBLESHOOTING.md)。人格倾向演化可后续按 [MORPH 六层设计](PERSONALITY_EVOLUTION.md) 接入。

## 验证源码

所有命令都在源码根目录执行。Node.js 22.13+ 和 npm 可检查清单、文档和可移植逻辑。完整回合的受控目录、原子存储与本地套接字依赖 POSIX。Windows 原生运行 `npm test` 会明确跳过六项这类测试，`npm run demo:action` 可以直接运行。完整验证请在 Linux 或 WSL 中执行以下命令。

```sh
npm test
npm run demo
npm run demo:action
```

完整 Python 测试需要 Git、Bash、Python 3.10+、Node.js 和支持 Draft 2020-12 的 `jsonschema`。可以用仓库外的虚拟环境安装。同步演练在本地创建 Git 仓库，不推送到 GitHub。

```sh
python3 -m venv "$HOME/.venvs/argent-dev"
. "$HOME/.venvs/argent-dev/bin/activate"
python3 -m pip install 'jsonschema>=4.18,<5'
bash tools/test-python.sh
```

选用 Rust 时，在安装了 rustup 的环境执行以下命令。脚本覆盖证据投递、二跳联想和常驻意图扩展。首次下载目标与 Cargo 依赖需要联网，之后可以复用本机缓存。

```sh
rustup target add wasm32-unknown-unknown
bash tools/test-native.sh
```

以上环境都准备好后也可用 `npm run test:all` 顺序跑三个测试套件。示例演练独立运行。Windows 用户建议在 WSL 中运行 Bash 脚本，实例数据目录应放在支持 Unix 文件权限的文件系统内。
