// repo/argent/pulse/core/signal-engine.mjs
// PULSE Phase 3 · 5-State Signal State Machine & Dual-Channel (Incident + Drift) Evaluator.
// States: normal -> pending_confirm -> firing -> cooldown -> resolved
// Enforces:
//   - Separate observation windows: fast Incident (minutes / 2 sweeps) vs slow Drift (hours)
//   - Cold-start baseline guard: Drift rules strictly stay in `observing_baseline` until sufficient history exists
//   - Hysteresis clear thresholds to eliminate boundary flapping
//   - Zero false positives on idle_on_demand services or non-headless Relay scopes (production/session)
// Zero third-party dependencies.

export const SIGNAL_STATES = Object.freeze([
  'normal',
  'observing_baseline',
  'pending_confirm',
  'firing',
  'cooldown',
  'resolved',
]);

const HOUR_MS = 3600_000;

export const DEFAULT_SIGNAL_RULES = Object.freeze([
  // ── Fast Incident Rules (minute-scale confirmation) ──────────────────────
  {
    id: 'inc:core_service_down',
    channel: 'incident',
    subsystem: 'PULSE',
    severity: 'crit',
    confirmCount: 1,
    cooldownMs: 30 * 60_000,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: '核心常驻服务或主通道停摆',
    evaluate: (ctx) => {
      const coreIds = new Set([
        'argent-host.service', 'argent-memory-mcp.service',
        'argent-lantern.service', 'argent-beacon.service',
        'argent-workers.service', 'caddy.service',
        'argent-entry-gate.service', 'recall.sock',
      ]);
      const down = [];
      for (const s of ctx.subsystems) {
        for (const c of (s.components || [])) {
          if (coreIds.has(c.id) && c.health === 'down') {
            down.push({ subsystem: s.id, component: c.id, name: c.name || c.id });
          }
        }
      }
      if (!down.length) return { breached: false, cleared: true, value: 0 };
      const first = down[0];
      return {
        breached: true,
        cleared: false,
        subsystem: first.subsystem,
        component: first.component,
        value: down.length,
        title: `核心服务停摆：${down.map((d) => d.name).join('、')}`,
        impact: '核心主链路受影响，需立即排查（严禁 L1 自动重启五大核心服务，仅执行 L0 现场取证与告警）。',
        evidenceRef: `component:${first.subsystem}:${first.component}`,
      };
    },
  },
  {
    id: 'inc:stalled_worker',
    channel: 'incident',
    subsystem: 'WEAVE',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 2 * HOUR_MS,
    recommendedLevel: 'L1',
    recommendedAction: 'restart_stalled_worker',
    title: '受管子 Worker 停摆或心跳超时',
    evaluate: (ctx) => {
      const bad = [];
      for (const s of ctx.subsystems) {
        for (const c of (s.components || [])) {
          if (c.kind === 'worker' && (c.health === 'down' || (c.health === 'behind' && c.ageSeconds > 600))) {
            bad.push({ subsystem: s.id, component: c.id, name: c.name || c.id, state: c.state, ageSeconds: c.ageSeconds });
          }
        }
      }
      if (!bad.length) return { breached: false, cleared: true, value: 0 };
      const first = bad[0];
      return {
        breached: true,
        cleared: false,
        subsystem: first.subsystem,
        component: first.component,
        value: bad.length,
        title: `受管 Worker 异常：${first.name} (${first.state})`,
        impact: '对应后台同步/采集/桥接任务暂停，连续 2 轮确认后可触发 L1 优雅重拉。',
        evidenceRef: `worker:${first.component}`,
        meta: { workerId: first.component, allBad: bad.map((b) => b.component) },
      };
    },
  },
  {
    id: 'inc:semantic_lag_stuck',
    channel: 'incident',
    subsystem: 'LANTERN',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 2 * HOUR_MS,
    recommendedLevel: 'L1',
    recommendedAction: 'trigger_embedding_rebuild',
    title: 'LANTERN 语义向量缺口持续未收敛',
    evaluate: (ctx) => {
      const missing = ctx.metricVal('LANTERN', 'semantic_approx_missing');
      const ageMin = ctx.metricVal('LANTERN', 'semantic_age_min');
      if (missing === null) return { breached: false, cleared: true, value: null };
      const breached = missing >= 10 && (ageMin === null || ageMin >= 30);
      const cleared = missing <= 5;
      return {
        breached,
        cleared,
        subsystem: 'LANTERN',
        component: 'embedding-rebuild.timer',
        value: missing,
        title: `语义向量滞后 ${missing} 条（距上次构建 ${ageMin ?? '?'} 分钟）`,
        impact: '新增事件暂走 BM25 词法检索；满足机器资源闸门时可由 L1 触发低优增量向量构建。',
        evidenceRef: 'metric:LANTERN:semantic_approx_missing',
        meta: { missing, ageMin },
      };
    },
  },
  {
    id: 'inc:weave_index_stale',
    channel: 'incident',
    subsystem: 'WEAVE',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 2 * HOUR_MS,
    recommendedLevel: 'L1',
    recommendedAction: 'trigger_session_index',
    title: '合并/会话索引标记待重建或刷新滞后',
    evaluate: (ctx) => {
      const stale = ctx.metricRaw('WEAVE', 'index_stale') === true;
      const ageSec = ctx.metricVal('WEAVE', 'index_age_sec');
      const breached = stale && (ageSec === null || ageSec >= 1800);
      const cleared = !stale;
      return {
        breached,
        cleared,
        subsystem: 'WEAVE',
        component: 'weave-merged-index',
        value: ageSec ?? (stale ? 1 : 0),
        title: `索引持续处于 STALE 状态（${ageSec != null ? Math.round(ageSec / 60) + ' 分钟' : '未知时长'}）`,
        impact: '新事件可能尚未进入合并检索索引，可由 L1 触发索引刷新。',
        evidenceRef: 'metric:WEAVE:index_stale',
      };
    },
  },
  {
    id: 'inc:relay_headless_stuck',
    channel: 'incident',
    subsystem: 'BEACON',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: HOUR_MS,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: 'Relay 自动消费队列（headless）积压滞留',
    evaluate: (ctx) => {
      // Only watch actionable headless/legacy pending; exclude production & session scopes!
      const ageSec = ctx.metricVal('BEACON', 'relay_oldest_pending_headless_sec');
      const cnt = ctx.metricVal('BEACON', 'relay_pending_headless') ?? 0;
      if (ageSec === null || cnt <= 0) return { breached: false, cleared: true, value: 0 };
      const breached = ageSec >= 900; // 15 min
      const cleared = ageSec < 300;
      return {
        breached,
        cleared,
        subsystem: 'BEACON',
        component: 'relay-consumer',
        value: ageSec,
        severity: ageSec >= 3600 ? 'warn' : 'info',
        title: `Relay 自动队列 ${cnt} 条 pending 已滞留 ${Math.round(ageSec / 60)} 分钟`,
        impact: '仅统计应由常驻 consumer 自动处理的 headless/legacy 投递（已排除 session/production 人工待阅消息）。',
        evidenceRef: 'metric:BEACON:relay_oldest_pending_headless_sec',
        meta: { pendingHeadless: cnt, ageSec },
      };
    },
  },
  {
    id: 'inc:host_disk_high',
    channel: 'incident',
    subsystem: 'PULSE',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 3 * HOUR_MS,
    recommendedLevel: 'L1',
    recommendedAction: 'trigger_atlas_governance_safe',
    title: '主机根磁盘使用率偏高',
    evaluate: (ctx) => {
      const pct = ctx.host?.diskUsedPct ?? null;
      if (pct === null) return { breached: false, cleared: true, value: null };
      const crit = pct >= 90;
      const breached = pct >= 80;
      const cleared = pct <= 76; // Hysteresis: 4pp clear band
      return {
        breached,
        cleared,
        subsystem: 'PULSE',
        component: 'host-disk',
        value: pct,
        severity: crit ? 'crit' : 'warn',
        overrideConfirmCount: crit ? 1 : undefined,
        title: `主机磁盘使用率达 ${pct}%（剩余 ${ctx.host?.diskFreeGB ?? '?'} GB）`,
        impact: '磁盘持续吃紧可能影响 SQLite 写入与会话归档；可先由 L1 运行 ATLAS 安全压实（frames,indexes）释放空间。',
        evidenceRef: 'metric:HOST:disk_used_pct',
      };
    },
  },
  {
    id: 'inc:host_mem_high',
    channel: 'incident',
    subsystem: 'PULSE',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: HOUR_MS,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: '主机内存使用率持续偏高',
    evaluate: (ctx) => {
      const pct = ctx.host?.memUsedPct ?? null;
      if (pct === null) return { breached: false, cleared: true, value: null };
      return {
        breached: pct >= 85,
        cleared: pct <= 80, // Hysteresis
        subsystem: 'PULSE',
        component: 'host-memory',
        value: pct,
        title: `主机内存使用率达 ${pct}%（可用 ${ctx.host?.memAvailMB ?? '?'} MB）`,
        impact: '高内存压力可能引发 Swap 抖动或 cgroup 限流，触发 L0 采集内存大户与日志诊断。',
        evidenceRef: 'metric:HOST:mem_used_pct',
      };
    },
  },
  {
    id: 'inc:telemetry_wal_large',
    channel: 'incident',
    subsystem: 'PULSE',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 2 * HOUR_MS,
    recommendedLevel: 'L1',
    recommendedAction: 'checkpoint_telemetry_wal',
    title: 'PULSE 时序库 WAL 体积超阈值',
    evaluate: (ctx) => {
      const walMB = ctx.telemetry?.walMB ?? null;
      if (walMB === null) return { breached: false, cleared: true, value: null };
      return {
        breached: walMB >= 16,
        cleared: walMB <= 8,
        subsystem: 'PULSE',
        component: 'pulse-telemetry-sqlite',
        value: walMB,
        title: `PULSE 时序库 WAL 达 ${walMB} MB`,
        impact: 'WAL 长期未收拢会拖慢读取与占用磁盘，可由 L1 执行非阻塞 PASSIVE checkpoint。',
        evidenceRef: 'artifact:pulse-telemetry.sqlite-wal',
      };
    },
  },
  {
    id: 'inc:weave_sync_stale',
    channel: 'incident',
    subsystem: 'WEAVE',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 2 * HOUR_MS,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: 'WEAVE 跨端同步静默停滞或跳脏过多',
    evaluate: (ctx) => {
      const fetchAge = ctx.metricVal('WEAVE', 'sync_fetch_age_sec');
      const dirty = ctx.metricVal('WEAVE', 'skipped_dirty_files') ?? 0;
      const breached = (fetchAge !== null && fetchAge > 1800) || dirty > 25;
      const cleared = (fetchAge === null || fetchAge <= 900) && dirty <= 15;
      return {
        breached,
        cleared,
        subsystem: 'WEAVE',
        component: 'sync-worker',
        value: fetchAge ?? dirty,
        title: fetchAge > 1800
          ? `Git 远端同步已停滞 ${Math.round(fetchAge / 60)} 分钟`
          : `同步跳过脏文件达 ${dirty} 个`,
        impact: '跨端记忆同步静默停滞比服务宕机更隐蔽，触发 L0 查 sync-worker 日志。',
        evidenceRef: 'metric:WEAVE:sync_fetch_age_sec',
      };
    },
  },
  {
    id: 'inc:volition_dual_beat_issue',
    channel: 'incident',
    subsystem: 'VOLITION',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 3 * HOUR_MS,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: 'VOLITION 双节拍异常或停摆',
    evaluate: (ctx) => {
      const r2H = ctx.metricVal('VOLITION', 'r2_freshness_hours');
      const aoiErr = ctx.metricVal('VOLITION', 'aoi_audit_errors') ?? 0;
      const breached = (r2H !== null && r2H > 36) || aoiErr > 0;
      const cleared = (r2H === null || r2H <= 24) && aoiErr === 0;
      return {
        breached,
        cleared,
        subsystem: 'VOLITION',
        component: aoiErr > 0 ? 'volition-always-on-intent' : 'volition-r2-slowloop',
        value: aoiErr > 0 ? aoiErr : (r2H ?? 0),
        title: aoiErr > 0 ? 'AOI 快循环 SM-C 审计报错' : `VOLITION R2 慢循环已 ${r2H}h 未运行`,
        impact: '自主意向双节拍出现停滞或审计失败，触发 L0 只读诊断卡。',
        evidenceRef: 'metric:VOLITION:r2_freshness_hours',
      };
    },
  },
  {
    id: 'inc:morph_affect_stale',
    channel: 'incident',
    subsystem: 'MORPH',
    severity: 'warn',
    confirmCount: 2,
    cooldownMs: 2 * HOUR_MS,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: 'MORPH Affect V2 心境投影更新停滞',
    evaluate: (ctx) => {
      const age = ctx.metricVal('MORPH', 'affect_age_sec');
      if (age === null) return { breached: false, cleared: true, value: null };
      return {
        breached: age > 3600,
        cleared: age <= 1800,
        subsystem: 'MORPH',
        component: 'morph-affect',
        value: age,
        title: `心境投影已 ${Math.round(age / 60)} 分钟未刷新`,
        impact: '心境状态仅按时间衰减、不再响应新事件，触发 L0 查 morph-affect 日志。',
        evidenceRef: 'metric:MORPH:affect_age_sec',
      };
    },
  },

  // ── Slow Drift Rules (baseline-gated + hour-scale confirmation) ──────────
  {
    id: 'drift:kv_cache_degradation',
    channel: 'drift',
    subsystem: 'SILVERLINE',
    severity: 'warn',
    minBaselineHours: 24,
    confirmHours: 2,
    cooldownMs: 12 * HOUR_MS,
    recommendedLevel: 'L2',
    recommendedAction: null,
    title: 'KV Cache 命中率持续退化',
    evaluate: (ctx) => {
      const reqs = ctx.metricVal('MORPH', 'llm_requests_24h') ?? 0;
      const cur = ctx.metricVal('SILVERLINE', 'kv_cache_hit_pct_24h');
      const base7d = ctx.baselineAvg('SILVERLINE', 'kv_cache_hit_pct_24h');
      if (cur === null || reqs < 20) return { breached: false, cleared: true, value: cur };
      const dropVsBase = base7d !== null ? (base7d - cur) : 0;
      const breached = cur < 45 || (base7d !== null && dropVsBase >= 15);
      const cleared = cur >= 55 && (base7d === null || dropVsBase <= 8);
      return {
        breached,
        cleared,
        subsystem: 'SILVERLINE',
        component: 'silverline-runtime-hook',
        value: cur,
        title: `24h KV Cache 命中率降至 ${cur}%${base7d != null ? `（基线 ${base7d.toFixed(1)}%）` : ''}`,
        impact: '前缀缓存命中显著滑坡会直接推高上下文费用，建议 L0 排查 cacheDrop 根因并进入 L2 优化提案。',
        evidenceRef: 'metric:SILVERLINE:kv_cache_hit_pct_24h',
        meta: { current: cur, baseline: base7d, reqs },
      };
    },
  },
  {
    id: 'drift:loop_stall_surge',
    channel: 'drift',
    subsystem: 'SILVERLINE',
    severity: 'warn',
    minBaselineHours: 6,
    confirmHours: 1,
    cooldownMs: 6 * HOUR_MS,
    recommendedLevel: 'L0',
    recommendedAction: null,
    title: 'argent-host 主循环卡顿率较近 6h 显著抬升',
    evaluate: (ctx) => {
      const cur1h = ctx.metricVal('SILVERLINE', 'loop_stalls_1h');
      const prev6hAvg = ctx.metricVal('SILVERLINE', 'loop_stalls_prev6h_avg');
      const p95 = ctx.metricVal('SILVERLINE', 'loop_stall_p95_1h_ms');
      if (cur1h === null) return { breached: false, cleared: true, value: null };
      const ratio = prev6hAvg && prev6hAvg >= 2 ? (cur1h / prev6hAvg) : 0;
      const breached = (cur1h >= 20 && ratio >= 2.5) || (p95 !== null && p95 >= 3000 && cur1h >= 5);
      const cleared = cur1h <= 10 && (p95 === null || p95 < 1500);
      return {
        breached,
        cleared,
        subsystem: 'SILVERLINE',
        component: 'argent-host.service',
        value: p95 ?? cur1h,
        title: `近 1h 主循环卡顿 ${cur1h} 次（6h 均 ${prev6hAvg ?? '—'} 次 · P95 ${p95 ?? '—'} ms）`,
        impact: '按 1h 变化率与 P95 判定（避开单次历史尖刺误报）；只触发 L0 现场取证，绝不自动重启主宿主。',
        evidenceRef: 'metric:SILVERLINE:loop_stalls_1h',
        meta: { cur1h, prev6hAvg, p95 },
      };
    },
  },
  {
    id: 'drift:sessions_bloat_7d',
    channel: 'drift',
    subsystem: 'ATLAS',
    severity: 'warn',
    minBaselineHours: 72,
    confirmHours: 4,
    cooldownMs: 24 * HOUR_MS,
    recommendedLevel: 'L1',
    recommendedAction: 'trigger_atlas_governance_safe',
    title: '热会话总盘体积周增长超 200 MB',
    evaluate: (ctx) => {
      const cur = ctx.metricVal('ATLAS', 'sessions_total_mb');
      const delta7d = ctx.baselineDelta('ATLAS', 'sessions_total_mb');
      if (cur === null || delta7d === null) return { breached: false, cleared: true, value: cur };
      return {
        breached: delta7d > 200,
        cleared: delta7d <= 120,
        subsystem: 'ATLAS',
        component: 'atlas-governance-engine',
        value: delta7d,
        title: `热会话总盘近窗口净增 +${delta7d.toFixed(1)} MB（当前 ${cur} MB）`,
        impact: '冷帧外置可能滞后或存在大会话爆发，可由 L1 运行安全压实并在 L2 复盘阈值。',
        evidenceRef: 'metric:ATLAS:sessions_total_mb',
      };
    },
  },
  {
    id: 'drift:llm_routing_degradation',
    channel: 'drift',
    subsystem: 'MORPH',
    severity: 'warn',
    minBaselineHours: 24,
    confirmHours: 2,
    cooldownMs: 6 * HOUR_MS,
    recommendedLevel: 'L2',
    recommendedAction: null,
    title: '底模调用报错率或首字延迟持续退化',
    evaluate: (ctx) => {
      const reqs = ctx.metricVal('MORPH', 'llm_requests_24h') ?? 0;
      const errPct = ctx.metricVal('MORPH', 'llm_error_rate_pct_24h');
      const p50 = ctx.metricVal('MORPH', 'llm_latency_p50_ms');
      const baseP50 = ctx.baselineAvg('MORPH', 'llm_latency_p50_ms');
      if (reqs < 15) return { breached: false, cleared: true, value: errPct ?? 0 };
      const latencySpike = p50 !== null && baseP50 !== null && baseP50 >= 200 && p50 >= baseP50 * 2.0;
      const breached = (errPct !== null && errPct >= 15) || latencySpike;
      const cleared = (errPct === null || errPct <= 8) && !latencySpike;
      return {
        breached,
        cleared,
        subsystem: 'MORPH',
        component: 'gateway-panel',
        value: errPct ?? p50 ?? 0,
        title: errPct >= 15
          ? `24h 底模报错率升至 ${errPct}%`
          : `24h 底模 P50 延迟升至 ${p50} ms（基线 ${baseP50?.toFixed(0)} ms）`,
        impact: '上游路由退化或限流，建议 L0 排查路由分布并在 L2 提出主备切换方案。',
        evidenceRef: 'metric:MORPH:llm_error_rate_pct_24h',
      };
    },
  },
  {
    id: 'drift:disk_forecast_14d',
    channel: 'drift',
    subsystem: 'PULSE',
    severity: 'warn',
    minBaselineHours: 72,
    confirmHours: 6,
    cooldownMs: 24 * HOUR_MS,
    recommendedLevel: 'L2',
    recommendedAction: null,
    title: '磁盘增长斜率预测将在 14 天内写满',
    evaluate: (ctx) => {
      const days = ctx.host?.diskDaysToFullEst ?? null;
      if (days === null) return { breached: false, cleared: true, value: null };
      return {
        breached: days <= 14,
        cleared: days >= 21,
        subsystem: 'PULSE',
        component: 'host-disk',
        value: days,
        title: `按近 7d 斜率估算磁盘仅余约 ${days} 天容量`,
        impact: '提前预警磁盘耗尽风险，生成 L2 清理/扩容提案。',
        evidenceRef: 'metric:HOST:disk_used_gb',
      };
    },
  },
  {
    id: 'drift:pc_backup_rpo_cross_host',
    channel: 'drift',
    subsystem: 'ATLAS',
    severity: 'info',
    minBaselineHours: 0, // RPO age is self-contained
    confirmHours: 2,
    cooldownMs: 24 * HOUR_MS,
    recommendedLevel: 'L0', // Cross-host PC dependency: strictly NEVER server L1!
    recommendedAction: null,
    title: 'PC 异地冷备 RPO 超过 36 小时（跨主机仅观察提醒）',
    evaluate: (ctx) => {
      const hrs = ctx.metricVal('ATLAS', 'pc_backup_rpo_hours');
      if (hrs === null) return { breached: false, cleared: true, value: null };
      return {
        breached: hrs > 36,
        cleared: hrs <= 30,
        subsystem: 'ATLAS',
        component: 'atlas-backup-pc',
        value: hrs,
        title: `PC 本地异地冷备已 ${hrs}h 未更新（跨主机仅 L0 提醒）`,
        impact: '属于家用 PC 端任务，严禁云端 L1 干预，仅记台账并可经 Relay 温和提醒 PC 端。',
        evidenceRef: 'metric:ATLAS:pc_backup_rpo_hours',
      };
    },
  },
]);

