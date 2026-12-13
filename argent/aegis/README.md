# AEGIS · 守界（隐私围栏与受众门控）

负责数据分类、内部召回许可与对外披露许可的分离裁决、多通道受众/场景 fail-closed 隔离，以及读写双向敏感信息脱敏。

## 目录入口

- `core/policy_runtime.py`：Python 宿主证明（`HostAttestation`）与默认拒绝披露裁决核心（`allow_internal_recall` / `decide_release` / `enforce_output`）。
- `core/audience-policy.mjs`：零依赖 Node 受众与场景门控核心（支持 `owner` / `self` / `group:<id>` / `peer:<id>` / `public` 严格最小可见性，内置密钥与用户主目录自动遮蔽）。
- `rules/Privacy_Fence.example.md`：虚构隐私围栏模板。
- `test_policy_core.py` & `test/audience-policy.test.mjs`：正负例合成门控回归测试。
