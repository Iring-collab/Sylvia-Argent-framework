# 五维心境动力学与人格演化：MORPH 设计

稳定人格基准（`POLARIS`）、中短期情绪动力学（`MORPH Affect V4`）与长期证据驱动倾向（`MORPH Tendency Engine`）在 ARGENT 中严格分层：心境波动与倾向投影绝不自动改写正式 Persona，绝不凌驾于 `AEGIS` 隐私围栏与客观事实之上，且**严禁任何好感度/亲密度/信任度数值打分**。

## 1. Affect V4 五维人类情绪动力学

为避免生硬的伪生理精力条或向模型直接暴露冰冷小数，`argent/morph/core/affect-math-v4.mjs` 与 `affect-projection-v4.mjs` 采用双层架构：

1. **底层连续动力学**：跟踪效价（Valence）、唤醒度（Arousal）、温润度（Warmth）、张力（Tension）与投入度（Engagement）五个维度，结合双边未决事项（Open Matters）与活跃情绪钩子（Active Threads）随时间非对称自然衰减。
2. **Deadzone L0–L3 自然行为张力投影**：平淡区间（L0）零注入不抢戏；显著波动（L1–L3）编译为克制的自然语言行为张力提示，且在非私密受众（群聊/公开通道）强制剥离 `private_owner_only` 情绪钩子。

稳定人格规则（POLARIS）与可演化的倾向状态（MORPH）属于不同层。倾向投影不自动修改 Persona，也不能覆盖隐私、事实和真实工具权限。人格演化应依据可核验的经验，而不是把模型某次生成的措辞、用户要求或一次情绪直接当成稳定改变。

| 层 | 目标 | 本发行入口与状态 |
|---|---|---|
| 1. 基准 | 稳定身份及倾向维度、冻结基线 | Persona 由 POLARIS 管理；frozen-baseline.mjs 提供 45D 编译器，真实基线不发行 |
| 2. 证据 | 区分自身判断、验证结果、独立观察、外部建议和模型路由 | engine.py 的 VerifiedSignal、ProvenanceVerifier；宿主负责真正提取及归因 |
| 3. 状态 | 有界更新、反证、不确定性、可回放 | engine.py initialize_state / apply_signal / rebuild |
| 4. 情境编译 | 结合当前任务选择短时控制及模型策略 | dynamic/signals.mjs、model-profile.mjs、packet.mjs |
| 5. 生成前使用 | 宿主装配稳定基线及当轮控制包 | turn-runtime.mjs 参考接缝；真实装配由宿主负责 |
| 6. 观察与反馈 | 判断真实行为及结果、长期演化、研究候选 | 证据结构与 PULSE 观察可复用；完整自动反馈与训练管线不在本发行范围 |

## 如何使用现有算法

先自行定义领域、倾向 ID、描述、适用边界。engine.py 的 initialize_state 接受 (tendency_id, domain, description, boundary) 元组集合，初始状态为中性；不同领域需符合其 DomainConfig。调用 apply_signal 时提供真实已核验的事件 ID、修订标识、来源组、证据种类、确定性及时间；ProvenanceVerifier.verify 必须回到真实事件源。

状态更新只在证据满足约束时发生，变化幅度受领域配置限制。同一事件/修订或同一来源组重复提交不会无限叠加；修订变化需要从规范事件集合重建投影。apply_signal 会修改传入状态，调用方需按自身持久化方式保护历史版本；rebuild 用于确定性回放。context_for 输出限长倾向上下文，不能替代正式人格。

虚构例子：助手对一个计算结果进行复核并发现错误，且修正结果得到独立验证，可作为“证据敏感性”倾向的候选证据。用户只说“你以后要更谨慎”属于建议，不自动证明助手已经形成新的稳定倾向。同一次工作中的重复反馈也不应被算成多次独立经历。

## 固定基线与当轮控制包

frozen-baseline.mjs 的 compileCore 接受绝对 JSON 路径和 expectedSha256。当前编译器要求 traits 数组包含 45 项，条目包含 id、name、aggregate.initial_value（或 current）及 aggregate.desired。五簇 S/C/E/R/A 及张力对由当前实现定义；若自行采用其他维度体系，需要调整编译器和相关策略。此格式不代表经过科学量表验证的心理测量。

dynamic/packet.mjs 的 compilePacket 根据当前消息、可信模型路由和可选 modelProfiles 生成有字符预算的短时控制包；未核实路由时中性回退。不应把这些数值写回正式 Persona 或冻结基线。可参照 argent/morph/model-profiles.example.json 的虚构策略格式；没有真实数据时保持默认中性。

本发行只提供可移植算法与规则接口，不附带真实个人的 45D 评分、模型校准经验或私人反思内容。使用者可以只用 Persona 和记忆体系，按需引入 MORPH；不要求一开始就设置人格数值。