export function buildEvalContext(snapshot, store) {
  const subs = Array.isArray(snapshot?.subsystems) ? snapshot.subsystems : [];
  const bySub = new Map(subs.map((s) => [String(s.id || '').toUpperCase(), s]));
  const historySpanHours = store && typeof store.getHistorySpanHours === 'function'
    ? store.getHistorySpanHours()
    : 0;

  function findMetric(subId, key) {
    const s = bySub.get(String(subId || '').toUpperCase());
    if (!s || !Array.isArray(s.metrics)) return null;
    return s.metrics.find((m) => m && m.key === key) || null;
  }

  function metricVal(subId, key) {
    const m = findMetric(subId, key);
    if (!m) return null;
    if (typeof m.numericValue === 'number' && Number.isFinite(m.numericValue)) return m.numericValue;
    if (typeof m.value === 'number' && Number.isFinite(m.value)) return m.value;
    return null;
  }

  function metricRaw(subId, key) {
    const m = findMetric(subId, key);
    return m ? m.value : null;
  }

  function baselineAvg(subId, key, rangeHours = 168) {
    if (!store || typeof store.queryTimeseries !== 'function') return null;
    const res = store.queryTimeseries({ subsystem: subId, metric: key, rangeHours, bucket: 'hourly' });
    const pts = res?.series?.[key]?.points || [];
    if (pts.length < 6) return null;
    const avg = pts.reduce((s, p) => s + Number(p.value || 0), 0) / pts.length;
    return Number.isFinite(avg) ? Number(avg.toFixed(3)) : null;
  }

  function baselineDelta(subId, key, rangeHours = 168) {
    if (!store || typeof store.queryTimeseries !== 'function') return null;
    const res = store.queryTimeseries({ subsystem: subId, metric: key, rangeHours, bucket: 'hourly' });
    const pts = res?.series?.[key]?.points || [];
    if (pts.length < 12) return null;
    return Number((pts[pts.length - 1].value - pts[0].value).toFixed(3));
  }

  return {
    snapshot,
    subsystems: subs,
    host: snapshot?.host || {},
    telemetry: snapshot?.telemetry || {},
    historySpanHours,
    metricVal,
    metricRaw,
    baselineAvg,
    baselineDelta,
  };
}

