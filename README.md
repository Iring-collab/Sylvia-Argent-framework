# Sylvia · ARGENT 银辉框架

ARGENT 是面向持续 AI 人格的模块化框架，提供来源可追溯的记忆、隐私控制、跨会话连续性以及跨宿主协作。模型、界面和执行环境均可替换，不各自建立独立的人格与记忆权威。

**当前版本：0.4.0 开源源码快照。** 九个模块已有实际实现。本版本提供协作存储、Git 事件同步、独立检索服务、动态人格控制、Relay/Todo 本地 API、回合装配及本地 MCP 示例。本次已补齐各模块可独立公开的通用源码与中文模块指南；这是供自行研究、修改和集成的参考框架，不是经过完整生产验收的一键部署产品。

- [架构与九模块](docs/ARCHITECTURE.md)
- [源码发行清单与排除项](docs/RELEASE_SCOPE.md)
- [安装与配置](docs/CONFIGURATION.md)
- [本地 MCP 与模型适配](docs/HOST_INTEGRATION.md)
- [发布范围与已知限制](docs/RELEASE_SCOPE.md)

## 快速开始

需要 Git、Python 3.10+、Node.js 22.13+。Unix socket、文件权限与进程锁相关功能优先在 Linux 环境使用。

```sh
python -m unittest argent.aegis.test_policy_core argent.morph.test_engine_core argent.polaris.test.test_asset_manifest argent.weave.test_change_scope argent.pulse.test_status_probe tests.test_public_core
python -m unittest discover -s memory_sync -p 'test_*.py'
npm test
node examples/core-demo.mjs
```

上述是测试和演示入口，不代表所有测试已经执行通过。详见发布范围。

## 使用与维护边界

使用者自行负责环境配置、宿主与模型适配、二次开发、安全配置、部署及测试。本仓库不承诺持续更新、兼容性维护或个别部署支持。

本仓库为手动发布的开源副本，不自动同步、不存放私人记忆、人格原文、凭据、生产配置或私库 Git 历史。自有框架源码采用 [Apache-2.0](LICENSE)，已有第三方声明保留其原授权条件。
