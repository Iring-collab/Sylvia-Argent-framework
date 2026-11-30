# ARGENT 架构图册

图示描述逻辑职责和数据流，不是对某个现役生产实例的部署拓扑或运行证明。九个模块可按需组合。

## 图一 · 全景

```mermaid
flowchart TB
  subgraph DATA["独立受控权威数据根"]
    G["正式人格 · 隐私 · 临时规则"]
    E["原始证据 · 不可变事件"]
    V["Episodes · 长短期 · 工作视图"]
    E --> V
  end
  subgraph CORE["ARGENT 领域核心"]
    P["POLARIS<br/>治理"]
    A["AEGIS<br/>授权"]
    T["ATLAS<br/>来源与记忆"]
    W["WEAVE<br/>同步"]
    L["LANTERN<br/>检索"]
    S["SILVERLINE<br/>连续性"]
    M["MORPH<br/>演化"]
    R["PULSE<br/>观察"]
    B["BEACON<br/>协作"]
  end
  G --> P
  G --> A
  E --> T
  V --> L
  T --> L
  T <--> W
  T --> M
  L --> S
  P --> S
  A --> S
  M --> S
  S --> H["可信宿主<br/>会话 · 工具 · 模型路由"]
  A --> H
  H --> T
  H <--> B
  H --> R
  H <--> X["可替换模型与通道"]
  W <--> Q["授权的远端与其他宿主"]
```

数据根不是运行进程；领域模块不是模型厂商；宿主提供真实权限及执行能力。PULSE 观测不自动授予操作权限，BEACON 投递不代替实际执行。

## 图二 · 规则如何生效

```mermaid
flowchart TD
  AG["实例 AGENTS<br/>明确版本与入口"]
  AG --> PE["正式 Persona<br/>身份、表达、稳定原则"]
  AG --> PR["Privacy Fence<br/>资料及受众边界"]
  AG --> IN["Interim Directives<br/>限域限时例外"]
  AG --> ME["记忆规范<br/>来源、记录、修订"]
  AG --> MO["底模策略<br/>已核实模型时选择"]
  PE --> CT["经核验的回合上下文"]
  ME --> CT
  MO --> CT
  IN --> AU["可信宿主验证适用域、时间及授权"]
  PR --> AU
  AU --> CT
  CT --> GEN["模型生成"]
  GEN --> OUT["独立输出授权"]
  AU --> OUT
  OUT --> SEND["允许发布或拒绝"]
```

这里没有一条把所有规则线性排序的万能优先级；不同适用域独立生效，内部文字不能赋予宿主不存在的权限。

## 图三 · 记忆的写入、修订与查询

```mermaid
flowchart TD
  O["实际消息、工具结果"] --> C["候选事实及来源"]
  C --> D{"值得保存且获授权？"}
  D -->|否| Z["不生成正式事件"]
  D -->|是| E["不可变事件 e1"]
  F["明确更正"] --> N["新事件 e2"]
  N -->|supersedes| E
  E --> I["派生索引及有效版本"]
  N --> I
  E --> V["可修订视图"]
  N --> V
  Q["新问题及已授权查询范围"] --> I
  I --> R["候选 ID"]
  R --> G["授权回源、核验 SHA 与修订"]
  G --> S["按预算装配"]
  S --> H["回答并独立核验输出"]
```

e1 的状态变化由派生索引表达，不能为更新状态而覆写旧事件字节。真实授权删除等依法另行处理。

## 图四 · 一轮模型执行

```mermaid
sequenceDiagram
  participant U as 用户与通道
  participant H as 可信宿主
  participant P as POLARIS / AEGIS
  participant T as ATLAS / LANTERN
  participant S as SILVERLINE / MORPH
  participant M as 模型
  U->>H: 新消息
  H->>P: 核验有效规则与读取范围
  H->>T: 保存实际来源，按需查候选
  T-->>H: 候选与来源证据
  H->>T: 获授权后回读有效原件
  H->>S: 相关规则、历史及模型路由
  S-->>H: 有预算的上下文及可选控制包
  H->>M: 经授权的生成请求
  M-->>H: 实际生成文本
  H->>P: 独立判定输出权限
  alt 允许
    H->>U: 发送获准回复
    H->>T: 记录实际结果及重要事件
  else 不允许
    H-->>U: 安全拒绝或经公开上下文重新生成
  end
```

PULSE 可观察这些实际执行边界；BEACON 可在宿主授权下协调任务；WEAVE 可传输已保存的事件。它们不是每轮强制调用的固定链条。

## 图五 · 跨宿主的证据水位

```mermaid
flowchart LR
  W["写入"] --> R["远端回读"]
  R --> L["另一端接收"]
  L --> I["索引刷新"]
  I --> C["本轮实际装配"]
  C --> U["正确使用"]
```

每个箭头都需要该环节自己的证据。缺失某个环节时只能报告相应状态；不能用上一个成功状态替代下一环节。

返回 [构筑手册](CONSTRUCTION_MANUAL.md) 或 [源码架构](ARCHITECTURE.md)。