/**
 * Pure-ish state machine step across all rules.
 * Returns { nextStates, transitions, firingSignals, observingBaselineCount }.
 */
export function evaluateSignals(snapshot, store, { rules = DEFAULT_SIGNAL_RULES, nowMs = Date.now(), prevStates = null } = {}) {
  const ctx = buildEvalContext(snapshot, store);
  const loadedPrev = prevStates || (store && typeof store.getMeta === 'function' ? (store.getMeta('signal_engine_states') || {}) : {});
  const nextStates = {};
  const transitions = [];
  const firingSignals = [];
  let observingBaselineCount = 0;

  for (const rule of rules) {
    const prev = loadedPrev[rule.id] || {
      id: rule.id,
      channel: rule.channel,
      state: 'normal',
      breachCount: 0,
      pendingSinceMs: null,
      firingSinceMs: null,
      cooldownUntilMs: 0,
      lastResolvedAtMs: null,
      revision: 0,
    };

    // Cold-start baseline guard for Drift rules
    if (rule.channel === 'drift' && (rule.minBaselineHours || 0) > 0 && ctx.historySpanHours < rule.minBaselineHours) {
      observingBaselineCount += 1;
      nextStates[rule.id] = {
        ...prev,
        state: 'observing_baseline',
        breachCount: 0,
        pendingSinceMs: null,
        historySpanHours: Number(ctx.historySpanHours.toFixed(2)),
        requiredBaselineHours: rule.minBaselineHours,
        updatedAtMs: nowMs,
      };
      continue;
    }

    let evalRes;
    try {
      evalRes = rule.evaluate(ctx) || { breached: false, cleared: true, value: null };
    } catch (err) {
      nextStates[rule.id] = { ...prev, lastError: String(err?.message || err).slice(0, 120), updatedAtMs: nowMs };
      continue;
    }

    const oldState = prev.state === 'observing_baseline' ? 'normal' : prev.state;
    const subsystem = evalRes.subsystem || rule.subsystem;
    const component = evalRes.component || null;
    const severity = evalRes.severity || rule.severity;
    const title = evalRes.title || rule.title;
    const impact = evalRes.impact || '';
    const evidenceRef = evalRes.evidenceRef || null;

    let newState = oldState;
    let breachCount = prev.breachCount || 0;
    let pendingSinceMs = prev.pendingSinceMs || null;
    let firingSinceMs = prev.firingSinceMs || null;
    let cooldownUntilMs = prev.cooldownUntilMs || 0;
    let lastResolvedAtMs = prev.lastResolvedAtMs || null;
    let revision = prev.revision || 0;

    if (oldState === 'cooldown' && nowMs >= cooldownUntilMs) {
      newState = evalRes.cleared ? 'resolved' : 'normal';
    }

    if (evalRes.breached) {
      if (newState === 'normal' || newState === 'resolved') {
        breachCount = 1;
        pendingSinceMs = nowMs;
        const neededCount = evalRes.overrideConfirmCount ?? rule.confirmCount ?? 1;
        const neededMs = rule.channel === 'drift' ? ((rule.confirmHours || 1) * HOUR_MS) : 0;
        if (rule.channel === 'incident' && breachCount >= neededCount) {
          newState = 'firing';
          firingSinceMs = nowMs;
          revision += 1;
        } else if (rule.channel === 'drift' && neededMs <= 0) {
          newState = 'firing';
          firingSinceMs = nowMs;
          revision += 1;
        } else {
          newState = 'pending_confirm';
        }
      } else if (newState === 'pending_confirm') {
        breachCount += 1;
        const neededCount = evalRes.overrideConfirmCount ?? rule.confirmCount ?? 2;
        const neededMs = rule.channel === 'drift' ? ((rule.confirmHours || 1) * HOUR_MS) : 0;
        const elapsedMs = pendingSinceMs ? (nowMs - pendingSinceMs) : 0;
        const ready = rule.channel === 'drift' ? (elapsedMs >= neededMs) : (breachCount >= neededCount);
        if (ready) {
          newState = 'firing';
          firingSinceMs = nowMs;
          revision += 1;
        }
      } else if (newState === 'firing') {
        breachCount += 1;
      } else if (newState === 'cooldown') {
        // Stay in cooldown until timer expires
      }
    } else if (evalRes.cleared) {
      if (newState === 'firing') {
        newState = 'resolved';
        lastResolvedAtMs = nowMs;
        breachCount = 0;
        pendingSinceMs = null;
        firingSinceMs = null;
      } else if (newState === 'pending_confirm') {
        newState = 'normal';
        breachCount = 0;
        pendingSinceMs = null;
      } else if (newState === 'resolved') {
        newState = 'normal';
      }
    }

    const record = {
      id: rule.id,
      channel: rule.channel,
      subsystem,
      component,
      severity,
      state: newState,
      breachCount,
      pendingSinceMs,
      firingSinceMs,
      cooldownUntilMs,
      lastResolvedAtMs,
      revision,
      value: evalRes.value ?? null,
      title,
      impact,
      evidenceRef,
      recommendedLevel: rule.recommendedLevel,
      recommendedAction: rule.recommendedAction,
      meta: evalRes.meta || null,
      updatedAtMs: nowMs,
    };
    nextStates[rule.id] = record;

    if (newState !== oldState && !(oldState === 'resolved' && newState === 'normal')) {
      transitions.push({
        id: rule.id,
        channel: rule.channel,
        subsystem,
        component,
        severity,
        from: oldState,
        to: newState,
        revision,
        title,
        impact,
        evidenceRef,
        recommendedLevel: rule.recommendedLevel,
        recommendedAction: rule.recommendedAction,
        value: evalRes.value ?? null,
        meta: evalRes.meta || null,
        atMs: nowMs,
      });
    }
    if (newState === 'firing') {
      firingSignals.push(record);
    }
  }

  return {
    historySpanHours: Number(ctx.historySpanHours.toFixed(2)),
    observingBaselineCount,
    nextStates,
    transitions,
    firingSignals,
  };
}
