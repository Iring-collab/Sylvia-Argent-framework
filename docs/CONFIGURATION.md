# 安装与配置

建议 Linux 或 WSL，Python 3.10+、Node.js 22.13+、Git。以下命令从源码根目录执行。初次使用请先按 [从零开始](GETTING_STARTED.md) 体验记忆演练并创建独立数据根。不要将个人资料提交到公开仓库。

## 人格与隐私

直接复制 examples/starter/ 到新建的独立受控数据根，再依其 AGENTS 导航修改正式人格、隐私、临时规则及记忆规范。详见 [规则体系](GOVERNANCE.md)。示例只提供编写指导，不是安装后自动生效的安全机制。

MORPH 不附带私人倾向值和底模校准值，使用者须自行建立基线并验证证据。

## LANTERN 独立检索

```sh
ROOT="$(mktemp -d)"
chmod 700 "$ROOT"
cp -R examples/starter/. "$ROOT/"
python memory_sync/write_event.py --root "$ROOT" --candidate examples/synthetic-event.json
RUN="$(mktemp -d)"
chmod 700 "$RUN"
echo "$RUN"
node argent/lantern/adapters/standalone/recall-service.mjs --sandbox \
  --repo-root "$ROOT" --runtime-root "$RUN"
```

另开终端，将路径替换为上一步打印的目录：

```sh
printf '%s\n' '{"query":"orchid","limit":5}' | nc -U /path/to/runtime/recall.sock
```

索引是派生缓存，不是原始来源。候选必须经宿主授权、回源核验后才能进入模型。可选语义检索需要自行配置向量文件和本地嵌入服务；两个参数须同时提供。不要把本地 socket 暴露为无认证网络接口。

## WEAVE 同步

使用独立的受控数据仓库或本地裸 Git 仓库进行试验。数据根与目标仓库的 ATLAS 布局标记必须一致。公开源码仓库不应作为个人资料的同步目的地。

```sh
python memory_sync/write_event.py --root "$DATA_ROOT" --candidate "$CANDIDATE"
python memory_sync/merge.py --root "$DATA_ROOT"
python memory_sync/sync.py --root "$DATA_ROOT" --remote "$PRIVATE_REMOTE" --branch main
python memory_sync/incremental_sync.py --root "$DATA_ROOT" --ref HEAD
```

依次完成本地事件写入、派生索引、显式 Git 传输、增量任务计划。只有宿主实际完成任务后才使用 `--ack --completed` 更新对应游标。无默认远端、无自动安装服务。

## BEACON 本地 API

```sh
RELAY_ROOT="$(mktemp -d)"
chmod 700 "$RELAY_ROOT"
echo "$RELAY_ROOT"
ARGENT_RELAY_ROOT="$RELAY_ROOT" RELAY_AUTO_MIGRATE=1 node argent/beacon/adapters/node-host/relay-host.mjs
```

初次启动生成本地凭据，服务仅监听 127.0.0.1。另开终端设置同一个 RELAY_ROOT，读取本地凭据（不要分享）：

```sh
TOKEN="$(python -c 'import json,sys; print(json.load(open(sys.argv[1]))["operator"])' "$RELAY_ROOT/tokens.json")"
curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3100/relay/v1/health
curl -fsS -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"合成测试任务","owner":"operator","priority":"P2"}' \
  http://127.0.0.1:3100/relay/v1/todo/create
```

operator 凭据具管理权限；请勿交给普通执行器。当前公开 Relay 不包含生产消费者、语音服务、脚本执行或自动 Git 导出。浏览器访问 http://127.0.0.1:3100/ui 可打开中文管理台，手动输入本地凭据后查看待办、创建任务、发送告知和读取未完成投递；断开后清除页面数据。完整管理能力仍通过 API 提供。

## 本地 MCP 和模型

参阅 [宿主接入指南](HOST_INTEGRATION.md)。本地 stdio MCP 需明确选择可信客户端及可访问的独立数据目录；默认不授权读取内容。模型示例仅使用虚构资料，不能替代生产身份认证或私密数据访问控制。
