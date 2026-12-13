# ARGENT 十模块架构总览

每个一级子模块拥有唯一、正交的领域职责；外部运行宿主、持久化介质与模型服务通过可替换适配器连接。完整数据流图见 [架构图册](ARCHITECTURE_MAPS.md)，分步落地路线见 [构筑手册](CONSTRUCTION_MANUAL.md)，机器可读组件清册见 [`../argent/registry.json`](../argent/registry.json)。

| 模块 | 领域边界 | 0.5.0 核心实现 |
|---|---|---|
| [POLARIS 北辰](../argent/polaris/README.md) | 人格选源与治理契约 | Python/Node 治理路径解析、资产清单 Schema 及虚构人格模板 |
| [AEGIS 守界](../argent/aegis/README.md) | 隐私围栏与受众门控 | 宿主证明、默认拒绝披露裁决、多通道受众 fail-closed 门控与脱敏 |
| [ATLAS 星图](../argent/atlas/README.md) | 记忆存储与常态治理 | 不可变事件、三原语护情物理锁、冷帧无损金库、四支柱自动治理、公开平行分仓与一键切口 |
| [WEAVE 织网](../argent/weave/README.md) | 跨端增量同步 | Git 事件双向传输、十模块变更分类器、不可变字节守卫与分域游标 |
| [LANTERN 引灯](../argent/lantern/README.md) | 混合检索与主动联想 | 768d 软白化中轴、跨源 RRF、Z-score 门控、置信崖联想二跳、核心事实卡、DejaVu 3.0 与 ECHO-HMM |
| [SILVERLINE 银线](../argent/silverline/README.md) | 上下文虚拟内存 | 会话焦点、确定性预算装配、保缓存大帧指针折叠、历史推理剔除、回合状态锁 |
| [MORPH 演化](../argent/morph/README.md) | 五维心境与底模适配 | Affect V4 五维情绪动力学与 Deadzone 投影、证据门控倾向引擎、45D 基线与底模动态控制包 |
| [PULSE 脉搏](../argent/pulse/README.md) | 时序观测与受控自愈 | 十模块采集、SQLite 时序审计库、5 态迟滞信号、StallGuard、ACP 巡检、L0 取证与 L1 白名单微修 |
| [BEACON 信标](../argent/beacon/README.md) | 端际中继与任务协同 | 本地 Relay API、Todo SQLite、Handoff 交接、投递去重、三级 ACK 与恢复预算 |
| [VOLITION 意志](../argent/volition/README.md) | 自主意向与克制演进 | 慢循环生活意向、HPA 常驻主动意图快循环、工程态半自主 RSI、跨端表达门控草稿箱与奇思阁 |

## 规则与记忆的单一逻辑权威

十模块划分的是**工程职责边界**，而规则与记忆在实例内保持**单一逻辑权威**：实例数据根中的 `AGENTS.md` 导航当前生效的 `Persona`、`Privacy_Fence`、`Interim_Directives` 与 `memory/README.md`；原始事件一旦发布即不可篡改字节，更正通过 `supersedes` 追加新事件完成；长短期视图、工作三视图、SQLite 全文索引与软白化向量库均为可重建派生物。详见 [规则体系](GOVERNANCE.md) 与 [记忆体系](MEMORY_SYSTEM.md)。

## 一次完整模型回合与自主闭环

1. **受控冷启动与入站记录**：可信宿主核验当前通道受众与规则版本，按场景分流私密记忆或公开环境平行分仓（`ATLAS` + `AEGIS`）。
2. **快慢检索与联想**：`LANTERN` 结合常驻核心事实卡、BM25、768d 软白化语义向量（及可选 `DejaVu` 认识卡 / `ECHO-HMM` 推理链）产出候选，经 `AEGIS` 授权后回读有效原件。
3. **保缓存上下文装配**：`SILVERLINE` 剔除历史轮次冗余推理链、将冷层超大工具帧折叠为无损金库门牌，并在预算内拼装焦点与召回证据；`MORPH` 叠加 Affect V4 行为张力提示与底模校准控制包。
4. **生成与独立出站门**：宿主调用实际模型，生成期间由 `PULSE` StallGuard 观测流式停滞，输出前由宿主独立执行 `AEGIS` 披露门控。
5. **回合外自主节拍**：空闲或信号触发时，`VOLITION` 结合 `PULSE` 健康漂移与慢循环意向评估自主维护（`RSI` 沙盒验证）或主动交流候选，经**表达门控**过滤打扰成本与跨受众红线——未达阈值则安静收入「想了想算了」草稿箱或沉淀至奇思阁。

`integrations/argent_standalone/turn-runtime.mjs` 提供了离线沙盒回合装配接缝供自研宿主参考。
