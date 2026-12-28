# VOLITION · 意志

VOLITION 表达目标、动机和停止条件。需要改进方法时交给 MORPH，需要实际行动时经授权交给 INCARNATION。

- [日常意向](core/state.mjs) 和 [上下文](core/context.mjs) 描述机会、等待和反馈。持续任务的执行状态另见 [BEACON](../beacon/core/persistent-goal.mjs)。
- [表达门控](expression-gate/gate-core.mjs) 检查受众、通道和打扰成本。[信号适配器](expression-gate/adapters.mjs) 支持按通道指定 `quietEnabled: false`，与暂停发言和受众限制分别处理。每日上限为零时默认不发送，只有显式选择 `zeroDailyMeansUnlimited` 的 Telegram 私聊例外。
- [草稿箱](expression-gate/draft-box.mjs) 保留未发送的想法。`hasDraftSpokenOverlap` 只提示语义线索，核对获准的实际回复后才能记录 `spoken`。已在对话里说过与主动发送 `sent` 分开统计。
- [奇思阁](curiosity-cabinet/cabinet-core.mjs) 保存灵感与批注。[常驻意图扩展](extensions/always-on-intent/) 提供 JS 实现与独立可选的 Rust 引擎，保留 MIT 许可。
- [RSI](rsi/) 兼容目录由 MORPH 负责方法评估，VOLITION 保留目标职责。
