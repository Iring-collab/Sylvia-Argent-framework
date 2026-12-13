# ARGENT 源码仓库工程入口

本仓库是 **ARGENT 银辉框架（v0.5.0）** 的公开通用源码副本，不是任何运行中 AI 实例的私人权威数据根。请勿将本仓库中的合成示例人格、虚构隐私模板或单元测试夹具当作当前使用者的真实身份、记忆或授权依据。

阅读与开发顺序：先读 `README.md`、`argent/registry.json`、`docs/ARCHITECTURE.md`、`docs/GOVERNANCE.md` 与 `docs/MEMORY_SYSTEM.md`。领域逻辑严格归集在 `argent/` 下的十个一级子模块（`POLARIS`、`AEGIS`、`ATLAS`、`WEAVE`、`LANTERN`、`SILVERLINE`、`MORPH`、`PULSE`、`BEACON`、`VOLITION`），外部运行宿主通过可替换适配器接入，严禁为单一宿主另立第二套记忆权威。

若要建立自己的实例，请将 `examples/starter/` 复制到仓库外的独立受控数据根（`0700` 权限），按 `docs/GETTING_STARTED.md` 编写自己的正式人格与隐私围栏。实例数据根内的 `AGENTS.md` 才是该实例运行时的冷启动导航入口。

严禁向公开源码仓库写入真实私人记忆、正式人格原文、账号凭据或生产部署拓扑。修改模块目录或新增组件后，须同步更新 `argent/registry.json` 并通过 `npm test` 验证。
