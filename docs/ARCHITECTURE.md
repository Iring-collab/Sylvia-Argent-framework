# ARGENT 架构

一级模块各自拥有明确领域职责；适配器连接宿主、持久化及外部服务。公开树不等于任何一个生产实例。完整可视化见 [架构图册](ARCHITECTURE_MAPS.md)，建设顺序见 [构筑手册](CONSTRUCTION_MANUAL.md)。

| 模块 | 领域 | 当前实现 |
|---|---|---|
| [POLARIS 北辰](../argent/polaris/README.md) | 人格与治理 | Python/Node 权威路径解析、资产清单及人格模板 |
| [AEGIS 守界](../argent/aegis/README.md) | 隐私与授权 | 宿主证明、默认拒绝、输出判定 |
| [ATLAS 星图](../argent/atlas/README.md) | 记忆与证据 | 事件 Schema、不可变写入、协作存储、锁与恢复、来源追踪、抽取评估、采集映射 |
| [WEAVE 织网](../argent/weave/README.md) | 同步 | Git 事件传输、变更分类、分域游标 |
| [LANTERN 引灯](../argent/lantern/README.md) | 召回 | 关键词检索、SQLite 索引、语义候选、修订与覆盖门控、召回评估、独立所有者入口 |
| [SILVERLINE 银线](../argent/silverline/README.md) | 连续性 | 会话焦点、预算装配、跨房间感知、回合阶段与持久化 |
| [MORPH 演化](../argent/morph/README.md) | 人格变化 | 证据驱动倾向、基线编译、动态控制包、底模策略选择及独立反思协议 |
| [PULSE 脉搏](../argent/pulse/README.md) | 运行观察 | 状态诊断、StallGuard |
| [BEACON 信标](../argent/beacon/README.md) | 协作 | Relay API、Todo SQLite、路由、回执与租约、人工交接及脚本登记参考 |

## 规则和记忆如何组织

九模块是能力边界；规则与记忆是跨模块共享的逻辑权威。实例 AGENTS 导航正式 Persona、Privacy_Fence、Interim_Directives 和 memory/README；事件不可变，Episodes、长短期及工作视图按来源派生。实际接入须明确代码根、数据根与运行根。[规则体系](GOVERNANCE.md) · [记忆体系](MEMORY_SYSTEM.md) · [从零开始](GETTING_STARTED.md)。

## 一次模型回合

宿主加载版本化人格和隐私规则，核验访问权限，保存原始消息；LANTERN 返回来源候选，SILVERLINE 结合当前会话组织上下文，MORPH 可提供短时倾向控制；宿主调用模型后独立执行输出授权，再记录获准发布的回答。PULSE 观察进度，BEACON 协调任务。WEAVE 负责明确授权的数据同步。

`integrations/argent_standalone/turn-runtime.mjs` 提供隔离回合装配接口。真正的身份核验、来源授权、模型调用、任务执行与回合提交仍由可信宿主承担。检索命中不是披露授权；记录写入不是实际注入；回执不是独立验收。

公开版本的 MCP 示例提供本地读取接口及合成数据演示，不等同于生产 MCP 全部功能。使用者可按自己的宿主和权限模型扩展，公开副本不承担这些适配工作。
