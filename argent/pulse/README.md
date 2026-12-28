# PULSE · 脉搏

PULSE 收集运行信号，把异常、恢复和观测依据留给宿主。观察到异常与获得修复权限是两个步骤。

## 如何读快照

`subsystems` 包含内置采集器实际返回的记录。`probeCoverage` 比较 [注册表](../registry.json) 与[探针定义](core/config.mjs)。配置数量不表示所有采集都成功。

```json
{"declared":11,"configured":10,"unobserved":["INCARNATION"],"undeclared":[]}
```

没有有效清单时覆盖信息为 `null`。`memory.coverage.events` 的 `available` 仅表明能看到事件目录。要确认具体记录仍需核对来源与修订。

[人格版本解析器](../polaris/adapters/node-fs/governance-paths.mjs) 使用实例 `AGENTS.md` 中唯一的 `Persona` 显式声明。示例代码块、历史版本提及和模板清单均不作为当前版本。文件存在与宿主实际加载分别报告。通过 `retiredEndpoints` 显式列出退役端点，默认保持为空。

## 目录入口

- [采集](core/collectors.mjs) 与 [主机探针](core/host-probes.mjs) 处理原始观测，[时序库](core/telemetry-store.mjs) 使用 Node 内置 SQLite。
- [信号引擎](core/signal-engine.mjs)、[诊断](core/l0-diagnostician.mjs) 与 [ACP 巡检](core/acp-watchdog.mjs) 供接入方按需组合。
- [StallGuard](core/stallguard.mjs) 与 [L1 修复器](core/l1-remediator.mjs) 保留旧导入路径，逻辑归属分别为 SILVERLINE 和 INCARNATION。执行真实修复前由宿主落实授权、范围与回读。

[采集器测试](test/pulse-phase1.test.mjs) 使用临时目录演示运行和覆盖检查。
