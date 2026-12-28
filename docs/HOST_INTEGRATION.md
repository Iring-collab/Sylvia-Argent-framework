# 宿主接入指南

在已有客户端上建立持续人格前，先按照 [从零开始](GETTING_STARTED.md) 创建独立数据根。自研宿主可参考 [宿主装配蓝图](INTEGRATION_BLUEPRINT.md)。MCP 示例的 --root 也可指向已创建的 starter 实例。

## 1. 本地 MCP（stdio）

本地 MCP 使用 Python MCP SDK，提供 `memory_status`、`persona_read`、`memory_search`、`memory_resolve` 四个工具。使用与 ATLAS 一致的事件目录及 POLARIS/AEGIS 治理路径；不建立第二个记忆权威，也不复制任何私库数据。轻量检索仅供小规模演示，正式大规模召回应接 LANTERN。

```sh
python -m venv .venv
. .venv/bin/activate
pip install -r integrations/local_mcp/requirements.txt
python integrations/local_mcp/init_demo.py /tmp/argent-demo-authority
```

在支持 stdio MCP 的本地客户端配置如下（替换为实际绝对路径）：

```json
{
  "mcpServers": {
    "argent": {
      "command": "/path/to/argent/.venv/bin/python",
      "args": [
        "/path/to/argent/integrations/local_mcp/server.py",
        "--root", "/tmp/argent-demo-authority", "--allow-content"
      ]
    }
  }
}
```

`--allow-content` 明确授权该客户端读取所选目录中的资料。不要将其交给不受信任的客户端，也不要将真实资料放进公开仓库。MCP 客户端可能把工具结果传给模型；这不是对外披露授权。默认不开放内容读取，不提供任意文件访问、写入或远程 HTTP 服务。当前 persona_read 仅支持三个固定治理文档路径（Persona_v1.0.md、Privacy_Fence.md、Interim_Directives.md），不解析实例 AGENTS 的版本指针，也不读取长短期视图；版本升级和完整冷启动需要文件客户端或使用者自己的适配。源文件、路径与哈希在本地重新读取。若目录中有异常源，检索停止并报告错误。

试验顺序：先调用 memory_status，再以“兰花”查询 memory_search，最后用返回的 reference 调用 memory_resolve。

## 2. 离线独立回合

本例依赖 POSIX 私有目录权限，请在 Linux 或 WSL 运行。Windows 原生可运行 `node examples/run-action.mjs` 查看独立的行动示例。

```sh
npm run demo
```

此演示使用虚构人格、记忆与用户输入，调用原有 SandboxHostBridge、SandboxTurnRuntime；默认模型只是固定的演示响应，不假装真实推理。临时原始消息日志在演示结束时删除。

## 3. 接入真实模型接口

提供 OpenAI 兼容 Chat Completions 接口适配器。配置完整请求 URL 和模型 ID；可选 API Key 仅通过本地环境变量传入。不会默认调用任何厂商服务。

```sh
export ARGENT_MODEL_ENDPOINT="https://your-provider.example/v1/chat/completions"
export ARGENT_MODEL_ID="your-model-id"
# 按所选服务商要求，在本地安全设置 ARGENT_MODEL_API_KEY
npm run demo -- --live
```

`--live` 会将该演示的固定虚构内容发送给指定模型接口。未配置地址或模型时直接失败。HTTP 仅允许 loopback，外部接口必须 HTTPS，不跟随重定向。真实应用需要宿主核实来源、授权可发送资料并独立执行输出权限，不能直接把演示的虚构授权逻辑用于私人会话。

## 4. 开发接入

- `host-bridge.mjs`：可信宿主采集与原始消息证据。
- `turn-runtime.mjs`：治理文件、焦点、召回、上下文、MORPH 与 PULSE 装配。
- `model-adapter.mjs`：受显式配置约束的模型调用。
- `integrations/local_mcp/`：本地 MCP 读取接口。
- BEACON：独立本地 API 与中文管理台。

本源码快照不提供生产级远程 MCP 权限体系、自动模型路由及针对特定第三方宿主的完整插件。底模补偿选择、原始路由别名及检索所有者等通用机制已提供，真实参数由使用者配置。上述接口与示例供使用者自行适配；部署、权限配置、运行验证和后续维护由各自使用者负责。

测试入口：`python -m unittest discover -s integrations/local_mcp -p 'test_*.py'` 与 `npm test`。
