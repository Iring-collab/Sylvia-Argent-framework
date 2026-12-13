# PULSE · 脉搏（十模块时序观测与受控自愈）

负责十模块统一健康探针、SQLite WAL 时序指标与审计账本、5 态迟滞信号引擎、流式单轮停滞检测（StallGuard）、外部 ACP 子进程真假活巡检，以及 L0 脱敏取证与 L1 窄白名单自动微修闭环。

## 目录入口

- `core/config.mjs`、`core/host-probes.mjs`、`core/telemetry-store.mjs`、`core/collectors.mjs`、`core/collector-cli.mjs`：十模块统一状态归一化、主机资源/服务探针与内置 `node:sqlite` 时序审计存储。
- `core/signal-engine.mjs`：带冷启动基线禁火保护（防止历史样本不足误报慢漂移）的 5 态迟滞告警状态机。
- `core/l0-diagnostician.mjs` & `core/l1-remediator.mjs`：L0 自动日志脱敏取证；L1 严格限制在 5 项安全维护动作白名单内，内置核心服务硬禁名单、全局互斥、小时频控、连续失败熔断升 L2 提案及 T+1h/24h 变更锚点回验。
- `core/acp-watchdog.mjs`：外部 ACP 代理后端在途任务零 I/O 假死与游离孤儿进程巡检器。
- `core/stallguard.mjs` & `core/status_probe.py`：同轮工具死循环/机械重复流式检测器与记忆索引有效水位纯函数诊断。
