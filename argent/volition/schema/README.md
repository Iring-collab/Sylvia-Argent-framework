# VOLITION V0.1-R2 · 生活状态与反馈契约

状态：远端核心候选，2026-12-02；可执行权威 `../core/state.mjs`，活动上下文 `../core/context.mjs`。schemaVersion=2 与未部署 R1 不兼容，旧快照拒绝读取，不静默迁移。

- 自主意向：id、revision、theme、reason、sources、status=open/dormant/released、wait（可为空，或 time/at、event/ref）、consumedWaitRevision、continuationRef、createdAt、updatedAt。来源必须由宿主核实且获授权；不把用户任务重新标记为自主兴趣。
- 机会：稳定 id、kind=idle/time/event/observation/result、sourceRef、observedAt、expiresAt、intentionId（可空）/intentionRevision、acceptedAt、pauseEpoch、nativeRef。admitOpportunity 只接纳一次；mayBegin 是时效/版本检查，不是派发或授权，不能代替真实宿主幂等接收。linkNative 绑定实际活动唯一引用（非仅会话 ID）。到期后保留真实晚到反馈，不据超时推断外部失败。
- 反馈：id、opportunityId、outcome=rest/reflection/performed/failed/unknown、evidenceRef、observedAt、nativeRef、methodUse（可空）。外部行动必须关联宿主实际证据。host adapter 验证证据、来源及接收人；核心不能凭字符串证明真实。unknown 不重发。维护观察来自 PULSE/真实组件，按 incidentRef/revision 选择最新未被自动处理的开放观察；不另存故障账本。
- 方法试验：id、scope、baselineRef、candidateRef、evaluation、baselineEvidenceId、revision、status=trial/adopted/withdrawn、resultEvidenceId。基线需有真实使用证据；后续真实使用证据包含 scope、usedRef、proofRef、method id/revision（初始基线可无 id/revision）。activeMethods 每 scope 选最新策略，撤回返回 baselineRef；宿主必须实际消费方法，而非注入自述。scope 不得修改权限或正式规则。
- 状态与跨端：schemaVersion/revision/ownerEpoch/pauseEpoch/paused。宿主单写，使用 CAS；受众投影由 canRead 提供真实授权，只发允许的摘要。机会、反馈、意向和方法引用采用有界数组；compactArchived 仅在宿主证实已有归档和真实执行者完成对账后移除过期/已结机会等，保留仍被方法引用的证据及已消费等待代次。当前接口不会自行调用 ATLAS/WEAVE，也不声称实际跨端同步。
- 受信输入由真实宿主负责验证。applyIntention 的来源目录、机会、linkNative、recordFeedback、方法范围、控制、归档和可见性均不是模型可自行声明的权限。模型只提交获授权的生活意向/策略候选；暂停等控制由既有认证入口执行。所有时间为 UTC epoch ms。

自然活动可以不建意向、不产生制品、不分享。真实模型、工具、工作阶段、费用、执行取消及调度由原宿主/ARGENT 现役所有者负责。当前核心没有独立执行器、工具总线或费用账本。真实接线仍待后续宿主阶段。
