# 示例实例记忆规范

原始会话保留来源；直接事件不可变，自动摘要是派生候选。新增事件遵循 ARGENT 源码目录 memory/memory_record.schema.json；更正新增 ID 及 supersedes，补充用 related_records。不要因为摘要更短就覆盖原始证据。

events 是事件集合；episodes、long_term_memory、short_term_memory、working_state/content/history 为可重建或可修订视图，必须保留来源。memory/merged 为派生索引，不手工当权威修改。

冷启动只读必要治理与背景；当前问题查询候选后回读来源、验证修订、授权再进入上下文。长期偏好经过确认才提炼；近期状态及时更新。不同宿主共享逻辑权威，实际接收、索引、注入和使用分别记录。

私人资料和凭据不进入公开源码。具体操作见源码仓库 docs/MEMORY_SYSTEM.md。
