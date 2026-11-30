# MORPH · 人格演化

提供证据驱动的倾向投影引擎、基线编译、动态信号与控制包、底模补偿选择以及独立创作/反思回合协议。不内置私人基线、校准值、真实模型路由或历史隔离标识。

`core/dynamic/model-profile.mjs` 接受宿主核实的模型 ID 与本地 profiles；`compilePacket` 可接收 modelProfiles。默认没有匹配策略。配置结构可参考 `model-profiles.example.json`，示例数值不是测量结果。

`core/private-life.mjs` 仅包含通用协议、解析和状态转换，无定时启动、消息发送或私人札记。

设计与使用：[MORPH 六层人格演化](../../docs/PERSONALITY_EVOLUTION.md)，说明证据归因、投影、情境编译及宿主反馈边界。
