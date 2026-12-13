# ATLAS · 星图（记忆存储与常态化治理）

负责原始证据与不可变事件存储、三原语记忆物理锁、冷层会话大帧无损外置金库、四支柱常态化记忆治理，以及公开/多人环境平行记忆分仓与一键切口。

## 目录入口

- `core/authority-layout.json` & `core/authority_paths.py`：唯一逻辑权威布局标记与跨语言路径映射。
- `core/memory-policy.json` & `core/memory-primitives.mjs`：单一策略真源与**三原语记忆物理学**（`normative` 规范路由、`supersede` 状态演进、`append_only` 情感/承诺记忆防覆盖物理硬锁）。
- `core/tool-vault.mjs` & `tools/slim-session-tools.mjs`：冷层超大工具输出与思考链帧的 SQLite WAL + gzip 分片无损外置金库，支持 SHA-256 逐字节严格等效还原。
- `governance/{config,frame-compactor,index-hygiene,tier-lifecycle,long-term-metabolism,fact-governance,governor}.mjs`：**四支柱常态化治理引擎**（冷帧压实、索引存储卫生、短期滚动归档与长期层保守新陈代谢候选、双时态事实边喂活）。
- `core/public-memory-scope.mjs` & `tools/{public-memory-cut,purge-session-index}.mjs`：公开/群聊环境按 `(platform, chatId)` 派生稳定 `scope_id` 平行归档，支持单群或全局两级一键无损切离与回滚包生成。
- `adapters/node-fs/raw-store.mjs`：单文件追加式原始会话证据写入器（含序列冲突与 SHA-256 校验）。
