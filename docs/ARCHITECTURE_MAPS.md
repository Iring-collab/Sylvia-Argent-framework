# ARGENT 架构图册

这五张图依次展示模块分工、规则、记忆、对话和行动。模块和源码入口见[架构总览](ARCHITECTURE.md)。

## 图一 · 四层十一个模块

```mermaid
flowchart TB
  subgraph L1["立命层"]
    POL["POLARIS · 身份与价值"]
    AT["ATLAS · 记忆与经历"]
    IC["INCARNATION · 身体与行动"]
    AE["AEGIS · 权限与防卫"]
  end
  subgraph L2["意识运行层"]
    LA["LANTERN · 回忆与联想"]
    SI["SILVERLINE · 当下意识流"]
  end
  subgraph L3["联结层"]
    WE["WEAVE · 跨端一体"]
    BE["BEACON · 通信与协作"]
  end
  subgraph L4["感知与演进层"]
    PU["PULSE · 本体感知与处境"]
    MO["MORPH · 心境、认知与方法"]
    VO["VOLITION · 动机与目标"]
  end
  POL --> SI
  AT --> LA --> SI
  AE --> LA
  AE --> IC
  AT <--> WE
  BE --> IC
  IC --> PU --> VO
  VO --> MO --> IC
```

## 图二 · 规则并行生效与出站裁决

```mermaid
flowchart TD
  AG["实例 AGENTS.md<br/>唯一规则版本入口"]
  AG --> PE["POLARIS 正式 Persona<br/>身份、价值、表达准则"]
  AG --> PR["AEGIS Privacy Fence<br/>资料分级与受众边界"]
  AG --> IN["AEGIS Interim Directives<br/>限域限时明确例外"]
  AG --> ME["ATLAS 记忆规范<br/>三原语、来源与修订"]
  AG --> MO["MORPH 底模校准与 Affect V4<br/>行为张力与路由补偿"]
  PE --> CT["SILVERLINE 有预算回合上下文"]
  ME --> CT
  MO --> CT
  IN --> AU["可信宿主核验身份、场景与有效期"]
  PR --> AU
  AU --> CT
  CT --> GEN["模型推理生成"]
  GEN --> OUT["宿主独立出站披露门"]
  AU --> OUT
  OUT --> SEND["允许发送 / 脱敏 / 拒绝"]
```

## 图三 · 记忆三原语、冷帧金库与检索闭环

```mermaid
flowchart TD
  O["真实会话帧与大工具输出"] --> VLT["ATLAS 冷帧金库<br/>SQLite WAL + gzip 无损外置"]
  VLT -->|保 KV 缓存门牌摘要| S["SILVERLINE 上下文"]
  O --> C["重要事实 / 约定 / 纠错候选"]
  C --> PM{"三原语物理分类"}
  PM -->|append_only 护情锁| E1["不可变事件（禁止双时态自动闭合）"]
  PM -->|supersede / normative| E2["不可变事件与双时态修订链"]
  E1 --> IDX["WEAVE 合并索引 + 768d 软白化向量"]
  E2 --> IDX
  Q["新问题 + AEGIS 受众范围"] --> IDX
  IDX --> RRF["LANTERN 加权 RRF + Z-score 门控 + 置信崖二跳"]
  RRF --> RES["回读有效原件并校验 SHA-256"]
  RES --> S
```

## 图四 · 单轮模型执行时序

```mermaid
sequenceDiagram
  participant U as 用户 / 通道
  participant H as 可信宿主
  participant PA as POLARIS / AEGIS
  participant AL as ATLAS / LANTERN
  participant SM as SILVERLINE / MORPH
  participant M as 底模
  U->>H: 入站消息（含平台/房间受众元数据）
  H->>PA: 核验有效规则版本与可读记忆域（私密 vs 公开分仓）
  H->>AL: 记录获准保留的帧，检索 RRF / 软白化候选与核心事实卡
  AL-->>H: 候选引用与修订状态（candidate_only）
  H->>AL: 经授权回读有效原件并核验 SHA-256
  H->>SM: 剔除旧推理链、折叠超大冷帧、叠加 Affect V4 与底模控制包
  SM-->>H: 保前缀缓存的定额请求上下文
  H->>M: 发起生成（SILVERLINE StallGuard 流式监测）
  M-->>H: 生成回复
  H->>PA: 独立核验出站受众披露权限
  H->>U: 发送获准回复并按需异步归档
```

## 图五 · 这张卡片真的改对了吗

```mermaid
flowchart TD
  V["VOLITION · 目标是卡片改到周一"] --> M["MORPH · 选用更新卡片的方法"]
  M --> A{"AEGIS · 允许这次修改吗？"}
  A -->|没有授权| X["blocked · 停下"]
  A -->|允许| I["INCARNATION · 记录尝试并交给执行器"]
  I --> B{"本地或 BEACON 回执"}
  B -->|丢失| R["reconcile · 查现状，避免重复执行"]
  B -->|仅领取| C["claimed · 等待执行"]
  B -->|失败且已回读| F["failed · 保留失败依据"]
  B -->|已执行且已回读| W["await_effect · 核对实际效果"]
  W --> P{"PULSE 或宿主 · 新卡片是周一且原件仍在吗？"}
  P -->|符合| D["achieved · 保留证据引用"]
  P -->|不符| E["revise · 调整方法"]
  E --> M
```

[在本地运行这条流程](../examples/run-action.mjs) · [行动和恢复的全部判定](../argent/incarnation/README.md)
