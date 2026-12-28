# LANTERN · 引灯（记忆检索与主动联想）

负责各向同性软白化几何中轴、跨源加权 RRF 融合、无量纲 Z-score / OOV 门控、零词表置信崖联想二跳、三源可验证引用与常驻核心事实卡，并收录两套 MIT 宿主级主动记忆扩展。

## 目录入口

- `core/isotropy_frame.py` & `core/isotropy-frame.mjs`：768d 嵌入向量自适应 PCA 软白化中轴（消除窄圆锥各向异性坍缩）与分布内 Z-score 计算。
- `core/hybrid_rrf.py`：跨源加权 RRF 融合、双时态废止链压制（豁免 `append_only` 记忆）与 CRAG 置信度门控。
- `core/associative_2hop.py` & `core/associative-2hop.mjs`：零意图词表概率置信崖联想二跳（锁定 Hop-1 Top-5 不下挤，自动提取低 DF 稀缺桥接词扩展 #6..#20）与快慢双档三原语熔断编排。
- `core/reranker_client.py`、`core/recall_enrichment.py`、`core/citation_metadata.py`、`core/core_facts.py`：头尾双段 ONNX 精排客户端、时间感知一跳增强、三源引用核验（拒绝无源猜测）与冷启动核心事实卡（严格区分 `private_owner` 与 `shared_non_sensitive`）。
- `adapters/node-sqlite/` & `adapters/standalone/`：基于内置 `node:sqlite` 与本地 Unix Socket 的独立召回守护服务。
- `extensions/dejavu/`（MIT）：**既视感 3.0（DejaVu）** 认识卡常驻召回与 Arm-and-Fire 新会话一次性接续插件。
- `extensions/echo-hmm/`（MIT）：**ECHO 图记忆 v2 与会话级 HMM** 隐状态驻留/转移追踪及 Top-1 推理链主动推送引擎。

## 如何避免旧安排覆盖更正

先按权限过滤来源，再从相关原件构建修订链。[修订筛选](core/effective-revision-gate.cjs) 的 `gateCandidates` 接收已有候选和完整的相关记录。需要追溯时显式启用 `includeHistory`。分叉、环路和找不到的修订目标会报错，不能用分数决定事实。

[原件和覆盖核对](core/recall-board-guards.mjs) 提供字节核对和查询覆盖过滤。[联想引擎](core/lantern-resonance.mjs) 提供可选的二跳排序路径。[Rust / Wasm 证据库](evidence-rs/README.md) 说明如何在本地构建、在来源约束内组装内容并保留引用。
