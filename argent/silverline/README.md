# SILVERLINE · 银线（上下文虚拟内存与连续性）

负责单轮上下文准入、确定性预算分配、保前缀 KV 缓存的大帧折叠摘要、历史推理链剔除及回合并发状态锁。

## 目录入口

- `core/context-admission.mjs` & `core/conversation-focus.mjs`：按来源、授权与会话焦点决定派生资料是否准入当轮上下文。
- `core/context-composer.mjs`：统一回合派生上下文预算装配器（常规焦点/工作/召回预算与按需 StallGuard 安全边界轻提示，零空槽浪费）。
- `core/tool-digest.mjs`：超大工具返回与长思考链的结构化无损指针摘要生成器（配合 `ATLAS` 冷帧金库按门牌秒级回读原文，保护底模前缀 KV 缓存）。
- `core/context-trim.mjs`：历史轮次推理链（`reasoning_content`）安全裁剪器，严格保留当前活跃轮次完整状态。
- `adapters/node-fs/locked-turnstate.js`：带原子锁的本地回合状态持久化适配器。
