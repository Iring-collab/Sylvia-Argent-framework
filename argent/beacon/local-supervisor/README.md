# BEACON Local Service Supervisor

**ARGENT · BEACON 本地服务托管器**：面向 Windows 的零黑框、可拓展本地守护进程总控。用单个原生 WinExe 程序替代散落的 `.vbs` / `.bat` / `.ps1` / Windows 计划任务，统一管理所有本地 CLI 代理、AI 引擎与定时脚本。

## 核心能力（v1.1.0）

- **零控制台黑框 + 挂起原子入 Job**：以原生 Windows GUI 子系统（`/target:winexe`）运行，使用 `CreateProcessW(CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT)` 创建子进程，在恢复主线程前先完成 `AssignProcessToJobObject(KILL_ON_JOB_CLOSE)`，彻底杜绝根进程抢先派生后代逃逸 Job；任何绑定失败均 fail-closed 清理。
- **整树回收与代次隔离**：每次运行独立持有 `ManagedRunInstance`（进程句柄 + Job Object + `stop_url` 快照 + 单调递增 `Generation`），旧回调绝不误杀新任务；支持按服务串行化生命周期锁与整树实时进程数 / RAM 统计。
- **插件式热拓展（`services.d/<id>.json`）**：向数据目录 `services.d/` 放入严格校验的 JSON 清单（或在控制台添加/编辑）即可热重载生效；外部文件短暂损坏时保留上次有效实例运行并上报错误，绝不误停现役服务。支持四种模式：
  - `always`：常驻守护，带指数退避重启与熔断器（`max_restarts` / `restart_window_sec`），可选 `adopt_existing`（默认关闭，需连续 3 次探活失败才接管）。
  - `on_demand`：异步单飞（single-flight）TCP 代理监听 `127.0.0.1:<port>`，平时子进程零占用休眠，收到连接自动拉起 `upstream_port` 并转发流量，空闲超过 `idle_stop_min` / `idle_stop_sec` 自动卸载。
  - `scheduled`：内置非重叠定时调度器（`schedule_interval_sec`），受场景预设统一约束。
  - `manual`：按需手动启停。
- **系统托盘 + 离线内嵌控制台 + CLI**：
  - 托盘图标按全局健康度动态变色（绿/黄/红），右键后台异步一键切换场景预设（`daily` / `gaming` / `minimal`）或启停单个服务。
  - 内嵌离线 HTML5 控制台（零内联事件、严格 CSP `script-src 'self'`、零外部 CDN），编辑时读取完整清单并携带 `If-Match` 乐观锁防覆盖丢失 `env` 与策略。
  - 零第三方依赖 `ctl.mjs` 命令行客户端，输出自动过滤终端控制字符。
- **AEGIS 本地安全边界**：
  - 严格绑定 `127.0.0.1:<port>`，校验 `Host` 与 `Origin` 防 DNS Rebinding / 跨站请求。
  - **零 Cookie 会话隔离**：托盘通过 URL fragment（`#launch=<ticket>`）一次性换取短期纯内存 `X-Beacon-Session` 令牌，彻底避免 localhost 跨端口 Cookie 泄漏（RFC 6265 §8.5）。
  - 数据目录、`services.d` 与 64 位十六进制 `auth.token` 自动限定当前用户 / SYSTEM / Administrators ACL，拒绝重解析点与 Windows 保留设备名；`health_url` / `stop_url` 禁用自动重定向（`AllowAutoRedirect = false`）防 SSRF 绕过。

## 编译与运行（零外部依赖）

仅依赖 Windows 内置 `.NET Framework 4.x` `csc.exe`，无需安装 Visual Studio、NuGet 或额外运行时：

```powershell
# 1. 编译单文件 BeaconSupervisor.exe
powershell -ExecutionPolicy Bypass -File .\build.ps1

# 2. 启动（默认数据目录 %LOCALAPPDATA%\ARGENT\beacon-supervisor，默认端口 18925）
.\dist\BeaconSupervisor.exe --data-dir "C:\path\to\data" --port 18925

# 3. 无托盘模式（适合自动化测试 / 无界面宿主）
.\dist\BeaconSupervisor.exe --data-dir "C:\path\to\data" --port 18925 --no-tray
```

## CLI 控制

```bash
node ctl.mjs --data-dir "C:\path\to\data" --port 18925 status
node ctl.mjs --data-dir "C:\path\to\data" --port 18925 manifest my-service
node ctl.mjs --data-dir "C:\path\to\data" --port 18925 logs my-service --tail 100
node ctl.mjs --data-dir "C:\path\to\data" --port 18925 preset gaming
node ctl.mjs --data-dir "C:\path\to\data" --port 18925 reload
```

## 自动化测试

```bash
node --test test/supervisor.test.mjs
```
