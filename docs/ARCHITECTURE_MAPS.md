# ARGENT 架构图册（十模块版）

以下五张 Mermaid 图展示十模块的逻辑边界与关键数据流。它们描述领域契约，不绑定特定云厂商或单一宿主进程。

## 图一 · 十模块全景架构

```mermaid
flowchart TB
  subgraph DATA["独立受控权威数据根"]
    G["正式人格 · 隐私围栏 · 临时规则"]
    E["原始会话 · 不可变事件 · 冷帧金库"]
    V["剧集 · 长短期视图 · 公开平行分仓"]
    E --> V
  end
  subgraph CORE["ARGENT 十个领域子模块"]
    P["1. POLARIS 北辰<br/>人格选源"]
    A["2. AEGIS 守界<br/>隐私与受众门控"]
    T["3. ATLAS 星图<br/>存储与四支柱治理"]
    W["4. WEAVE 织网<br/>跨端增量同步"]
    L["5. LANTERN 引灯<br/>白化 RRF 与二跳召回"]
    S["6. SILVERLINE 银线<br/>保缓存上下文编排"]
    M["7. MORPH 演化<br/>五维心境与底模适配"]
    R["8. PULSE 脉搏<br/>时序审计与 L0/L1 自愈"]
    B["9. BEACON 信标<br/>Relay · Todo · Handoff"]
    VO["10. VOLITION 意志<br/>意向 · 门控 · 半自主 RSI"]
  end
  G --> P
  G --> A
  E <--> T
  V --> L
  T --> L
  T <--> W
  T --> M
  L --> S
  P --> S
  A --> S
  M --> S
  S --> H["可信宿主 Runtime<br/>会话 · 工具 · 模型路由 · 通道"]
  A --> H
  H --> T
  H <--> B
  H --> R
  R --> VO
  M --> VO
  VO -->|经表达门控与 AEGIS| B
  W <--> Q["授权私有远端与其他宿主"]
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
  H->>AL: 记录原始帧；检索 RRF / 软白化候选与核心事实卡
  AL-->>H: 候选引用与修订状态（candidate_only）
  H->>AL: 经授权回读有效原件并核验 SHA-256
  H->>SM: 剔除旧推理链、折叠超大冷帧、叠加 Affect V4 与底模控制包
  SM-->>H: 保前缀缓存的定额请求上下文
  H->>M: 发起生成（PULSE StallGuard 流式监测）
  M-->>H: 生成回复
  H->>PA: 独立核验出站受众披露权限
  H->>U: 发送获准回复并按需异步归档
```

## 图五 · PULSE × VOLITION 观测、门控与半自主演进闭环

```mermaid
flowchart LR
  P["PULSE 5m 时序采集<br/>5 态迟滞信号总线"] -->|L1 窄白名单故障| L1["L1 受控微修<br/>互斥锁 + 熔断 + T+1h/24h 回验"]
  P -->|L2 持续漂移 / 熔断升级| RSI["VOLITION RSI 队列"]
  RSI --> SBX["隔离 Git Worktree 沙盒<br/>L3 物理红线 + 五道测试门禁"]
  SBX -->|窄配置白名单| AUTO["L2-Auto 灰度与恶化秒级回滚"]
  SBX -->|核心源码改动| PR["L2-PR 提案包（等待人工审批）"]
  VOL["VOLITION 慢循环 / HPA 快循环"] --> GATE["跨端表达欲阈值门控<br/>MORPH 心境调制 + AEGIS 硬锁"]
  GATE -->|越过阈值且非静默窗| OUT["BEACON / 通道主动开口"]
  GATE -->|未过阈值或主动克制| BOX["「想了想算了」草稿箱<br/>语境重提唤醒 / 转入奇思阁"]
```
