# BEACON · 信标（端际中继与任务协同）

负责跨宿主消息队列（Relay）、多端任务协同账本（Todo）、人工交接（Handoff）、投递幂等去重、三级回执契约以及长程执行恢复预算。

## 目录入口

- `core/ledger-replay.mjs`：投递恢复与重放前的幂等执行状态分类器。
- `core/execution-budget.mjs`：单回合工具重试/卡顿重规划的有界恢复预算状态机。
- `adapters/node-host/{relay-host,relay-todo,handoff-core,relay-handoff,relay-routing-core,relay-ack-policy,relay-dedupe,relay-ref,relay-public-ui,script-registry}.mjs`：零第三方依赖（基于 `node:http` 与 `node:sqlite`）的本地 loopback Relay + Todo API 服务、三级 ACK（`delivered` / `seen` / `handled`）校验与中文轻量管理面板。

## 持续任务

[任务状态组件](core/persistent-goal.mjs) 可记录 `active`、`paused`、`completed`、有效工作时长与连续无进展次数。暂停期间不累计工作时长。组件本身不启动进程，也不接管调度。

任务协作和目标验收分别留证。BEACON 回执说明对端处理到哪一步，实际行动是否符合标准见 [INCARNATION](../incarnation/README.md)。消息失联时先核对同一次尝试，避免重复执行。
