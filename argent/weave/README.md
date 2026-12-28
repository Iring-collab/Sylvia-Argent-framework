# WEAVE · 织网（跨端同步）

负责不可变事件在受控远端与多宿主之间的增量同步、十一模块变更分类、冲突拦截与游标推进。

## 目录入口

- `core/change_scope.py`：覆盖全部十一个 ARGENT 子模块与记忆分层的纯函数变更分类器（映射至 P0/P1/P2 刷新动作）。
- `../../memory_sync/{sync,incremental_sync,merge,immutable_diff_guard,write_event,event_reader}.py`：不可变事件发布、Git 双向传输、已发布字节防篡改守卫与派生合并索引构建。
- `test_change_scope.py`：十一模块路径分类单测。
