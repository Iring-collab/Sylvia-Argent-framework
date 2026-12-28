# 记忆体系：一份逻辑权威，多运行端

目标是让不同宿主接续同一套有来源的经历和判断。记忆不是一段不断被改写的角色 prompt，也不是向量数据库里的所有文本。Git、文件、索引和模型上下文各自承担不同职责。

## 1. 分层及权威

| 层 | 路径（实例数据根） | 性质 | 使用方式 |
|---|---|---|---|
| 原始会话/工具证据 | memory/archive/ 或宿主的受控原始存储 | 原始证据；保留消息 ID、角色、时间、来源 | 按题回查，不默认全量注入 |
| 事件 | argent/atlas/memory/events/*.json | 直接记录的不可变事件；自动抽取件须区分来源，不能因同目录就视为原件 | 事实/决定/经历的来源 |
| Episodes | argent/atlas/memory/episodes/ | 按主题整理的经历，引用来源 | 需要上下文时按需读 |
| 长期视图 | argent/atlas/memory/long_term*.md | 可修订派生层：稳定约定、背景、偏好 | 冷启动轻量读取或按需 |
| 短期视图 | argent/atlas/memory/short_term*.md | 可修订派生层：近期进展与接续 | 当前相关主题 |
| 工作视图 | working_state.md / working_content.md / working_history.md（均位于 ATLAS memory） | 当前索引、任务详情、历史 | 状态索引轻量，详情/历史按需 |
| 索引 | memory/merged/ 或 LANTERN 本地 SQLite/向量文件 | 可重建派生缓存，不是权威 | 查询候选；回原文 |
| 其他独立资料 | 使用者自定受控目录 | 私人收藏、受保护记录、未分类档案 | 依权限按需检索，不默认并入日常上下文 |

长期/短期分片可有不同写者，但逻辑上同一套来源，不因宿主而建立互不认识的独立人格记忆。正式治理规则属于 POLARIS/AEGIS，不由普通事件自动改写。

## 2. 写入规则

每轮判断是否有值得保存的明确决定、稳定偏好、重要经历、纠错或任务进展。普通寒暄不必写入；不确定事实保留不确定性。自动摘要是派生候选，须标记其出处和性质，不能自动否定直接来源。

事件必填字段见 memory/memory_record.schema.json：
- record_id：稳定唯一标识，文件名必须为该 ID + .json。
- occurred_at：实际事件发生时间或有据范围；recorded_at：记录创建时间，日期或含偏移的 ISO 8601 时间。
- type：core_persona / long_term_preference / relationship / episode / task_state / hypothesis / decision。
- source：可定位的来源字符串数组；certainty：explicit / supported_inference / uncertain。
- status：active / superseded / archived；新直接记录通常 active；content：事实或明确判断。
- related_records：补充或关联；supersedes：明确更正/替换旧记录，必须有依据，不能用来表示普通复述。

创建候选文件后用 memory_sync/write_event.py 发布；同 ID 同字节重试可幂等，内容冲突不覆盖。要更正则创建新 ID、写明依据并指向旧记录，原始字节保留。授权删除、合规处置另按使用者的真实数据治理要求执行，不把不可变理解成禁止合法删除。

## 3. 形成与恢复

```mermaid
flowchart TD
  A[宿主原始消息与来源] --> B[识别重要事实或决定]
  B --> C[事件候选与来源核验]
  C --> D[不可变事件]
  D --> E[派生长期 短期 Episodes 工作视图]
  D --> F[合并索引与 LANTERN 检索]
  G[新会话问题与可查范围授权] --> F
  F --> H[候选来源与修订核对]
  H --> I[AEGIS 读取授权]
  I --> J[回读原文与 SILVERLINE 装配]
  J --> K[模型生成与独立输出门]
  K --> A
```

本发行提供事件写入、合并、关键词与 pointer-only 检索、SQLite/语义候选及回合装配核心。长期/短期视图、Episodes 以及工作视图的通用编写规则在本页和 starter 中提供；它们**没有**在本源码快照中变成所有宿主通用的自动提炼器。接入者可以手工维护或实现自己的获授权生产者，不重复建立权威。

派生视图优先使用直接来源，注明事件 ID、日期、当前结论和不确定性；同主题更正更新视图而不重写旧事件。日期标题倒序，工作索引用稳定 topic_id、状态、状态核验时间及来源；详述和已结历史单独存放。

## 3A. 三原语物理锁、冷帧金库与公开平行分仓

- **三原语记忆物理学（`argent/atlas/core/memory-primitives.mjs`）**：将记忆区分为 `normative`（规范约束，支持负向不适用条件路由）、`supersede`（状态更替，旧值自动闭合让位新值）与 `append_only`（情感经历、关系承诺与珍贵切片，物理硬锁禁止被双时态治理自动闭合覆盖）。
- **冷帧无损金库（`tool-vault.mjs`）**：将冷会话中占体积的超大工具返回与长思考链无损压缩进 SQLite WAL + gzip 分片库，热会话仅保留带 SHA-256 的轻量门牌摘要，兼顾磁盘寿命、上下文前缀缓存与 100% 原文可还原性。
- **公开环境平行分仓（`public-memory-scope.mjs`）**：多人/群聊会话按 `(platform, chatId)` 派生独立 `scope_id` 平行落盘与同域召回，零污染私密人格与私密记忆，并支持单群或全局一键无损切离。

## 4. 召回流程（768d 软白化 + 加权 RRF + 置信崖二跳）

当前问题产生查询并核定可查范围 → 索引候选 → 权限核验 → 回读原始文件/事件与来源 → 核对 SHA、修订有效性、时间、证据类型 → 有预算地注入相关资料 → 对外输出独立授权。原始来源不足、冲突未决或索引过期时如实标记，而非假称往事不存在。

memory_sync/recall_v2.py 是指针检索示例；LANTERN 的 socket 适合可替换的索引服务。MCP 本地示例只开放指定目录，不是多用户 ACL。检索结果和模型上下文是不同阶段，不应向未经授权者公开候选 ID 或片段。

### 有更正时如何组织证据

先在可信宿主里核对能查的范围，再依据相关事件的 `supersedes` 建立修订关系。[修订筛选](../argent/lantern/core/effective-revision-gate.cjs) 过滤旧版，显式历史查询才携带旧状态。来源不足、出现分叉或循环时先核对原件。检索结果的顺序不能决定哪个版本生效。

[条件规则与输入分类](../argent/atlas/core/memory-primitives.mjs) 区分适用场景和粘贴记录。[证据内核](../argent/lantern/evidence-rs/README.md) 可进一步限制内容、只投递引用或不投递。实际给模型的内容由宿主按受众组装，发出答案前还要独立检查输出权限。

## 5. 跨宿主同步

源事件 → 明确授权的独立数据远端 → 其他端拉取/回读 → 更新派生索引 → 真实上下文加载 → 实际使用。WEAVE 的 sync.py 只负责已实现的事件 Git 传输；incremental_sync.py 根据变化生成任务并记录完成游标，不负责自动安装 Hook 或同步所有其他资料。治理文档、视图和原始档案的传输与备份由使用者明确配置，不能假设已同步。

建议每端维护 source_version、last_received、index_version、last_indexed、loaded_version、last_verified 等水位；这些是建议字段，不是现有统一 schema。独立备份应可恢复权威原件，派生索引可重建；不要仅在一个执行宿主磁盘保存唯一副本。备份、检索和注入要分别验证。

## 6. 实例

[从零开始](GETTING_STARTED.md) 使用虚构的会议改期事件，演示保存、查找、明确更正、保留旧件和跨房间重新读取。模板示例并非真实历史。

进一步操作：[日常主动记忆与回忆](OPERATOR_PLAYBOOK.md) · [双宿主同步](MULTI_HOST.md) · [文件编制契约](FILE_CONTRACT.md)。
