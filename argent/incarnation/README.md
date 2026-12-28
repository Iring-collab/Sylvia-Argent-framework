# INCARNATION · 具身

“已接单”“已执行”“达到了目的”是三件事。具身记录由谁在什么授权下做了哪一步，以及我们凭什么认定它生效。

从源码根运行 `node examples/run-action.mjs`。它把一张临时会议卡从周五改到周一，保留两份原始决定，再从磁盘读取卡片、对照更正。它不连接真实日历。

## 一次行动

先确定 `task_id`、本次的 `attempt_id`、目标 `goal` 与可检验的 `criterion`。宿主提供执行者、授权结论和真实回读引用。[行动结构](action.schema.json) 限定字段与合法组合，[参考实现](core/contracts.mjs) 的 `recordAction(observation)` 根据观测生成快照。

| 观测 | outcome | 宿主接下来做什么 |
|---|---|---|
| 缺执行者或没有明确授权，无执行回执 | `blocked` | 停下，查清条件 |
| 刚接单 | `claimed` | 等待执行 |
| 回执丢失 | `reconcile` | 用同一次尝试的标识核对现场，先别重发 |
| 已完成并回读，效果还未知 | `await_effect` | 对照约定的标准 |
| 有基线、效果观测且符合标准 | `achieved` | 保留依据 |
| 已完成，效果未达到目标 | `revise` | 调整方法，重新判断是否有权行动 |
| 已回读失败或回滚结果 | `failed` 或 `rollback_verified` | 保留失败原因或回滚依据 |

跨进程接收时可用 `verifyRecord('action', row)` 重算结果。相互矛盾的字段会抛错。校验器只验证记录内部是否一致，无法替宿主确认引用指向的内容、身份或权限。多次观测可沿用同一尝试编号，重新执行才创建新的编号。

## 中断与恢复

[恢复结构](recovery.schema.json) 和 `assessRecovery(observation)` 覆盖恢复前检查。停止信号、缺少授权或完整性未通过会得到 `reject`。身份依据缺失或冲突、关键决定无法核对时得到 `read_only_review`。其余情况得到 `eligible`，这里只表示通过前置检查。实际恢复仍需单独执行、回读和验收。

两份 Schema 采用 JSON Schema Draft 2020-12。`bash tools/test-python.sh` 会用合成输入比较 Schema 与 Node 判定。可参考 [示例源码](../../examples/run-action.mjs) 和 [状态矩阵](tests/test_node_parity.py)。
