# 宿主装配蓝图

ARGENT 本身不运行一个长期在线的模型进程。外部宿主拥有会话、身份认证、工具、模型和通道。四层十一个模块提供规则与领域契约。本页用于把已有源码放入真实运行流程，而非要求使用者照搬某个现役部署。

```mermaid
flowchart LR
  U[用户 / 已认证通道] --> H[宿主]
  H --> P[POLARIS 规则]
  H --> A[AEGIS 权限]
  H --> T[ATLAS 原始与事件]
  T --> W[WEAVE 同步]
  T --> L[LANTERN 检索]
  L --> S[SILVERLINE 上下文]
  P --> S
  A --> S
  M[MORPH 策略] --> S
  S --> G[模型]
  G --> O[宿主独立输出门]
  A --> O
  O --> U
  H --> B[BEACON 协作]
  H --> R[PULSE 诊断]
  H --> I[INCARNATION 经授权执行与回读]
  I --> R
```

## 1. 从单宿主开始

| 时点 | 宿主职责 | 现有实现入口 |
|---|---|---|
| 新会话 | 可信时间、数据根、规则版本、权限与必要背景 | POLARIS governance_paths.py / governance-paths.mjs；实例 AGENTS |
| 收到消息 | 真实 session/message/role/time，记录原始证据 | ATLAS raw-store.mjs、host-bridge.mjs、raw-provenance.js |
| 选择记忆 | 先确认可查来源范围；返回候选 ID、检索水位 | memory_sync/recall_v2.py、LANTERN recall-service.mjs |
| 回源 | 校验来源字节、有效修订、授权 | ATLAS authority_paths、LANTERN hybrid_rrf.py、citation_metadata.py；AEGIS allow_internal_recall |
| 上下文装配 | 限制预算，保持会话身份，不注入无关档案 | SILVERLINE context-admission.mjs、context-composer.mjs、tool-digest.mjs、context-trim.mjs、conversation-focus.mjs |
| 模型调用 | 确认真实 provider/model；可选基线与控制包 | MORPH frozen-baseline.mjs、dynamic/packet.mjs；model-adapter.mjs |
| 输出 | 宿主核验身份、受众、资料暴露、来源；再发送或拒绝 | AEGIS policy_runtime.py；turn-runtime.mjs 的 authorizeOutput 接缝 |
| 回合结束 | 保存获准发布的实际内容；识别重要事件与视图变更 | ATLAS；memory_sync/write_event.py、merge.py；SILVERLINE StallGuard（路径保留在 pulse/） |
| 任务推进 | 发送协作消息、领取、回执、任务与交接 | BEACON relay-host.mjs、relay-todo.mjs、persistent-goal.mjs |
| 新数据到达 | 同步事件、核验水位、刷新索引；不把同步等同注入 | WEAVE sync.py、incremental_sync.py |
| 目标与方法 | 明确验收条件，记录计划与停止条件 | VOLITION state.mjs、MORPH 方法评估（volition/rsi/） |
| 工具执行 | 裁定权限，为每次尝试留存回执、回读、效果 | AEGIS 与 [INCARNATION contracts.mjs](../argent/incarnation/core/contracts.mjs) |
| 观测与恢复 | 检查作用范围、运行效果、丢失回执和恢复条件 | PULSE collectors.mjs、INCARNATION assessRecovery |

每个入口的授权、异常和真实返回值需要宿主处理。没有对应工具的聊天客户端只能手工接入，不能宣称自动记忆。

## 2. 一个可移植的生成前/后接缝

公开的 integrations/argent_standalone/turn-runtime.mjs 提供 SandboxTurnRuntime。它需要 bridge、services、model 对象，不是独立 HTTP 模型服务器。

- bridge：具备 binding、check、capture、history 等可信宿主能力；参考 SandboxHostBridge。
- services.readGovernance：返回 persona、privacy_fence、interim_directives 的实际文本、路径和 SHA-256，运行器核对内容哈希。
- services.room：实际会话的授权证明、场景与路由映射。
- services.search：返回 results 候选数组，每项有 reference、kind。
- services.authorizeRecall：对该候选做真正来源授权；仅明确 true 才读取。
- services.resolve：返回同一 reference、kind、source_verified、source_sha256、source_path、content；由宿主真正回源，不能让模型填这些字段。
- model.generate：接受治理文本、已选上下文、MORPH 投影与历史，返回实际生成文本。
- services.authorizeOutput：独立作最终授权决定；只有明确 allowed 才记录获准回复。
- 可选 baseline、modelRoute、verifyProgress、verifyStream：分别提供真实基线、模型路由及运行证据。

现有回合示例使用合成数据，不能把其中的虚构授权逻辑用于真实受保护资料。宿主应独立实现 AEGIS 判定、模型数据外发权限和通道实际发送。回合返回 completed 只证明该示例路径记录了回复，不证明真实外部通道已送达。

## 3. 多宿主怎么接同一人格

先给每个宿主配置相同的逻辑权威与可访问范围。代码目录、数据目录、运行目录分离。权威规则/事件可通过使用者的私有 Git 仓库共享；原始历史及二进制按自己权限与备份设计保存。每个宿主可拥有自己的 SQLite、向量索引、上下文缓存；它们是可重建派生物。

WEAVE 现有事件同步命令见 CONFIGURATION.md；治理文件和其他来源需要自行维护传输、读取及版本校验。不同宿主不需要共享同一个 SQLite 文件。新宿主先用虚构数据验证：源文件可访问 → 事件修订可核验 → 候选可检索 → 实际回源 → 当轮模型请求含获授权内容。对不支持的环节记为 unsupported、partial 或 stale。

BEACON 消息只负责协调，不能把投递或回执当作记忆复制完成。PULSE 观察真实运行信号，不能仅凭任务状态推断工作成功。

## 4. 推荐建设顺序

先规则与单一数据根；再不可变事件和回源；再单宿主真实模型接入；之后按需求增加同步、上下文连续性、倾向投影、协作与诊断。不需要为每个宿主重新设计人格和记忆。不需要照搬特定项目的私有人格、账号、模型参数、认证配置或原始对话。
