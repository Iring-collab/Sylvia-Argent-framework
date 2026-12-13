# VOLITION · 意志（自主意向、门控克制与自我演进）

负责 AI 实例在被动问答之外的自主性闭环：非任务型慢循环意向、事件驱动常驻主动意图快循环、工程态半自主递归自我改进（RSI）、跨端主动开口阈值门控与未发草稿箱，以及非功利性的奇思收藏空间。

## 目录入口

- `core/{state,context,seeds}.mjs` & `adapters/{activity.mjs,node-fs/store.mjs}`：轻量生活意向、机会去重、跨班次等待与受众安全投影状态机（不强加任务 KPI，允许选择安静休息）。
- `rsi/{policy,queue,diagnostician,sandbox,engine,cli,model-choice}.mjs`：**工程态半自主 RSI 引擎**——物理级 L3 红线硬阻断（严禁触碰正式人格、AEGIS 围栏、记忆原件、密钥与自保护策略文件）、隔离 `git worktree` 五道验证门禁、窄白名单 L2-Auto 灰度与 T+1h/24h 恶化秒级回滚、核心代码强制生成 L2-PR 人工审批包及元学习教训账本。
- `expression-gate/{gate-core,draft-box,adapters,gate-cli}.mjs`：**跨端主动开口门控与「想了想算了」草稿箱**——结合相关性、新意、MORPH Affect V4 心境调制与渠道打扰成本动态判定是否开口；严守 AEGIS 跨受众 fail-closed 隔离；按住未发的念头留档至 0600 草稿箱支持语境重提唤醒与克制率自校准。
- `curiosity-cabinet/{cabinet-core,cabinet-cli}.mjs`：**奇思阁（Curiosity Cabinet）**——五格抽屉（`unsolved` / `quirk` / `spark` / `glimpse` / `hoard`）追加式非任务灵感收藏账本，支持跨时间批注与受众可见性过滤。
- `extensions/always-on-intent/`（MIT）：**常驻主动意图状态机 v2.4.0（HPA v1.2）**——纯 Node 协议兼容引擎 + 可选 Rust 原生状态机引擎（`engine-rs/`），支持桌面与云端外挂探针（`sensors-builtin/`、`sensors-cloud/`）及 SM-C 显性失败审计。
