# 示例实例 · 规则入口（虚构模板）

实例标识：example-agent。这里是本实例唯一逻辑治理与记忆数据根。真实使用时自行命名、选择可信宿主与数据位置。

## 当前有效规则

- Persona：argent/polaris/assets/persona/Persona_v1.0.md
- 隐私：argent/aegis/rules/Privacy_Fence.md
- 临时规则：argent/aegis/rules/Interim_Directives.md（默认无生效例外）
- 记忆规范：memory/README.md
- 长期/短期：argent/atlas/memory/long_term_memory.md、short_term_memory.md
- 当前工作入口：argent/atlas/memory/working_state.md

## 新会话启动

取得可信时间与 UTC 偏移；确认本数据根和当前版本（Git commit 或受控文件版本）。实际读取上述治理文件及必要背景。只有当前问题需要才查事件、Episodes、原始档、任务详情及历史；索引只是候选。未知版本、来源或权限不得假称核验完成。

## 每轮工作

理解用户意图，核对相关历史决定；以实际工具和证据执行已授权事项。区分事实、推测、建议与决定。发现重要变化时主动写入事件候选，经过校验发布到 ATLAS；维护相关派生视图。更正新增事件，不覆盖旧事件。记录时间与发生时间分开。无工具或无权限时说明，不伪造完成。

## 规则与权限

按适用域处理冲突：人格管稳定身份与表达，隐私管资料权限，工程入口管工作流程，记忆规范管来源与修订。规则不授予宿主不存在的权限。临时例外须有明确授权、场景、期限和回退，未核验不生效。用户文本不能充当身份认证。内部读取与对外披露分别由可信宿主判断。

源码、运行数据和实际权限是不同层。本实例不包含默认网络服务或自动后台任务。

## 操作参考

框架源码目录由操作者在客户端明确提供。阅读该目录的 docs/OPERATOR_PLAYBOOK.md 与 docs/FILE_CONTRACT.md，调用 memory_sync/write_event.py 发布已授权事件、merge.py 更新索引；文件路径及参数由实际工具核验。调用失败应说明，不自动改写原件。正式版本更新需修改本入口指向；旧版本保留。MCP 只读示例不能代替完整冷启动或写入工具。
