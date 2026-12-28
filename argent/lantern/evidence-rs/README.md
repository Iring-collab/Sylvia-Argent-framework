# LANTERN · 证据投递内核

这个 Rust 库处理宿主提供的结构化候选。它不访问原始记忆库，不联网，也不负责鉴权。先用可信宿主核对受众、有效修订和来源原件。搜索分数再高，也不能代替这三项。

## 本地构建

从源码根运行。需要 Rust 稳定工具链、Cargo、Node.js 22.13+ 和 Bash。首次构建会按 [Cargo.lock](Cargo.lock) 下载依赖。

```sh
rustup target add wasm32-unknown-unknown
bash tools/test-native.sh
```

脚本同时构建这个库和 [二跳联想排序内核](../resonance-rs/resonance.rs)，也会运行 [常驻意图扩展](../../volition/extensions/always-on-intent/engine-rs/) 的 Rust 测试与 [Node 集成检查](../../../tools/check-wasm.mjs)。默认产物在本目录 `target/`，也可设置 `CARGO_TARGET_DIR`。公开仓库中只放源代码。

## 投递一条虚构记录

构建完成后，可在源码根执行以下命令。示例的授权与核验字段只适用于这个测试夹具。

```sh
node --input-type=module <<'JS'
import {readFileSync} from 'node:fs';
import {createMemoryEvidence, packEvidence} from './argent/lantern/core/evidence-wasm.mjs';
const out = process.env.CARGO_TARGET_DIR || 'argent/lantern/evidence-rs/target';
const file = out + '/wasm32-unknown-unknown/release/argent_memory_evidence.wasm';
const run = createMemoryEvidence(new WebAssembly.Module(readFileSync(file)));
const items = [{
  ptr: 'events:demo-meeting-v2', text: '演示改到周一。', scope: 'private',
  authorized: true, verified: true, sourceLimits: ['hintOnly'],
}];
const result = packEvidence(run, {items, mode: 'full', privateAudience: true});
console.log(result.block);
JS
```

预期只出现引用，不会输出“演示改到周一”。来源限定为 `hintOnly`，请求 `full` 也不能扩大权限。去掉 `verified`、去掉 `authorized` 或使用默认 `mode: 'none'` 时，不会投递这条内容。

## 接口

[Node 适配器](../core/evidence-wasm.mjs) 复用已编译模块，每次调用创建独立实例。它拒绝带外部导入的模块，限制单次 JSON 请求和响应各 4 MiB。只加载自己核验过的构建产物。`packEvidence` 每批最多 512 条，返回的 `slot` 仍指向过滤前的输入位置。

| 操作 | 用途 |
|---|---|
| `route`、`pack` | 选择召回路径，按受众、来源限制与篇幅组装 |
| `plan`、`confirm`、`feedback` | 制定投递计划，按实际结果确认并记录反馈 |
| `checkpoint`、`seal`、`restore` | 建立、封存与核对投递状态 |
| `quote`、`attribute` | 引文核对与来源归属 |
| `decisions`、`choice`、`inquiries` | 条件判断、选择和需要澄清的事项 |

调用格式及异常分支见 [分派入口](src/lib.rs) 和 [测试夹具](tests/)。排序内核以 `createRankPlanner` 显式传入，不自动启用。
