# ARGENT 源码仓库工程入口

这是 ARGENT 银辉框架 v0.6.0 的公开源码。示例人格、隐私模板、事件和测试数据都属虚构，不能作为使用者的身份、记忆或授权依据。

先读 [首页](README.md)、[架构](docs/ARCHITECTURE.md) 与 [组件清单](argent/registry.json)。四层十一个模块按职责划分，目录兼容关系见 [发行说明](docs/RELEASE_SCOPE.md)。修改模块或组件时同步维护清单、模块说明与测试。运行 `npm test`，按改动范围运行 `npm run test:python`、`npm run test:native` 和离线演练。

建立实例时按 [上手指南](docs/GETTING_STARTED.md) 将 `examples/starter/` 复制到源码仓库外的受控数据目录。该实例的 `AGENTS.md` 指向生效的人格、权限、临时规则和记忆规范。参见 [规则体系](docs/GOVERNANCE.md) 与 [记忆体系](docs/MEMORY_SYSTEM.md)。

用虚构数据复现问题。真实对话、实例人格、部署配置、凭据、日志和派生索引均留在各自的私有环境。
