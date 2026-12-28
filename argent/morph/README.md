# MORPH · 演化（五维心境动力学与底模适配）

负责短期/中期真实情绪动力学建模与自然行为张力投影、基于独立核验经历的长期人格倾向演化，以及多底模生成前控制包编译。严守「零好感度/亲密度数值打分」与「绝不自动改写 POLARIS 正式人格」两条红线。

## 目录入口

- `core/affect-math-v4.mjs` & `core/affect-projection-v4.mjs`：**Affect V4 五维人类情绪动力学**（效价 Valence、唤醒度 Arousal、温润度 Warmth、张力 Tension、投入度 Engagement）、双边未决事项与情绪钩子衰减，以及 Deadzone L0–L3 自然行为指导投影（向模型屏蔽生硬小数）。
- `core/affect-v4-store.mjs` & `core/affect-continuity.mjs`：0600 原子状态/归档存储与跨端情绪钩子提炼护栏（非私密受众自动剥离 `private_owner_only` 条目）。
- `core/engine.py` & `core/legacy_guard.py`：证据门控的长期倾向有界更新、反证回放与损坏快照隔离守卫。
- `core/frozen-baseline.mjs` & `core/dynamic/{model-profile,signals,packet}.mjs`：45D 冻结基线编译器与按可信模型路由生成的限长动态补偿包。
- `model-profiles.example.json` & `relational-texture.example.json`：脱敏底模校准与只读相处纹理配置示例。

## 方法改进

MORPH 负责选择、检验和修订实现方法。兼容实现仍从 [volition/rsi/](../volition/rsi/) 导入。VOLITION 设定目标和停止条件，AEGIS 审核权限，INCARNATION 记录实际执行。评估通过本身不会授予部署权限。
