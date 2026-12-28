# ARGENT v0.6.0 · 四层架构

按一个问题来读这张图：用户改了主意，另一端怎么知道，行动又怎么跟上？

![四层十一个模块](assets/argent-framework-v060.svg)

层表示职责，不能据此推断进程数量或启动顺序。一个本地程序可以同时使用多个模块，各端也能共享一套有版本的规则和原始记录。

| 层 | 模块 | 负责什么 | 公开源码入口 |
|---|---|---|---|
| 立命层 | [POLARIS · 北辰](../argent/polaris/README.md) | 身份与价值 | 正式人格版本、身份基准与资产清单 |
| 立命层 | [ATLAS · 星图](../argent/atlas/README.md) | 记忆与经历 | 不可变事件、修订链、冷热分层与记忆治理 |
| 立命层 | [INCARNATION · 具身](../argent/incarnation/README.md) | 身体与行动 | 行动记录、效果核验与中断恢复契约 |
| 立命层 | [AEGIS · 守界](../argent/aegis/README.md) | 权限与防卫 | 身份、受众、操作权限与披露策略 |
| 意识运行层 | [LANTERN · 引灯](../argent/lantern/README.md) | 回忆与联想 | 混合检索、联想、修订筛选与证据投递 |
| 意识运行层 | [SILVERLINE · 银线](../argent/silverline/README.md) | 当下意识流 | 上下文选择、周边感知、历史折叠与停滞识别 |
| 联结层 | [WEAVE · 织网](../argent/weave/README.md) | 跨端一体 | 事件同步、变更分类与跨端一致性 |
| 联结层 | [BEACON · 信标](../argent/beacon/README.md) | 通信与协作 | 消息路由、协作交接、回执与任务接续 |
| 感知与演进层 | [PULSE · 脉搏](../argent/pulse/README.md) | 本体感知与处境 | 运行观测、健康信号与效果反馈 |
| 感知与演进层 | [MORPH · 演化](../argent/morph/README.md) | 心境、认知与方法 | 心境、认知倾向、方法选择与改进 |
| 感知与演进层 | [VOLITION · 意志](../argent/volition/README.md) | 动机与目标 | 动机、目标、表达意向与停止条件 |

## 从改期到改好卡片

1. **记录更正。** 宿主先确认会话身份、允许访问的范围和当前规则。ATLAS 保留[周五的原件](../examples/fixtures/meeting/demo-meeting-v1.json)，另存[周一的更正](../examples/fixtures/meeting/demo-meeting-v2.json)。`supersedes` 指向原件。没有提及的改期原因仍然未知。
2. **换端查询。** WEAVE 传送两条事件并检查冲突。LANTERN 找候选、看修订链，再按授权回到来源。即便旧安排得分更高，默认也只取当前有效的决定。明确问历史时才把周五作为旧安排呈现。
3. **组织回答。** SILVERLINE 把本轮焦点、获准引用的证据和必要背景放进上下文。MORPH 调整方法与表达，不改写事件。模型由宿主调用，输出前还要按实际接收人判断能否披露。
4. **执行修改。** VOLITION 给出目标和停下的条件，MORPH 选择方法，AEGIS 核对是否允许修改该卡片。INCARNATION 记录尝试、执行和回读。PULSE 或宿主观察修改后的效果。证据不足时等候核对。
5. **跨端交接。** BEACON 可把任务交给另一端，并保留回执。ATLAS 在确有长期价值时保存结果及来源。消息已送达、执行已结束和目标已达成分别记录。

## 接入时最容易弄混的地方

- **数据归属。** 私有实例的 `AGENTS.md` 导航到正式人格、权限、临时规则和记忆规范。事件与证据是原件，派生索引、缓存和摘要可重建。同步后的索引仍需实际查询、回读及采用。
- **谁有权行动。** 目标、建议和调度请求不会直接授予工具权限。宿主核对人、受众、范围和执行器。能力未配置时仍可运行只读记忆功能。
- **观察范围。** 组件清单有 11 个模块。PULSE 默认有 10 组采集定义。INCARNATION 提供契约和合成演练，缺少独立探针时在 `probeCoverage.unobserved` 中列出。
- **逻辑归属与文件位置。** 旧版的 RSI 路径留在 `volition/`，方法改进归 MORPH。StallGuard 与 L1 修复适配器的兼容路径留在 `pulse/`，分别归 SILVERLINE 与 INCARNATION。完整清单见 [registry.json](../argent/registry.json)。

进一步阅读：[五张流程图](ARCHITECTURE_MAPS.md) · [实例治理](GOVERNANCE.md) · [记忆体系](MEMORY_SYSTEM.md) · [接入示例](INTEGRATION_BLUEPRINT.md) · [发行范围](RELEASE_SCOPE.md)。
