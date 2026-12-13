// repo/argent/pulse/core/collectors.mjs
// Registry-driven unified 10-subsystem PULSE collector (POLARIS -> VOLITION).
// Produces a single authoritative snapshot consumed by MCP, argent-host UI, and VOLITION.
// Zero third-party dependencies.

import fs from 'node:fs';
import path from 'node:path';
import {
  PULSE_SCHEMA_VERSION,
  SUBSYSTEM_SPECS,
  normalizeHealth,
  toLegacyHealth,
  worstHealth,
  sanitizeTree,
  resolvePulseConfig,
} from './config.mjs';
import {
  readJsonSafe,
  readTailText,
  readLocalSvToken,
  sha256File,
  statSafe,
  countDirFiles,
  probeSystemdUnits,
  probeProcesses,
  matchProcess,
  probeHostResources,
  probeUnixSocket,
  probeLocalJson,
  readPowertoolsWindow,
  readRelayDbStats,
  readInterconnectDb,
  readVaultDbStats,
  readDejavuDbStats,
  readBackupStatus,
} from './host-probes.mjs';

const MORPH_SHORT_HALF_LIFE_MS = 2 * 3600_000;
const MORPH_MOOD_HALF_LIFE_MS = 12 * 3600_000;
const MORPH_TONE_LABELS = Object.freeze({
  tense: '绷紧',
  low_energy: '倦意',
  focused: '沉入',
  upbeat: '轻快',
  warm: '温软',
  subdued: '低沉',
  quiet_night: '夜静',
  steady: '澄明',
});

function metric(key, label, value, { unit = '', group = 'runtime', status = 'ok', displayValue = null, threshold = null } = {}) {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : null;
  let disp = displayValue;
  if (disp == null) {
    if (value === null || value === undefined || value === '') disp = '—';
    else if (typeof value === 'boolean') disp = value ? '是' : '否';
    else if (num !== null && unit) disp = `${num}${unit === '%' ? '%' : ` ${unit}`}`;
    else disp = String(value);
  }
  return { key, label, value: value ?? null, displayValue: disp, unit, group, status, threshold, numericValue: num };
}

function unitComponent(unitsMap, unitName, displayName, { onDemand = false, kind = 'service', processes = null } = {}) {
  const u = unitsMap[unitName];
  if (!u || u.loadState === 'not-found') {
    return { id: unitName, name: displayName, kind, state: 'missing', health: 'unobserved', pid: null, rssMB: null, procRssMB: null, cgroupMemMB: null, memHighMB: null, memMaxMB: null, uptimeSec: null, restarts: 0, detail: '未找到 systemd 单元' };
  }
  const active = u.activeState === 'active';
  let health = 'ok';
  let state = u.subState || u.activeState;
  if (kind === 'timer') {
    health = active ? 'ok' : 'down';
    state = active ? `${u.activeState} (${u.subState})` : u.activeState;
  } else if (active) {
    health = 'ok';
  } else if (onDemand && u.activeState === 'inactive' && (u.result === 'success' || !u.result)) {
    health = 'idle_on_demand';
    state = 'idle_on_demand';
  } else if (u.activeState === 'failed') {
    health = 'down';
  } else {
    health = onDemand ? 'idle_on_demand' : 'down';
  }
  const procHit = (u.pid && Array.isArray(processes)) ? processes.find((p) => p && p.pid === u.pid) : null;
  const procRssMB = procHit && typeof procHit.rssMB === 'number' ? procHit.rssMB : null;
  const cgroupMemMB = u.cgroupMemMB ?? u.rssMB ?? null;
  return {
    id: unitName,
    name: displayName,
    kind,
    state,
    health,
    pid: u.pid,
    rssMB: procRssMB ?? cgroupMemMB,
    procRssMB,
    cgroupMemMB,
    memHighMB: u.memHighMB ?? null,
    memMaxMB: u.memMaxMB ?? null,
    uptimeSec: u.uptimeSec,
    activeSince: u.activeSince,
    restarts: u.restarts,
    nextElapse: kind === 'timer' ? (u.nextElapse || null) : undefined,
    detail: u.description || '',
  };
}

function workerComponent(processes, workerId, displayName, pattern, { dataDir, hbFile = null, logFile = null, maxLogAgeSec = null, nowMs = Date.now() } = {}) {
  const m = matchProcess(processes, pattern);
  let ageSeconds = null;
  if (hbFile) {
    const st = statSafe(path.join(dataDir, 'heartbeat', hbFile));
    if (st.isFile) ageSeconds = Math.max(0, Math.round((nowMs - st.mtimeMs) / 1000));
  } else if (logFile) {
    const st = statSafe(path.join(dataDir, 'logs', logFile));
    if (st.isFile) ageSeconds = Math.max(0, Math.round((nowMs - st.mtimeMs) / 1000));
  }
  let health = m.running ? 'ok' : 'down';
  let detail = m.running ? `PID ${m.pid}` : '进程未运行';
  if (m.running && hbFile && ageSeconds !== null && ageSeconds > 600) {
    health = 'behind';
    detail = `心跳滞后 ${Math.round(ageSeconds / 60)} 分钟`;
  } else if (m.running && maxLogAgeSec && ageSeconds !== null && ageSeconds > maxLogAgeSec) {
    health = 'behind';
    detail = `日志静默 ${Math.round(ageSeconds / 3600)} 小时`;
  }
  return {
    id: workerId,
    name: displayName,
    kind: 'worker',
    state: m.running ? 'running' : 'not_running',
    health,
    pid: m.pid,
    rssMB: m.rssMB,
    uptimeSec: m.uptimeSec,
    ageSeconds,
    detail,
  };
}

function makeIncident(subsystem, code, severity, title, impact, { component = null, evidence_ref = null, meta = null } = {}) {
  return {
    incident_id: `${String(subsystem).toLowerCase()}:${code}`,
    subsystem: String(subsystem).toUpperCase(),
    component,
    severity,
    code,
    title,
    impact,
    evidence_ref,
    meta,
  };
}

function decayAffect(value, dtMs, halfLifeMs, baseline) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return baseline;
  if (!Number.isFinite(dtMs) || dtMs <= 0) return value;
  return baseline + (value - baseline) * Math.pow(0.5, dtMs / halfLifeMs);
}

function classifyAffect(st, mt, nowMs) {
  const h = new Date(nowMs + 8 * 3600_000).getUTCHours();
  const isLateNight = h >= 0 && h < 5;
  const tone = st.tension >= 0.42
    ? 'tense'
    : (mt.energy <= 0.36 || (isLateNight && mt.energy <= 0.44))
      ? 'low_energy'
      : st.valence <= -0.18
        ? 'subdued'
        : (st.valence >= 0.18 && mt.energy >= 0.44)
          ? 'upbeat'
          : (st.focus >= 0.64 && st.tension < 0.42 && mt.energy > 0.36)
            ? 'focused'
            : (st.valence >= 0.10 && st.tension <= 0.16 && st.focus < 0.62)
              ? 'warm'
              : (isLateNight && st.tension <= 0.20)
                ? 'quiet_night'
                : 'steady';
  return { tone, toneLabel: MORPH_TONE_LABELS[tone] || '澄明' };
}

function buildPolaris(ctx) {
  const { cfg, svHealth, syncWm } = ctx;
  const incidents = [];
  const personaPath = path.join(cfg.repoDir, 'argent/polaris/assets/persona/Persona_v1.0.md');
  const bootCardPath = path.join(cfg.repoDir, 'argent/polaris/assets/persona/Persona_v1.0.md');
  const agentsPath = path.join(cfg.repoDir, 'AGENTS.md');
  const ltmPath = path.join(cfg.repoDir, 'argent/atlas/memory/long_term_memory.md');

  const pStat = statSafe(personaPath);
  const bStat = statSafe(bootCardPath);
  const pSha = pStat.isFile ? sha256File(personaPath) : null;
  let declaredVersion = 'unknown';
  try {
    const ag = fs.readFileSync(agentsPath, 'utf8');
    const m = ag.match(/Persona_(v[\d.]+)\.md/);
    if (m) declaredVersion = m[1];
  } catch { /* ignore */ }

  // Real active cold-start anchor lives inside long_term_memory.md ATLAS_ANCHOR block (hard cap 4500 chars)
  let anchorChars = null;
  try {
    const ltm = fs.readFileSync(ltmPath, 'utf8');
    const m = ltm.match(/<!--\s*ATLAS_ANCHOR_START\s*-->([\s\S]*?)<!--\s*ATLAS_ANCHOR_END\s*-->/);
    if (m) anchorChars = m[1].trim().length;
  } catch { /* ignore */ }
  const anchorPct = anchorChars != null ? Number(((anchorChars / cfg.thresholds.bootCardHardMaxChars) * 100).toFixed(1)) : null;

  const svPersonaOk = svHealth.ok && svHealth.data?.ok === true;
  const svSlHealth = readJsonSafe(path.join(cfg.svDataDir, 'silverline-health.json'));
  const svLoadedPersona = svSlHealth?.personaLoaded === true;

  if (!pStat.isFile) {
    incidents.push(makeIncident('POLARIS', 'persona-missing', 'crit', '正式人格原件缺失', '无法读取权威人格文件，各端人格选源将降级。', { component: 'Persona_v1.0.md' }));
  }
  if (anchorChars != null && anchorChars > cfg.thresholds.bootCardHardMaxChars) {
    incidents.push(makeIncident('POLARIS', 'ltm-anchor-over-cap', 'warn', `长期记忆常驻锚区超出 ${cfg.thresholds.bootCardHardMaxChars} 字窗`, `当前 ${anchorChars} 字，可能超出冷启动 4,500 字窗口。`, { component: 'long_term_memory.md' }));
  }
  if (svPersonaOk && svSlHealth && !svLoadedPersona) {
    incidents.push(makeIncident('POLARIS', 'sv-persona-unloaded', 'crit', 'argent-host 未加载正式人格', '主对话宿主未声明 personaLoaded=true，人格连续性有断裂风险。', { component: 'argent-host.service' }));
  }

  const components = [
    {
      id: 'polaris-persona-file',
      name: `正式人格 (${declaredVersion})`,
      kind: 'artifact',
      state: pStat.isFile ? 'verified' : 'missing',
      health: pStat.isFile ? 'ok' : 'down',
      version: pSha ? pSha.slice(0, 12) : null,
      detail: pStat.isFile ? `${pStat.size} B · SHA ${pSha?.slice(0, 12)}` : '原件不可读',
    },
    {
      id: 'polaris-sv-loaded',
      name: 'argent-host 宿主加载态',
      kind: 'plugin',
      state: svLoadedPersona ? 'loaded' : (svPersonaOk ? 'unverified' : 'offline'),
      health: svLoadedPersona ? 'ok' : (svPersonaOk ? 'unobserved' : 'down'),
      detail: svLoadedPersona ? 'personaLoaded=true' : '未能核验宿主内存加载态',
    },
    {
      id: 'polaris-ltm-anchor',
      name: '冷启动常驻锚区 (ATLAS_ANCHOR)',
      kind: 'artifact',
      state: anchorChars != null ? 'active' : 'unobserved',
      health: anchorChars == null ? 'unobserved' : (anchorChars > cfg.thresholds.bootCardHardMaxChars ? 'attention' : 'ok'),
      detail: anchorChars != null ? `${anchorChars} / ${cfg.thresholds.bootCardHardMaxChars} 字 (${anchorPct}%)` : '未检测到锚区标记',
    },
    {
      id: 'polaris-boot-card',
      name: '旧启动卡 (已退役归档)',
      kind: 'artifact',
      state: bStat.isFile ? 'retired' : 'absent',
      health: 'ok',
      detail: '2026-11-22 退役停注，核心条款已迁入 V1.9 / 长期锚区 / 纹理卡，仅保留只读原件',
    },
  ];

  const metrics = [
    metric('declared_version', '声明版本', declaredVersion, { group: 'authority', status: declaredVersion !== 'unknown' ? 'ok' : 'warn' }),
    metric('persona_sha', '人格 SHA 前缀', pSha ? pSha.slice(0, 12) : null, { group: 'authority', status: pSha ? 'ok' : 'bad' }),
    metric('ltm_anchor_chars', '冷启动常驻锚区', anchorChars, { unit: '字', group: 'budget', status: anchorChars != null && anchorChars > cfg.thresholds.bootCardWarnChars ? 'warn' : 'ok', threshold: `<= ${cfg.thresholds.bootCardHardMaxChars}` }),
    metric('ltm_anchor_budget_pct', '锚区预算占比', anchorPct, { unit: '%', group: 'budget', status: anchorPct != null && anchorPct > 90 ? 'warn' : 'ok' }),
    metric('sv_persona_loaded', 'SV 宿主加载', svLoadedPersona, { group: 'runtime', status: svLoadedPersona ? 'ok' : 'warn' }),
    metric('persona_sync_commit', '同步水位提交', syncWm?.scopes?.persona?.commit?.slice(0, 8) || null, { group: 'sync', status: 'ok' }),
  ];

  const health = worstHealth(components.filter((c) => c.id !== 'polaris-boot-card').map((c) => c.health));
  return {
    id: 'POLARIS',
    health,
    summary: health === 'ok' ? `正式人格 ${declaredVersion}（${pSha?.slice(0, 8)}）权威就绪 · 常驻锚区 ${anchorChars ?? '?'}/4500 字` : `人格层需关注（${incidents.map((i) => i.title).join('；') || health}）`,
    layers: { source: pStat.isFile ? 'present' : 'missing', deployed: pStat.isFile ? 'present' : 'missing', loaded: svLoadedPersona ? 'present' : 'unknown' },
    components,
    metrics,
    incidents,
  };
}

function buildAegis(ctx) {
  const { cfg, systemd } = ctx;
  const incidents = [];
  const fencePath = path.join(cfg.repoDir, 'argent/aegis/rules/Privacy_Fence.md');
  const interimPath = path.join(cfg.repoDir, 'argent/aegis/rules/Interim_Directives.md');
  const v3Subj = path.join(cfg.repoDir, 'memory/profiles/owner_aegis_runtime_card.v2.json');
  const v3Life = path.join(cfg.repoDir, 'memory/profiles/owner_aegis_life_context.v1.json');

  const fStat = statSafe(fencePath);
  const iStat = statSafe(interimPath);
  const v3Count = (statSafe(v3Subj).isFile ? 1 : 0) + (statSafe(v3Life).isFile ? 1 : 0);

  const cViewer = unitComponent(systemd.units, 'aegis-viewer.service', 'AEGIS 受控卡查看器');
  const cEntry = unitComponent(systemd.units, 'argent-entry-gate.service', '入口鉴权网关 (Entry Gate)');
  const cBrowser = unitComponent(systemd.units, 'argent-browser-gate.service', '浏览器鉴权网关');

  const components = [
    { id: 'aegis-privacy-fence', name: '隐私围栏 V1.1 规范', kind: 'artifact', state: fStat.isFile ? 'present' : 'missing', health: fStat.isFile ? 'ok' : 'down', version: sha256File(fencePath)?.slice(0, 12) || null, detail: fStat.isFile ? `${fStat.size} B` : '缺失' },
    { id: 'aegis-interim-directives', name: '临时特别规则层', kind: 'artifact', state: iStat.isFile ? 'present' : 'missing', health: iStat.isFile ? 'ok' : 'down', version: sha256File(interimPath)?.slice(0, 12) || null, detail: iStat.isFile ? `${iStat.size} B` : '缺失' },
    cViewer,
    cEntry,
    cBrowser,
    { id: 'aegis-v3-cards', name: 'AEGIS V3 受控卡', kind: 'artifact', state: v3Count === 2 ? 'ready' : 'partial', health: v3Count === 2 ? 'ok' : 'attention', detail: `${v3Count}/2 份就绪` },
  ];

  for (const c of [cViewer, cEntry, cBrowser]) {
    if (c.health === 'down') {
      incidents.push(makeIncident('AEGIS', `svc-down:${c.id}`, 'crit', `${c.name} 未运行`, '入口鉴权或受控卡服务停摆，可能影响外部访问隔离或登录链路。', { component: c.id }));
    }
  }

  const runtimeFiles = [
    'memory_sync/policy_runtime.py',
    'memory_sync/private_situational_recall.py',
    'memory_sync/aegis_profile_runtime.py',
    'memory_sync/aegis_life_context.py',
    'memory_sync/aegis_profile_guard.py',
  ];
  const runtimePresent = runtimeFiles.filter((f) => statSafe(path.join(cfg.repoDir, f)).isFile).length;

  const metrics = [
    metric('runtime_modules', '策略运行模块', runtimePresent, { unit: '/5', group: 'authority', status: runtimePresent === 5 ? 'ok' : 'warn', displayValue: `${runtimePresent} / 5` }),
    metric('v3_cards_ready', 'V3 受控卡就绪', v3Count, { unit: '/2', group: 'authority', status: v3Count === 2 ? 'ok' : 'warn', displayValue: `${v3Count} / 2` }),
    metric('gate_services_up', '在线守界服务', [cViewer, cEntry, cBrowser].filter((c) => c.health === 'ok').length, { unit: '/3', group: 'runtime', status: [cViewer, cEntry, cBrowser].every((c) => c.health === 'ok') ? 'ok' : 'bad', displayValue: `${[cViewer, cEntry, cBrowser].filter((c) => c.health === 'ok').length} / 3` }),
    metric('v3_identity_auth', '强身份认证部署态', 'unobserved', { group: 'audit', status: 'muted', displayValue: '未部署强制认证（对话层约定）' }),
  ];

  const health = worstHealth(components.map((c) => c.health));
  return {
    id: 'AEGIS',
    health,
    summary: health === 'ok' ? '隐私围栏 V1.1、3 项守界网关与 2 份 V3 受控卡全部就绪' : `守界层需关注（${incidents.map((i) => i.title).join('；') || health}）`,
    layers: { source: (fStat.isFile && iStat.isFile) ? 'present' : 'missing', deployed: cEntry.health === 'ok' ? 'present' : 'missing', loaded: runtimePresent === 5 ? 'present' : 'unknown' },
    components,
    metrics,
    incidents,
  };
}

function buildAtlas(ctx) {
  const { cfg, systemd, processes, backups, nowMs } = ctx;
  const incidents = [];
  const eventsDir = path.join(cfg.repoDir, 'argent/atlas/memory/events');
  const episodesDir = path.join(cfg.repoDir, 'argent/atlas/memory/episodes');
  const shortTermStat = statSafe(path.join(cfg.repoDir, 'argent/atlas/memory/short_term_memory.md'));
  const longTermStat = statSafe(path.join(cfg.repoDir, 'argent/atlas/memory/long_term_memory.md'));
  const workingStat = statSafe(path.join(cfg.repoDir, 'argent/atlas/memory/working_state.md'));

  const eventFiles = countDirFiles(eventsDir, '.json');
  const episodeFiles = countDirFiles(episodesDir, '.md');
  const govHealth = readJsonSafe(cfg.atlasGovHealthPath);
  const vault = readVaultDbStats(cfg.vaultDbPath);
  const ltCandidates = readJsonSafe(cfg.atlasLongTermCandidatesPath);
  const candidateCount = Array.isArray(ltCandidates?.candidates) ? ltCandidates.candidates.length : (ltCandidates?.selectedCount ?? null);

  const cGovTimer = unitComponent(systemd.units, 'argent-atlas-governance.timer', '记忆治理定时器 (6h)', { kind: 'timer' });
  const cArchiveCat = unitComponent(systemd.units, 'argent-archive-catalog.service', '历史归档目录服务');
  const cDigest = workerComponent(processes, 'memory-digest-worker', '记忆摘要提炼 Worker', 'memory-digest-worker.mjs', { dataDir: cfg.dataDir, logFile: 'memory-digest-worker.log', nowMs });
  const cArchiveW = workerComponent(processes, 'session-archive-worker', '原始会话归档 Worker', 'session-archive-worker.mjs', { dataDir: cfg.dataDir, logFile: 'session-archive-worker.log', nowMs });

  const passes = govHealth?.passes || {};
  const framesStatus = passes.frames?.status || 'unobserved';
  const indexesStatus = passes.indexes?.status || 'unobserved';
  const tiersStatus = passes.tiers?.status || 'unobserved';
  const factsStatus = passes.facts?.status || 'unobserved';
  const govFinishedMs = govHealth?.finishedAt ? Date.parse(govHealth.finishedAt) : NaN;
  const govAgeSec = Number.isFinite(govFinishedMs) ? Math.max(0, Math.round((nowMs - govFinishedMs) / 1000)) : null;
  const sessionsTotalMB = passes.frames?.census?.totalMB ?? null;
  const inlineReasoningMB = passes.frames?.census?.inlineReasoningMB ?? null;
  const bitemporalActive = passes.facts?.supersessions?.currentActiveEdgesAfter ?? null;
  const integrityOk = passes.frames?.integrity?.ok ?? null;

  const components = [
    cGovTimer,
    {
      id: 'atlas-governance-engine',
      name: 'ATLAS 记忆治理四支柱 (P1-95)',
      kind: 'artifact',
      state: govHealth?.status || 'unobserved',
      health: !govHealth ? 'unobserved' : (govHealth.ok ? (govAgeSec > 12 * 3600 ? 'behind' : 'ok') : 'attention'),
      ageSeconds: govAgeSec,
      detail: govHealth ? `frames:${framesStatus} · idx:${indexesStatus} · tiers:${tiersStatus} · facts:${factsStatus}` : '尚未生成治理健康报告',
    },
    cArchiveCat,
    cDigest,
    cArchiveW,
    {
      id: 'atlas-tool-vault',
      name: '冷帧无损金库 (Tool Vault)',
      kind: 'artifact',
      state: vault ? 'ready' : 'unobserved',
      health: vault ? (integrityOk === false ? 'degraded' : 'ok') : 'unobserved',
      detail: vault ? `${vault.records} 条 · ${vault.compressedMB} MB 压缩 (${vault.rawMB} MB 原文)` : '未观测',
    },
    {
      id: 'atlas-backup-cos',
      name: '腾讯云 COS 增量归档',
      kind: 'worker',
      state: backups.cos.state,
      health: backups.cos.health,
      ageSeconds: backups.cos.ageSeconds,
      detail: backups.cos.totalObjects != null ? `已归档 ${backups.cos.totalObjects} 对象 · 失败 ${backups.cos.failed ?? 0}` : '未检测到上传日志',
    },
    {
      id: 'atlas-backup-pc',
      name: '本地 PC 异地冷备',
      kind: 'artifact',
      state: backups.pc.state,
      health: backups.pc.health,
      ageSeconds: backups.pc.ageSeconds,
      detail: backups.pc.verified ? `SHA-256 已验 · ${(backups.pc.totalBytes / 1073741824).toFixed(2)} GB` : (backups.pc.error || '等待 PC 回执'),
    },
  ];

  if (cGovTimer.health !== 'ok') {
    incidents.push(makeIncident('ATLAS', 'gov-timer-inactive', 'warn', 'ATLAS 记忆治理定时器未激活', '6 小时自动冷帧外置与索引卫生巡检已停止，会话与 WAL 体积可能逐步回涨。', { component: 'argent-atlas-governance.timer' }));
  }
  if (integrityOk === false) {
    incidents.push(makeIncident('ATLAS', 'vault-integrity-fail', 'crit', 'Tool Vault SHA-256 抽检异常', '冷帧无损还原校验发现不一致记录，需立即排查对应分片。', { component: 'atlas-tool-vault' }));
  }
  if (backups.cos.health === 'attention' || backups.cos.health === 'behind') {
    incidents.push(makeIncident('ATLAS', 'backup-cos-issue', backups.cos.health === 'attention' ? 'warn' : 'info', `COS 异地归档状态：${backups.cos.state}`, '云端增量备份守护异常或超 26 小时未同步，异地容灾 RPO 扩大。', { component: 'atlas-backup-cos' }));
  }
  if (backups.pc.health === 'attention' || backups.pc.health === 'behind') {
    incidents.push(makeIncident('ATLAS', 'backup-pc-issue', backups.pc.health === 'attention' ? 'warn' : 'info', `PC 异地冷备状态：${backups.pc.state}`, '超过 36 小时未收到 PC 本地冷备成功回执，或最近一次校验失败。', { component: 'atlas-backup-pc' }));
  }

  const metrics = [
    metric('event_files', '不可变事件原件', eventFiles, { unit: '条', group: 'volume' }),
    metric('episodes', '剧集档案', episodeFiles, { unit: '篇', group: 'volume' }),
    metric('sessions_total_mb', '热会话总盘体积', sessionsTotalMB, { unit: 'MB', group: 'governance', status: sessionsTotalMB > 600 ? 'warn' : 'ok' }),
    metric('inline_reasoning_mb', '内联思考链体积', inlineReasoningMB, { unit: 'MB', group: 'governance', status: inlineReasoningMB > 100 ? 'warn' : 'ok' }),
    metric('vault_records', '金库无损托管帧', vault?.records ?? null, { unit: '条', group: 'governance' }),
    metric('vault_compressed_mb', '金库压缩体积', vault?.compressedMB ?? null, { unit: 'MB', group: 'governance' }),
    metric('bitemporal_active_edges', '双时态活跃事实边', bitemporalActive, { unit: '条', group: 'governance' }),
    metric('short_term_kb', '短期记忆视图', shortTermStat.isFile ? Math.round(shortTermStat.size / 1024) : null, { unit: 'KB', group: 'tiers', status: shortTermStat.size > 400 * 1024 ? 'warn' : 'ok' }),
    metric('long_term_kb', '长期记忆视图', longTermStat.isFile ? Math.round(longTermStat.size / 1024) : null, { unit: 'KB', group: 'tiers' }),
    metric('long_term_candidates', '待升格长期候选', candidateCount, { unit: '条', group: 'tiers' }),
    metric('cos_rpo_hours', 'COS 备份鲜度', backups.cos.ageSeconds != null ? Number((backups.cos.ageSeconds / 3600).toFixed(1)) : null, { unit: 'h', group: 'backup', status: backups.cos.health === 'ok' ? 'ok' : 'warn' }),
    metric('pc_backup_rpo_hours', 'PC 冷备鲜度', backups.pc.ageSeconds != null ? Number((backups.pc.ageSeconds / 3600).toFixed(1)) : null, { unit: 'h', group: 'backup', status: backups.pc.health === 'ok' ? 'ok' : 'warn' }),
  ];

  const coreHealth = worstHealth([cGovTimer.health, cArchiveCat.health, cDigest.health, cArchiveW.health, backups.cos.health, backups.pc.health, integrityOk === false ? 'degraded' : 'ok']);
  return {
    id: 'ATLAS',
    health: coreHealth,
    summary: `${eventFiles ?? '?'} 事件 · 治理四支柱 ${govHealth?.status || '未观测'} · 热会话 ${sessionsTotalMB ?? '?'} MB · 金库 ${vault?.records ?? '?'} 帧`,
    layers: { source: eventFiles > 0 ? 'present' : 'missing', deployed: cGovTimer.health === 'ok' ? 'present' : 'missing', loaded: workingStat.isFile ? 'present' : 'missing' },
    components,
    metrics,
    incidents,
  };
}

function buildWeave(ctx) {
  const { cfg, systemd, processes, syncWm, nowMs } = ctx;
  const incidents = [];
  const cWorkersSvc = unitComponent(systemd.units, 'argent-workers.service', '常驻 Worker 监督服务');
  const wSync = workerComponent(processes, 'sync-worker', 'Git 跨端同步 Worker', 'sync-worker.mjs', { dataDir: cfg.dataDir, logFile: 'sync-worker.log', nowMs });
  const wBridge = workerComponent(processes, 'bridge-episode', '剧集桥接 Worker', 'bridge-episode.mjs', { dataDir: cfg.dataDir, logFile: 'bridge-episode.log', nowMs });

  const idxStat = statSafe(path.join(cfg.repoDir, 'memory/merged/index.json'));
  const idxAgeSec = idxStat.isFile ? Math.max(0, Math.round((nowMs - idxStat.mtimeMs) / 1000)) : null;
  const staleFlag = statSafe(path.join(cfg.repoDir, 'memory/merged/STALE.json')).isFile;
  const lockPresent = statSafe(path.join(cfg.repoDir, 'memory/merged/.index-trigger.lock')).isFile;
  const lastFetchMs = syncWm?.lastFetch?.at ? Date.parse(syncWm.lastFetch.at) : NaN;
  const lastFetchAgeSec = Number.isFinite(lastFetchMs) ? Math.max(0, Math.round((nowMs - lastFetchMs) / 1000)) : null;
  const skippedDirty = syncWm?.lastFetch?.skippedDirty ?? null;
  const behindCommits = syncWm?.lastFetch?.behind ?? null;

  const components = [
    cWorkersSvc,
    wSync,
    wBridge,
    {
      id: 'weave-merged-index',
      name: '事件合并主索引 (index.json)',
      kind: 'artifact',
      state: staleFlag ? 'stale' : (idxStat.isFile ? 'ok' : 'missing'),
      health: !idxStat.isFile ? 'down' : (staleFlag ? 'behind' : 'ok'),
      ageSeconds: idxAgeSec,
      detail: idxStat.isFile ? `${(idxStat.size / 1048576).toFixed(1)} MB · ${staleFlag ? '标记待重建' : '正常'}` : '缺失',
    },
  ];

  for (const w of [cWorkersSvc, wSync, wBridge]) {
    if (w.health === 'down') {
      incidents.push(makeIncident('WEAVE', `down:${w.id}`, 'crit', `${w.name} 未运行`, '跨端同步或剧集桥接暂停，新事件可能滞留在本地无法及时上推远端。', { component: w.id }));
    }
  }
  if (lastFetchAgeSec !== null && lastFetchAgeSec > 1800) {
    incidents.push(makeIncident('WEAVE', 'sync-fetch-stale', 'warn', `Git 远端拉取已停滞 ${Math.round(lastFetchAgeSec / 60)} 分钟`, '跨端新提交可能未同步到本机，建议检查 sync-worker.log。', { component: 'sync-worker' }));
  }

  const metrics = [
    metric('sync_fetch_age_sec', '最近远端抓取', lastFetchAgeSec, { unit: 's', group: 'sync', status: lastFetchAgeSec != null && lastFetchAgeSec > 1800 ? 'warn' : 'ok', displayValue: lastFetchAgeSec != null ? `${lastFetchAgeSec}s 前` : '—' }),
    metric('index_age_sec', '索引鲜度', idxAgeSec, { unit: 's', group: 'index', status: staleFlag ? 'warn' : 'ok', displayValue: idxAgeSec != null ? `${Math.round(idxAgeSec / 60)} 分钟前` : '—' }),
    metric('index_stale', '索引待重建标记', staleFlag, { group: 'index', status: staleFlag ? 'warn' : 'ok' }),
    metric('sync_lock_present', '索引触发锁', lockPresent, { group: 'index', status: 'ok' }),
    metric('skipped_dirty_files', '同步跳过脏文件', skippedDirty, { unit: '个', group: 'git', status: skippedDirty > 20 ? 'warn' : 'ok' }),
    metric('code_behind_commits', '代码树落后提交', behindCommits, { unit: 'commit', group: 'git', status: 'muted' }),
  ];

  const health = worstHealth([cWorkersSvc.health, wSync.health, wBridge.health, staleFlag ? 'behind' : 'ok', lastFetchAgeSec > 1800 ? 'behind' : 'ok']);
  return {
    id: 'WEAVE',
    health,
    summary: health === 'ok' ? `同步链与合并索引正常（最近抓取 ${lastFetchAgeSec ?? '?'}s 前）` : `同步层需关注（${incidents.map((i) => i.title).join('；') || health}）`,
    layers: { source: 'present', deployed: cWorkersSvc.health === 'ok' ? 'present' : 'missing', loaded: wSync.health === 'ok' ? 'present' : 'missing' },
    components,
    metrics,
    incidents,
  };
}

function buildLantern(ctx) {
  const { cfg, systemd, processes, sockets, svLantern, svDejavu, svHmm, nowMs } = ctx;
  const incidents = [];

  const cOwner = unitComponent(systemd.units, 'argent-lantern.service', 'LANTERN 独立召回服务', { processes });
  const cEmbed = unitComponent(systemd.units, 'argent-embedding.service', '本地 768d 向量服务', { onDemand: true });
  const cRerank = unitComponent(systemd.units, 'argent-reranker.service', 'ONNX INT8 精排服务', { onDemand: true });
  const cEmbTimer = unitComponent(systemd.units, 'embedding-rebuild.timer', '向量增量重建定时器', { kind: 'timer' });

  const semMetaPath = path.join(cfg.repoDir, 'memory/merged/semantic_recall.meta.json');
  const semMeta = readJsonSafe(semMetaPath, 6 * 1024 * 1024);
  const semRecords = Array.isArray(semMeta?.records) ? semMeta.records.length : null;
  const semMtimeMs = statSafe(path.join(cfg.repoDir, 'memory/merged/semantic_recall.f32')).mtimeMs || statSafe(semMetaPath).mtimeMs;
  const semAgeSec = semMtimeMs > 0 ? Math.max(0, Math.round((nowMs - semMtimeMs) / 1000)) : null;

  const eventFiles = countDirFiles(path.join(cfg.repoDir, 'argent/atlas/memory/events'), '.json');
  const coveredPct = (semRecords != null && eventFiles && eventFiles > 0)
    ? Number((Math.min(100, (semRecords / Math.max(1, eventFiles - 150)) * 100)).toFixed(1))
    : null;
  const approxMissing = (semRecords != null && eventFiles != null) ? Math.max(0, (eventFiles - 150) - semRecords) : null;

  const dejavuStats = readDejavuDbStats(path.join(cfg.svDataDir, 'plugins/dejavu/data/dejavu.db'));
  const lanternTraces = Array.isArray(svLantern.data?.recentTraces) ? svLantern.data.recentTraces : [];
  const avgTraceMs = lanternTraces.length
    ? Number((lanternTraces.reduce((s, t) => s + (Number(t.elapsedMs ?? t.totalMs ?? t.ms) || 0), 0) / lanternTraces.length).toFixed(2))
    : null;
  const hmmActiveNodes = svHmm.data?.activeNodeCount ?? svHmm.data?.tracker?.activeNodeCount ?? svHmm.data?.nodes ?? null;

  const components = [
    cOwner,
    cEmbed,
    cRerank,
    cEmbTimer,
    { id: 'recall.sock', name: '召回 Unix Socket', kind: 'socket', state: sockets.recall.state, health: sockets.recall.listening ? 'ok' : 'down', detail: sockets.recall.listening ? '监听中' : (sockets.recall.error || '不可达') },
    { id: 'embedding.sock', name: '向量 Unix Socket', kind: 'socket', state: sockets.embedding.state, health: sockets.embedding.listening ? 'ok' : (cEmbed.health === 'idle_on_demand' ? 'idle_on_demand' : 'down'), detail: sockets.embedding.listening ? '监听中' : '按需唤醒待命' },
    {
      id: 'lantern-sv-kernel',
      name: 'argent-host LANTERN P2 内核',
      kind: 'plugin',
      state: svLantern.ok ? (svLantern.data?.version || 'ready') : 'unobserved',
      health: svLantern.ok && svLantern.data?.p2Ready ? 'ok' : (svLantern.ok ? 'attention' : 'unobserved'),
      detail: svLantern.ok ? `p2Ready=${Boolean(svLantern.data?.p2Ready)} · coreFacts=${svLantern.data?.coreFactsLoaded ?? '?'} · traces=${lanternTraces.length}` : `HTTP ${svLantern.status || 'err'}`,
    },
    {
      id: 'lantern-dejavu',
      name: '既视感 3.0 (Déjà vu)',
      kind: 'plugin',
      state: svDejavu.ok && svDejavu.data?.engine?.ready ? 'ready' : (dejavuStats?.exists ? 'db_present' : 'unobserved'),
      health: svDejavu.ok && svDejavu.data?.engine?.ready ? 'ok' : (dejavuStats?.exists ? 'ok' : 'unobserved'),
      detail: dejavuStats ? `库 ${dejavuStats.sizeKB} KB${dejavuStats.cards != null ? ` · ${dejavuStats.cards} 认识卡` : ''}` : '未观测',
    },
    {
      id: 'lantern-echo-hmm',
      name: 'ECHO-HMM 主动推理链',
      kind: 'plugin',
      state: svHmm.ok ? 'ready' : 'unobserved',
      health: svHmm.ok ? 'ok' : 'unobserved',
      detail: svHmm.ok ? `tracker=${Boolean(svHmm.data?.tracker)} · activeNodes=${hmmActiveNodes ?? 0}` : `HTTP ${svHmm.status || 'err'}`,
    },
  ];

  if (cOwner.health === 'down' || !sockets.recall.listening) {
    incidents.push(makeIncident('LANTERN', 'recall-down', 'crit', 'LANTERN 召回主通道不可达', '全端混合检索与原文回源将降级或失败。', { component: 'argent-lantern.service' }));
  }
  if (cOwner.rssMB != null && cOwner.rssMB > cfg.thresholds.lanternRssWarnMB) {
    incidents.push(makeIncident('LANTERN', 'rss-high', 'warn', `argent-lantern 内存偏高 (${cOwner.rssMB} MB)`, `已超 ${cfg.thresholds.lanternRssWarnMB} MB 预警线，建议观察是否持续爬升。`, { component: 'argent-lantern.service' }));
  }
  if (approxMissing != null && approxMissing >= cfg.thresholds.semanticMissingWarn) {
    incidents.push(makeIncident('LANTERN', 'semantic-behind', approxMissing >= cfg.thresholds.semanticMissingCrit ? 'warn' : 'info', `语义向量滞后约 ${approxMissing} 条`, '最近新增事件暂走词法检索（BM25），待 embedding-rebuild 定时补齐后恢复语义召回。', { component: 'embedding-rebuild.timer' }));
  }

  const metrics = [
    metric('semantic_records', '语义向量条数', semRecords, { unit: '条', group: 'semantic' }),
    metric('semantic_coverage_pct', '语义覆盖率(估)', coveredPct, { unit: '%', group: 'semantic', status: coveredPct != null && coveredPct < 98 ? 'warn' : 'ok' }),
    metric('semantic_approx_missing', '估算待补向量', approxMissing, { unit: '条', group: 'semantic', status: approxMissing >= cfg.thresholds.semanticMissingWarn ? 'warn' : 'ok' }),
    metric('semantic_age_min', '向量库更新鲜度', semAgeSec != null ? Math.round(semAgeSec / 60) : null, { unit: '分', group: 'semantic' }),
    metric('lantern_rss_mb', '召回服务内存', cOwner.rssMB, { unit: 'MB', group: 'resource', status: cOwner.rssMB > cfg.thresholds.lanternRssWarnMB ? 'warn' : 'ok', threshold: `<= ${cfg.thresholds.lanternRssWarnMB} MB` }),
    metric('sv_lantern_trace_ms', 'SV 检索均耗时', avgTraceMs, { unit: 'ms', group: 'latency', status: avgTraceMs != null && avgTraceMs > 50 ? 'warn' : 'ok' }),
    metric('core_facts_loaded', '常驻核心事实卡', svLantern.data?.coreFactsLoaded ?? null, { unit: '条', group: 'cognitive' }),
    metric('dejavu_db_kb', '既视感库体积', dejavuStats?.sizeKB ?? null, { unit: 'KB', group: 'dejavu' }),
    metric('dejavu_hit_rate_pct', '既视感命中率', (svDejavu.ok && svDejavu.data?.engine?.stats?.totalQueries > 0) ? Number(((svDejavu.data.engine.stats.totalHits / svDejavu.data.engine.stats.totalQueries) * 100).toFixed(1)) : null, { unit: '%', group: 'dejavu' }),
  ];

  const health = worstHealth([cOwner.health, sockets.recall.listening ? 'ok' : 'down', approxMissing >= cfg.thresholds.semanticMissingCrit ? 'behind' : 'ok']);
  return {
    id: 'LANTERN',
    health,
    summary: `${semRecords ?? '?'} 向量 · 召回服务 ${cOwner.rssMB ?? '?'} MB · 按需向量/精排(${cEmbed.health === 'ok' ? '热' : '待命'}/${cRerank.health === 'ok' ? '热' : '待命'})`,
    layers: { source: 'present', deployed: cOwner.health === 'ok' ? 'present' : 'missing', loaded: sockets.recall.listening ? 'present' : 'missing' },
    components,
    metrics,
    incidents,
  };
}

function buildSilverline(ctx) {
  const { cfg, systemd, processes, svHealth, powertools, nowMs } = ctx;
  const incidents = [];
  const cSv = unitComponent(systemd.units, 'argent-host.service', 'argent-host Sanctuary 主宿主', { processes });
  const cSlimTimer = unitComponent(systemd.units, 'argent-session-slim.timer', '冷会话瘦身定时器 (6h)', { kind: 'timer' });
  const cIdxTimer = unitComponent(systemd.units, 'argent-session-index.timer', '会话索引刷新定时器 (10m)', { kind: 'timer' });
  const wCtx = workerComponent(processes, 'context-usage-worker', '上下文水位采样 Worker', 'context-usage-worker.mjs', { dataDir: cfg.dataDir, logFile: 'context-usage-worker.log', nowMs });
  const wStall = workerComponent(processes, 'stallscan-worker', '卡死巡检 Worker', 'stallscan-worker.mjs', { dataDir: cfg.dataDir, logFile: 'stallscan-worker.log', nowMs });

  const slHealth = readJsonSafe(path.join(cfg.svDataDir, 'silverline-health.json'));
  const slUpdatedMs = slHealth?.updatedAt ? Date.parse(slHealth.updatedAt) : NaN;
  const slAgeSec = Number.isFinite(slUpdatedMs) ? Math.max(0, Math.round((nowMs - slUpdatedMs) / 1000)) : null;
  const pidMatch = Boolean(cSv.pid && slHealth?.pid && cSv.pid === slHealth.pid);
  const svVerified = Boolean(cSv.health === 'ok' && svHealth.ok && pidMatch && slAgeSec !== null && slAgeSec <= 600);

  let stalls24h = 0;
  let maxStallMs24h = 0;
  let stalls1h = 0;
  let stallsPrev6h = 0;
  const stallMs1h = [];
  const stallTail = readTailText(path.join(cfg.svDataDir, 'loop-stall.log'), 131072);
  if (stallTail) {
    const cutoff24h = nowMs - 86400_000;
    const cutoff1h = nowMs - 3600_000;
    const cutoff7h = nowMs - 7 * 3600_000;
    const recordStall = (t, ms) => {
      stalls24h += 1;
      if (Number.isFinite(ms) && ms > maxStallMs24h) maxStallMs24h = ms;
      if (t >= cutoff1h) {
        stalls1h += 1;
        if (Number.isFinite(ms) && ms > 0) stallMs1h.push(ms);
      } else if (t >= cutoff7h) {
        stallsPrev6h += 1;
      }
    };
    for (const rawLine of stallTail.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line[0] === '{') {
        try {
          const o = JSON.parse(line);
          const t = Date.parse(o.at || '');
          if (!Number.isFinite(t) || t < cutoff24h) continue;
          recordStall(t, Number(o.stallMs ?? o.ms ?? 0));
          continue;
        } catch { /* fallback below */ }
      }
      const mTs = line.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/);
      if (!mTs) continue;
      const t = Date.parse(mTs[1]);
      if (!Number.isFinite(t) || t < cutoff24h) continue;
      const mMs = line.match(/(?:stallMs[=:]\s*|(\d+(?:\.\d+)?)\s*ms)/i);
      const val = mMs ? Number(mMs[1] || line.match(/stallMs[=:]\s*(\d+(?:\.\d+)?)/i)?.[1] || 0) : 0;
      recordStall(t, val);
    }
  }
  stallMs1h.sort((a, b) => a - b);
  const stallP951h = stallMs1h.length ? Math.round(stallMs1h[Math.min(stallMs1h.length - 1, Math.ceil(0.95 * stallMs1h.length) - 1)]) : 0;
  const stallsPrev6hAvg = Number((stallsPrev6h / 6).toFixed(1));

  const components = [
    cSv,
    {
      id: 'silverline-runtime-hook',
      name: 'Silverline V3 上下文注入与缓存守恒',
      kind: 'plugin',
      state: svVerified ? 'observed' : (cSv.health === 'ok' ? 'stale_snapshot' : 'down'),
      health: svVerified ? 'ok' : (cSv.health === 'ok' ? 'behind' : 'down'),
      pid: slHealth?.pid || null,
      ageSeconds: slAgeSec,
      detail: svVerified ? `PID ${slHealth.pid} 对齐 · 已观测 ${slHealth.turnsObserved ?? 0} 轮` : `快照 PID ${slHealth?.pid ?? '?'} / 服务 PID ${cSv.pid ?? '?'}`,
    },
    cSlimTimer,
    cIdxTimer,
    wCtx,
    wStall,
  ];

  if (cSv.health === 'down' || !svHealth.ok) {
    incidents.push(makeIncident('SILVERLINE', 'sv-host-down', 'crit', 'argent-host Sanctuary 主服务不可达', 'Web 对话与 Silverline V3 上下文管线中断。', { component: 'argent-host.service' }));
  } else if (!svVerified) {
    incidents.push(makeIncident('SILVERLINE', 'health-snapshot-stale', 'warn', 'silverline-health.json 与现役进程未对齐', '上下文注入心跳超 10 分钟未刷新或 PID 不一致。', { component: 'silverline-runtime-hook' }));
  }
  if (powertools.kvCacheHitPct24h !== null && powertools.requests24h >= 10 && powertools.kvCacheHitPct24h < cfg.thresholds.kvCacheWarnPct) {
    incidents.push(makeIncident('SILVERLINE', 'kv-cache-low', 'warn', `24h KV Cache 命中率偏低 (${powertools.kvCacheHitPct24h}%)`, `低于 ${cfg.thresholds.kvCacheWarnPct}% 基准线，可能导致上下文重复计费偏高，建议排查前缀漂移或 cacheDrop。`, { component: 'silverline-runtime-hook' }));
  }

  const metrics = [
    metric('sv_rss_mb', '主宿主进程 RSS', cSv.procRssMB ?? cSv.rssMB, { unit: 'MB', group: 'resource', status: (cSv.procRssMB ?? 0) > 1024 ? 'warn' : 'ok' }),
    metric('sv_cgroup_mem_mb', '主宿主 cgroup（含缓存）', cSv.cgroupMemMB, { unit: 'MB', group: 'resource', status: cSv.cgroupMemMB != null && cSv.cgroupMemMB > (cSv.memHighMB || Math.round((cSv.memMaxMB || 2048) * 0.75)) ? 'warn' : 'ok', threshold: `<= ${cSv.memHighMB || Math.round((cSv.memMaxMB || 2048) * 0.75)} MB (上限 ${cSv.memMaxMB || 2048} MB)` }),
    metric('sv_sessions', '托管会话数', svHealth.data?.sessions ?? null, { unit: '房', group: 'runtime' }),
    metric('sv_turns_observed', '本进程观测轮次', slHealth?.turnsObserved ?? null, { unit: '轮', group: 'runtime' }),
    metric('kv_cache_hit_pct_24h', '24h KV 缓存命中率', powertools.kvCacheHitPct24h, { unit: '%', group: 'efficiency', status: powertools.kvCacheHitPct24h != null && powertools.kvCacheHitPct24h < cfg.thresholds.kvCacheWarnPct ? 'warn' : 'ok', threshold: `>= ${cfg.thresholds.kvCacheWarnPct}%` }),
    metric('cache_read_tokens_24h', '24h 缓存命中 Token', powertools.cacheReadTokens24h, { unit: 'tok', group: 'efficiency' }),
    metric('cache_drops_24h', '24h 缓存骤降次数', powertools.cacheDrops24h, { unit: '次', group: 'efficiency', status: powertools.cacheDrops24h > 5 ? 'warn' : 'ok' }),
    metric('loop_stalls_24h', '24h 主循环卡顿', stalls24h, { unit: '次', group: 'stability', status: stalls24h > 10 ? 'warn' : 'ok' }),
    metric('loop_stalls_1h', '近 1h 主循环卡顿', stalls1h, { unit: '次', group: 'stability', status: stalls1h >= 20 ? 'warn' : 'ok' }),
    metric('loop_stalls_prev6h_avg', '前 6h 卡顿均率', stallsPrev6hAvg, { unit: '次/h', group: 'stability' }),
    metric('loop_stall_p95_1h_ms', '近 1h 卡顿 P95', stallP951h, { unit: 'ms', group: 'stability', status: stallP951h >= 3000 ? 'warn' : 'ok' }),
    metric('max_stall_ms_24h', '24h 最大卡顿时长', stalls24h > 0 ? Math.round(maxStallMs24h) : 0, { unit: 'ms', group: 'stability', status: maxStallMs24h > 3000 ? 'warn' : 'ok' }),
  ];

  const health = worstHealth([cSv.health, svVerified ? 'ok' : 'behind', cSlimTimer.health, cIdxTimer.health]);
  return {
    id: 'SILVERLINE',
    health,
    summary: svVerified
      ? `argent-host 主宿主 PID ${cSv.pid} 在线 · 24h KV 命中 ${powertools.kvCacheHitPct24h ?? '—'}% · 卡顿 ${stalls24h} 次 (峰值 ${Math.round(maxStallMs24h)} ms)`
      : `银线运行态需关注（${incidents.map((i) => i.title).join('；') || health}）`,
    layers: { source: 'present', deployed: cSv.health === 'ok' ? 'present' : 'missing', loaded: svVerified ? 'present' : 'unknown' },
    components,
    metrics,
    incidents,
  };
}

function buildMorph(ctx) {
  const { cfg, processes, powertools, nowMs } = ctx;
  const incidents = [];
  const wAffect = workerComponent(processes, 'morph-affect', 'MORPH Affect V4 心境写入器', 'affect-writer.mjs', { dataDir: cfg.dataDir, logFile: 'morph-affect.log', nowMs });
  const wWb = workerComponent(processes, 'gateway-panel', 'gateway-pool 路由网关', 'local-gateway', { dataDir: cfg.dataDir, logFile: 'gateway-panel.log', nowMs });

  const v4Off = fs.existsSync(path.join(cfg.dataDir, 'affect-v4.off'));
  const rawAff = readJsonSafe(path.join(cfg.dataDir, 'morph-affect-state.json'));
  let affect = null;
  if (rawAff && typeof rawAff === 'object') {
    const updatedAt = Number(rawAff.updatedAt) || 0;
    const checkedAt = Math.max(updatedAt, Number(rawAff.lastCheckedAt) || updatedAt);
    const ageSeconds = checkedAt > 0 ? Math.max(0, Math.floor((nowMs - checkedAt) / 1000)) : null;
    const eventAgeSeconds = updatedAt > 0 ? Math.max(0, Math.floor((nowMs - updatedAt) / 1000)) : null;
    const stale = ageSeconds !== null && ageSeconds > cfg.thresholds.affectAgeWarnSec;
    const v4 = !v4Off && rawAff.v4 && typeof rawAff.v4 === 'object' ? rawAff.v4 : null;

    if (v4) {
      const threads = Array.isArray(v4.threads) ? v4.threads : [];
      const openNeedsBoth = threads.filter((t) => t && (t.sharedMatter?.status === 'open_needs_both' || t.resolutionMode === 'open_needs_both')).length;
      const dzLevel = Number(v4.deadzoneLevel ?? 0);
      const b = Number(v4.baseline?.brightness ?? 0.1) + Number(v4.wave?.brightness ?? 0);
      const a = Number(v4.baseline?.arousal ?? 0.3) + Number(v4.wave?.arousal ?? 0);
      const s = Number(v4.baseline?.stance ?? 0) + Number(v4.wave?.stance ?? 0);
      const o = Number(v4.baseline?.openness ?? 0.62) + Number(v4.wave?.openness ?? 0);
      const it = Number(v4.baseline?.interest ?? 0.55) + Number(v4.wave?.interest ?? 0);
      const moodLabel = dzLevel === 0 ? '澄明平态' : (b <= -0.15 ? '偏沉挂心' : (b >= 0.30 && it >= 0.65 ? '明朗有兴致' : (dzLevel === 2 ? '心绪有澜' : '微澜轻漾')));
      affect = {
        schemaVersion: 4,
        v4Enabled: true,
        state: stale ? 'stale' : 'ok',
        sourceMode: 'authoritative',
        asOf: updatedAt,
        asOfIso: updatedAt > 0 ? new Date(updatedAt).toISOString() : null,
        checkedAt,
        checkedAtIso: checkedAt > 0 ? new Date(checkedAt).toISOString() : null,
        projectedAt: nowMs,
        ageSeconds,
        lastEventAgeSeconds: eventAgeSeconds,
        deadzoneLevel: dzLevel,
        moodLabel,
        tone: `v4_l${dzLevel}`,
        toneLabel: moodLabel,
        effective5d: {
          brightness: Number(Math.max(-1, Math.min(1, b)).toFixed(3)),
          arousal: Number(Math.max(0, Math.min(1, a)).toFixed(3)),
          stance: Number(Math.max(-1, Math.min(1, s)).toFixed(3)),
          openness: Number(Math.max(0, Math.min(1, o)).toFixed(3)),
          interest: Number(Math.max(0, Math.min(1, it)).toFixed(3)),
        },
        counts: { active: threads.length, openNeedsBoth },
      };
    } else if (rawAff.shortTerm && rawAff.midTerm) {
      affect = {
        schemaVersion: 2,
        v4Enabled: false,
        v4DisabledByFlag: v4Off,
        state: stale ? 'stale' : 'ok',
        sourceMode: 'authoritative',
        asOf: updatedAt,
        asOfIso: updatedAt > 0 ? new Date(updatedAt).toISOString() : null,
        checkedAt,
        checkedAtIso: checkedAt > 0 ? new Date(checkedAt).toISOString() : null,
        projectedAt: nowMs,
        ageSeconds,
        lastEventAgeSeconds: eventAgeSeconds,
        deadzoneLevel: 0,
        moodLabel: v4Off ? 'V2 回退态' : '待同步 V4',
        tone: v4Off ? 'v2_fallback' : 'pending',
        toneLabel: v4Off ? 'V2 回退态' : '待同步 V4',
      };
    }
  }

  const components = [
    wAffect,
    {
      id: 'morph-affect-state',
      name: 'MORPH Affect V4 权威心境状态',
      kind: 'artifact',
      state: affect ? affect.state : 'missing',
      health: !affect ? 'down' : (affect.state === 'ok' ? 'ok' : 'behind'),
      ageSeconds: affect?.ageSeconds ?? null,
      detail: affect
        ? (affect.v4Enabled
          ? `${affect.moodLabel} · Level ${affect.deadzoneLevel} · 热钩子 ${affect.counts?.active ?? 0} / 双边未决 ${affect.counts?.openNeedsBoth ?? 0}`
          : `${affect.moodLabel}（affect-v4.off）`)
        : '未读取到心境文件',
    },
    wWb,
  ];

  if (wAffect.health === 'down') {
    incidents.push(makeIncident('MORPH', 'affect-writer-down', 'warn', 'MORPH Affect V4 写入进程未运行', '心境状态不会随新事件自动更新，只能按时间衰减。', { component: 'morph-affect' }));
  }
  if (powertools.requests24h >= 10 && powertools.errorRatePct24h >= 15) {
    incidents.push(makeIncident('MORPH', 'llm-error-rate-high', 'warn', `24h 底模调用报错率偏高 (${powertools.errorRatePct24h}%)`, `近 24 小时共 ${powertools.error24h}/${powertools.requests24h} 次请求失败（常见为上游 429 限流或网关超时）。`, { component: 'gateway-panel' }));
  }

  const metrics = [
    metric('affect_tone', '当前心境 (V4)', affect ? `${affect.moodLabel} · L${affect.deadzoneLevel ?? 0}` : null, { group: 'affect', status: affect?.state === 'ok' ? 'ok' : 'warn' }),
    metric('affect_deadzone_level', 'Deadzone 档位', affect?.v4Enabled ? affect.deadzoneLevel : null, { group: 'affect' }),
    metric('affect_active_threads', '活跃情绪钩子', affect?.v4Enabled ? (affect.counts?.active ?? 0) : null, { unit: '条', group: 'affect' }),
    metric('affect_open_matters', '双边未决事项', affect?.v4Enabled ? (affect.counts?.openNeedsBoth ?? 0) : null, { unit: '项', group: 'affect', status: (affect?.counts?.openNeedsBoth ?? 0) > 0 ? 'ok' : 'ok' }),
    metric('affect_age_sec', '心境鲜度', affect?.ageSeconds ?? null, { unit: 's', group: 'affect', status: affect?.state === 'stale' ? 'warn' : 'ok' }),
    metric('llm_requests_24h', '24h 底模调用数', powertools.requests24h, { unit: '次', group: 'routing' }),
    metric('llm_error_rate_pct_24h', '24h 底模报错率', powertools.errorRatePct24h, { unit: '%', group: 'routing', status: powertools.errorRatePct24h >= 15 ? 'warn' : 'ok' }),
    metric('llm_latency_p50_ms', '24h 首字延迟 P50', powertools.latencyP50Ms, { unit: 'ms', group: 'routing' }),
    metric('llm_latency_p95_ms', '24h 首字延迟 P95', powertools.latencyP95Ms, { unit: 'ms', group: 'routing' }),
  ];

  const health = worstHealth([wAffect.health, affect ? (affect.state === 'ok' ? 'ok' : 'behind') : 'down', wWb.health]);
  return {
    id: 'MORPH',
    health,
    summary: affect
      ? `Affect V4 ${affect.moodLabel}（L${affect.deadzoneLevel ?? 0} · 热钩子 ${affect.counts?.active ?? 0}）· 24h 模型 ${powertools.requests24h} 次 / 错率 ${powertools.errorRatePct24h}%`
      : '心境状态未观测',
    layers: { source: 'present', deployed: wAffect.health === 'ok' ? 'present' : 'missing', loaded: affect?.state === 'ok' ? 'present' : 'unknown' },
    components,
    metrics,
    incidents,
    _affect: affect,
  };
}

function buildBeacon(ctx) {
  const { cfg, systemd, processes, relay, interconnect, nowMs } = ctx;
  const incidents = [];
  const cBeacon = unitComponent(systemd.units, 'argent-beacon.service', 'BEACON 独立 Relay 服务', { processes });
  const cPcMount = unitComponent(systemd.units, 'pcshare-mount.service', 'PC 只读挂载服务');
  const wConsumer = workerComponent(processes, 'relay-consumer', 'Relay 消费唤醒 Worker', 'relay-consumer.mjs', { dataDir: cfg.dataDir, logFile: 'relay-consumer.log', nowMs });
  const wTg = workerComponent(processes, 'telegram-bridge', 'Telegram 桥接', 'telegram-bridge.mjs', { dataDir: cfg.dataDir, hbFile: 'telegram-bridge', nowMs });
  const wComfy = workerComponent(processes, 'comfy-tunnel', 'PC ComfyUI 隧道', 'comfy-tunnel', { dataDir: cfg.dataDir, logFile: 'comfy-tunnel.log', nowMs });

  const onlineEps = interconnect.endpoints.filter((e) => e.online).length;
  const totalEps = interconnect.endpoints.length;

  const components = [
    cBeacon,
    wConsumer,
    wTg,
    wComfy,
    cPcMount,
  ];

  if (cBeacon.health === 'down' || relay.state !== 'ok') {
    incidents.push(makeIncident('BEACON', 'relay-host-down', 'crit', 'Relay 服务或队列数据库异常', '跨端留言板与异步任务派发通道不可用。', { component: 'argent-beacon.service' }));
  }
  if (wConsumer.health === 'down') {
    incidents.push(makeIncident('BEACON', 'relay-consumer-down', 'crit', 'Relay 消费器未运行', '发给本机的 Relay 任务会持续滞留 pending，无法自动唤醒处理。', { component: 'relay-consumer' }));
  }
  const headlessAge = relay.oldestPendingHeadlessSec ?? null;
  const headlessCnt = relay.pendingHeadless ?? 0;
  const humanWaitCnt = relay.pendingWaitingHuman ?? 0;
  if (headlessCnt > 0 && headlessAge != null && headlessAge >= cfg.thresholds.relayPendingAgeWarnSec) {
    const crit = headlessAge >= cfg.thresholds.relayPendingAgeCritSec;
    incidents.push(makeIncident('BEACON', 'relay-pending-stuck', crit ? 'warn' : 'info', `Relay 自动队列已滞留 ${Math.round(headlessAge / 60)} 分钟`, `当前 ${headlessCnt} 条 headless/legacy 自动任务 pending（另有 ${humanWaitCnt} 条人工/会话待阅消息已排除告警）。`, { component: 'relay-consumer' }));
  }

  const metrics = [
    metric('relay_pending', '全部待投递 (pending)', relay.pending, { unit: '条', group: 'relay', status: 'ok' }),
    metric('relay_pending_headless', '自动队列待领 (headless)', headlessCnt, { unit: '条', group: 'relay', status: headlessCnt > 3 ? 'warn' : 'ok' }),
    metric('relay_oldest_pending_headless_sec', '自动队列最老滞留', headlessAge, { unit: 's', group: 'relay', status: headlessAge != null && headlessAge >= cfg.thresholds.relayPendingAgeWarnSec ? 'warn' : 'ok', displayValue: headlessAge != null ? `${Math.round(headlessAge / 60)} 分钟` : '0（无卡滞）' }),
    metric('relay_pending_waiting_human', '人工/会话待阅', humanWaitCnt, { unit: '条', group: 'relay', status: 'muted' }),
    metric('relay_messages_total', '累计中继消息', relay.messages, { unit: '条', group: 'relay' }),
    metric('relay_handled_24h', '24h 已结算任务', relay.handled24h ?? 0, { unit: '条', group: 'relay' }),
    metric('relay_discarded_total', '累计丢弃 (discarded)', relay.delivery?.discarded ?? 0, { unit: '条', group: 'relay' }),
    metric('endpoints_online', '活跃在线端', onlineEps, { unit: `/${totalEps}`, group: 'fleet', status: onlineEps > 0 ? 'ok' : 'warn', displayValue: `${onlineEps} / ${totalEps}` }),
    metric('tg_heartbeat_age_sec', 'TG 心跳鲜度', wTg.ageSeconds, { unit: 's', group: 'channels', status: wTg.health === 'ok' ? 'ok' : 'warn' }),
  ];

  const health = worstHealth([cBeacon.health, wConsumer.health, relay.state === 'ok' ? 'ok' : 'down', wTg.health]);
  return {
    id: 'BEACON',
    health,
    summary: `Relay 正常（待投递 ${relay.pending} · 24h 结算 ${relay.handled24h ?? 0}）· 活跃端 ${onlineEps}/${totalEps} 在线`,
    layers: { source: 'present', deployed: cBeacon.health === 'ok' ? 'present' : 'missing', loaded: relay.state === 'ok' ? 'present' : 'missing' },
    components,
    metrics,
    incidents,
  };
}

function buildPulse(ctx) {
  const { cfg, systemd, processes, host, hygiene, storeStats, collectMs, nowMs } = ctx;
  const incidents = [];
  const cMcp = unitComponent(systemd.units, 'argent-memory-mcp.service', 'Agent Memory MCP 服务', { processes });
  const cCollectorTimer = unitComponent(systemd.units, 'argent-pulse-collector.timer', 'PULSE 5m 时序采集定时器', { kind: 'timer' });
  const cCaddy = unitComponent(systemd.units, 'caddy.service', 'Caddy HTTPS 反向代理');
  const wHb = workerComponent(processes, 'argent-heartbeat', 'argent-host 心跳上报 Worker', 'argent-heartbeat.py', { dataDir: cfg.dataDir, logFile: 'argent-heartbeat.log', nowMs });
  const wSvWatch = workerComponent(processes, 'sv-watch', 'argent-host 守望告警 Worker', 'sv-watch.mjs', { dataDir: cfg.dataDir, logFile: 'sv-watch.log', nowMs });

  const mcpMaxMB = cMcp.memMaxMB || 1536;
  const mcpHighMB = cMcp.memHighMB || Math.round(mcpMaxMB * 0.83);
  const mcpWarnMB = Math.round(mcpHighMB * 0.85);

  const components = [
    cMcp,
    cCollectorTimer,
    cCaddy,
    wHb,
    wSvWatch,
    {
      id: 'pulse-telemetry-sqlite',
      name: 'PULSE 时序审计库 (WAL)',
      kind: 'artifact',
      state: storeStats ? 'ready' : 'initializing',
      health: storeStats ? 'ok' : 'unobserved',
      detail: storeStats ? `${storeStats.dbMB} MB (+WAL ${storeStats.walMB} MB) · ${storeStats.rawSamples} 点 / ${storeStats.auditEvents} 审计` : '首次采集写入中',
    },
  ];

  if (cMcp.health === 'down') {
    incidents.push(makeIncident('PULSE', 'mcp-down', 'crit', 'argent-memory-mcp 服务未运行', 'Gemini / Antigravity 跨端记忆检索与 PULSE 聚合接口不可用。', { component: 'argent-memory-mcp.service' }));
  }
  if (cMcp.rssMB != null && cMcp.rssMB > mcpWarnMB) {
    incidents.push(makeIncident('PULSE', 'mcp-rss-high', 'warn', `MCP 进程内存偏高 (${cMcp.rssMB} / ${mcpMaxMB} MB)`, `已超过 cgroup MemoryHigh (${mcpHighMB} MB) 的 85% 预警线，需关注内存增长或重启释放。`, { component: 'argent-memory-mcp.service' }));
  }
  if (host.diskUsedPct != null && host.diskUsedPct >= cfg.thresholds.diskWarnPct) {
    incidents.push(makeIncident('PULSE', 'disk-high', host.diskUsedPct >= cfg.thresholds.diskCritPct ? 'crit' : 'warn', `主机根磁盘使用率达 ${host.diskUsedPct}%`, `剩余空间 ${host.diskFreeGB} GB，建议检查日志膨胀或运行 ATLAS 治理。`, { component: 'host-disk' }));
  }
  if (host.memUsedPct != null && host.memUsedPct >= cfg.thresholds.memWarnPct) {
    incidents.push(makeIncident('PULSE', 'mem-high', 'warn', `主机内存使用率达 ${host.memUsedPct}%`, `可用内存仅 ${host.memAvailMB} MB，高负载时可能触发 Swap 抖动。`, { component: 'host-memory' }));
  }
  if (systemd.failedUnits.length > 0) {
    incidents.push(makeIncident('PULSE', 'systemd-failed-units', 'warn', `检测到 ${systemd.failedUnits.length} 个失败 systemd 单元`, `失败单元：${systemd.failedUnits.map((u) => u.unit).join(', ')}。`, { component: 'systemd' }));
  }

  const metrics = [
    metric('mcp_rss_mb', 'MCP 服务内存', cMcp.rssMB, { unit: 'MB', group: 'self', status: cMcp.rssMB != null && cMcp.rssMB > mcpWarnMB ? 'warn' : 'ok', threshold: `<= ${mcpWarnMB} MB (上限 ${mcpMaxMB} MB)` }),
    metric('collector_ms', '单次全量巡检耗时', collectMs, { unit: 'ms', group: 'self', status: collectMs > 5000 ? 'warn' : 'ok' }),
    metric('host_load1', '主机 1m 负载', host.load1, { unit: '', group: 'host', status: host.load1 > host.cpus * 1.5 ? 'warn' : 'ok', displayValue: `${host.load1 ?? '—'} (${host.cpus} 核)` }),
    metric('host_mem_used_pct', '主机内存使用率', host.memUsedPct, { unit: '%', group: 'host', status: host.memUsedPct >= cfg.thresholds.memWarnPct ? 'warn' : 'ok', displayValue: `${host.memUsedPct ?? '—'}% (余 ${host.memAvailMB ?? '?'} MB)` }),
    metric('host_swap_used_pct', 'Swap 使用率', host.swapUsedPct, { unit: '%', group: 'host', status: host.swapUsedPct >= cfg.thresholds.swapWarnPct ? 'warn' : 'ok' }),
    metric('host_disk_used_pct', '磁盘使用率', host.diskUsedPct, { unit: '%', group: 'host', status: host.diskUsedPct >= cfg.thresholds.diskWarnPct ? 'warn' : 'ok', displayValue: `${host.diskUsedPct ?? '—'}% (余 ${host.diskFreeGB ?? '?'} GB)` }),
    metric('hygiene_drift_count', '卫生漂移待清理项', hygiene.length, { unit: '项', group: 'hygiene', status: hygiene.length > 0 ? 'warn' : 'ok' }),
    metric('telemetry_db_mb', '时序库体积', storeStats?.dbMB ?? null, { unit: 'MB', group: 'self' }),
  ];

  const health = worstHealth([
    cMcp.health,
    cCaddy.health,
    host.diskUsedPct >= cfg.thresholds.diskCritPct ? 'degraded' : (host.diskUsedPct >= cfg.thresholds.diskWarnPct ? 'attention' : 'ok'),
    systemd.failedUnits.length > 0 ? 'attention' : 'ok',
  ]);
  return {
    id: 'PULSE',
    health,
    summary: `MCP ${cMcp.rssMB ?? '?'}/${mcpMaxMB} MB · 磁盘 ${host.diskUsedPct ?? '?'}% (余 ${host.diskFreeGB ?? '?'} GB) · 内存 ${host.memUsedPct ?? '?'}% · 漂移 ${hygiene.length} 项`,
    layers: { source: 'present', deployed: cMcp.health === 'ok' ? 'present' : 'missing', loaded: 'present' },
    components,
    metrics,
    incidents,
  };
}

const GATE_CORE_FILES = Object.freeze(['gate-core.mjs', 'draft-box.mjs', 'adapters.mjs', 'gate-cli.mjs']);
const GATE_VALID_STATUSES = new Set(['simmering', 'reawakened', 'sent', 'promoted_to_cabinet', 'discarded', 'expired']);
const GATE_LEAK_KEY_RE = /"(?:draftText|restraintNote|targetId)"\s*:/;
const GATE_SECRET_RE = /(?:\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}|\d{8,11}:[A-Za-z0-9_-]{30,})\b|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/;

function probeExpressionGate(dataDir, nowMs) {
  const gateDir = path.join(dataDir, 'expression-gate');
  if (!statSafe(gateDir).isDir) {
    return {
      present: false,
      state: 'unobserved',
      health: 'unobserved',
      checksPassed: 0,
      checksTotal: 6,
      missingCoreFiles: [...GATE_CORE_FILES],
      totalDrafts: null,
      simmeringCount: null,
      staleSimmeringCount: 0,
      evaluated7d: 0,
      sent7d: 0,
      stashed7d: 0,
      dropped7d: 0,
      aegisBlocked7d: 0,
      restraintRate7d: null,
      corruptedLines: 0,
      indexSynced: false,
      leakFindingsCount: 0,
      lastEventAt: null,
      detail: '未部署 expression-gate 目录',
      incidents: [],
    };
  }

  const missingCoreFiles = GATE_CORE_FILES.filter((f) => {
    const st = statSafe(path.join(gateDir, f));
    return !(st.isFile && st.size > 0);
  });
  const coreReady = missingCoreFiles.length === 0;

  const gateDataDir = path.join(gateDir, 'data');
  const dataReady = statSafe(gateDataDir).isDir;
  const ledgerPath = path.join(gateDataDir, 'drafts.jsonl');
  const indexPath = path.join(gateDataDir, 'index.json');
  const eventsPath = path.join(gateDataDir, 'gate-events.jsonl');

  // Fold drafts.jsonl strictly for non-sensitive metadata/counts (never copy draftText/restraintNote/targetId)
  const draftsMeta = new Map();
  let corruptedLines = 0;
  try {
    if (statSafe(ledgerPath).isFile) {
      const raw = fs.readFileSync(ledgerPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let rec;
        try { rec = JSON.parse(trimmed); } catch { corruptedLines += 1; continue; }
        if (!rec || typeof rec !== 'object') { corruptedLines += 1; continue; }
        if (rec.op === 'create' && rec.id && rec.record && typeof rec.record === 'object') {
          const r = rec.record;
          draftsMeta.set(String(rec.id), {
            status: String(r.status || 'simmering'),
            updatedAt: Number(r.updatedAt) || Number(r.createdAt) || Number(rec.at) || 0,
          });
        } else if (rec.op === 'transition' && rec.id && draftsMeta.has(String(rec.id))) {
          if (!GATE_VALID_STATUSES.has(rec.to)) {
            corruptedLines += 1;
            continue;
          }
          const d = draftsMeta.get(String(rec.id));
          d.status = rec.to;
          d.updatedAt = Number(rec.at) || d.updatedAt;
        } else if (rec.op === 'note' && rec.id && draftsMeta.has(String(rec.id))) {
          const d = draftsMeta.get(String(rec.id));
          d.updatedAt = Number(rec.at) || d.updatedAt;
        } else {
          corruptedLines += 1;
        }
      }
    }
  } catch { corruptedLines += 1; }

  const totalDrafts = draftsMeta.size;
  let simmeringCount = 0;
  let staleSimmeringCount = 0;
  const staleCutoff = nowMs - 72 * 3600_000;
  for (const d of draftsMeta.values()) {
    if (d.status === 'simmering') {
      simmeringCount += 1;
      if (d.updatedAt > 0 && d.updatedAt < staleCutoff) staleSimmeringCount += 1;
    }
  }

  // Check index.json presence, sync, and zero-leak boundary
  let indexRaw = '';
  let indexObj = null;
  let leakFindingsCount = 0;
  try {
    if (statSafe(indexPath).isFile) {
      indexRaw = fs.readFileSync(indexPath, 'utf8');
      indexObj = JSON.parse(indexRaw);
      if (GATE_LEAK_KEY_RE.test(indexRaw) || GATE_SECRET_RE.test(indexRaw)) {
        leakFindingsCount += 1;
      }
    }
  } catch { indexObj = null; }
  const indexSynced = indexObj != null
    ? (Number(indexObj.totalDrafts) === totalDrafts && Number(indexObj.byStatus?.simmering ?? 0) === simmeringCount)
    : (totalDrafts === 0);

  // Scan gate-events.jsonl (last 7d window + leak check)
  let evaluated7d = 0;
  let sent7d = 0;
  let stashed7d = 0;
  let dropped7d = 0;
  let aegisBlocked7d = 0;
  let lastEventMs = 0;
  const sevenDaysAgo = nowMs - 7 * 86400_000;
  try {
    if (statSafe(eventsPath).isFile) {
      const evRaw = fs.readFileSync(eventsPath, 'utf8');
      if (GATE_LEAK_KEY_RE.test(evRaw) || GATE_SECRET_RE.test(evRaw)) {
        leakFindingsCount += 1;
      }
      for (const line of evRaw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev;
        try { ev = JSON.parse(trimmed); } catch { corruptedLines += 1; continue; }
        if (!ev || typeof ev !== 'object') { corruptedLines += 1; continue; }
        const ts = typeof ev.at === 'number' ? ev.at : Date.parse(ev.at || '');
        if (Number.isFinite(ts) && ts > lastEventMs) lastEventMs = ts;
        if (Number.isFinite(ts) && ts >= sevenDaysAgo) {
          evaluated7d += 1;
          if (ev.decision === 'send_now' || ev.allowSend === true) sent7d += 1;
          else if (ev.decision === 'block_aegis' || String(ev.reasonCode || '').startsWith('aegis_')) aegisBlocked7d += 1;
          else if (ev.decision === 'drop_silent') dropped7d += 1;
          else stashed7d += 1;
        }
      }
    }
  } catch { corruptedLines += 1; }

  const restrained7d = stashed7d + dropped7d + aegisBlocked7d;
  const restraintRate7d = evaluated7d > 0 ? Math.round((restrained7d / evaluated7d) * 100) : null;
  const overRestrained = evaluated7d >= 5 && restraintRate7d != null && restraintRate7d >= 95;
  const staleBacklog = staleSimmeringCount >= 5;

  const checks = [
    coreReady,
    dataReady,
    corruptedLines === 0,
    indexSynced,
    leakFindingsCount === 0,
    !overRestrained && aegisBlocked7d === 0,
  ];
  const checksPassed = checks.filter(Boolean).length;
  const checksTotal = checks.length;

  const gateIncidents = [];
  if (leakFindingsCount > 0) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-privacy-leak',
      'crit',
      '表达门控非敏索引/遥测触发隐私边界告警',
      `index.json 或 gate-events.jsonl 检测到 ${leakFindingsCount} 处疑似敏感键或凭据片段，请立即复核并重建索引。`,
      { component: 'volition-expression-gate' },
    ));
  }
  if (!coreReady) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-missing-core',
      'warn',
      `表达门控缺少 ${missingCoreFiles.length} 个核心模块`,
      `缺失文件：${missingCoreFiles.join(', ')}。`,
      { component: 'volition-expression-gate' },
    ));
  }
  if (corruptedLines > 0) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-corrupted-ledger',
      'warn',
      `表达门控账本存在 ${corruptedLines} 条损坏行`,
      'drafts.jsonl 或 gate-events.jsonl 存在无法解析或非法状态转换记录，建议运行 gate-cli.mjs doctor 核查。',
      { component: 'volition-expression-gate' },
    ));
  }
  if (!indexSynced) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-index-drift',
      'warn',
      '表达门控 index.json 与草稿账本计数漂移',
      `账本实际 ${totalDrafts} 条（静置 ${simmeringCount}），索引记录 ${indexObj?.totalDrafts ?? '缺失'} 条。`,
      { component: 'volition-expression-gate' },
    ));
  }
  if (aegisBlocked7d > 0) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-aegis-blocks',
      'warn',
      `表达门控近 7 天触发 ${aegisBlocked7d} 次 AEGIS 硬拦截`,
      '检测到跨受众/私密内容企图流向公开通道并被 AEGIS fail-closed 拦截，建议抽查调用来源。',
      { component: 'volition-expression-gate' },
    ));
  }
  if (overRestrained) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-over-restrained',
      'warn',
      `表达门控 7 天克制率达 ${restraintRate7d}%（${restrained7d}/${evaluated7d}）`,
      '主动表达几乎全部被拦下，疑似阈值过严、静默上限卡住或冷却配置过紧。',
      { component: 'volition-expression-gate' },
    ));
  }
  if (staleBacklog) {
    gateIncidents.push(makeIncident(
      'VOLITION',
      'expression-gate-stale-backlog',
      'info',
      `未发草稿箱有 ${staleSimmeringCount} 条静置超过 72 小时`,
      '建议回顾「想了想算了」草稿箱，选择旧事重提、移入银饰柜或归档清理。',
      { component: 'volition-expression-gate' },
    ));
  }

  let health = 'ok';
  let state = 'ok';
  if (leakFindingsCount > 0 || !coreReady || corruptedLines > 0) {
    health = 'degraded';
    state = 'degraded';
  } else if (!indexSynced || aegisBlocked7d > 0 || overRestrained || staleBacklog || !dataReady) {
    health = 'attention';
    state = 'attention';
  }

  const rateText = evaluated7d > 0 ? `7天评估 ${evaluated7d} 次（克制 ${restraintRate7d}%）` : '7天 0 次评估';
  const detail = `自检 ${checksPassed}/${checksTotal} · 静置 ${simmeringCount}/${totalDrafts} 条 · ${rateText} · ${corruptedLines} 损坏 / ${aegisBlocked7d} 拦截`;

  return {
    present: true,
    state,
    health,
    checksPassed,
    checksTotal,
    missingCoreFiles,
    totalDrafts,
    simmeringCount,
    staleSimmeringCount,
    evaluated7d,
    sent7d,
    stashed7d,
    dropped7d,
    aegisBlocked7d,
    restraintRate7d,
    corruptedLines,
    indexSynced,
    leakFindingsCount,
    lastEventAt: lastEventMs > 0 ? new Date(lastEventMs).toISOString() : null,
    detail,
    incidents: gateIncidents,
  };
}

function buildVolition(ctx) {
  const { cfg, processes, nowMs } = ctx;
  const incidents = [];
  const wSelfWake = workerComponent(processes, 'self-wake-worker', 'VOLITION 自醒调度 Worker', 'self-wake-worker.mjs', { dataDir: cfg.dataDir, logFile: 'self-wake-worker.log', nowMs });

  const vBase = path.join(cfg.dataDir, 'volition');
  const vCfg = readJsonSafe(path.join(vBase, 'config.json')) || {};
  const vState = readJsonSafe(path.join(vBase, 'state.json'));
  const activeSelf = readJsonSafe(path.join(vBase, 'active-self.json')) || {};
  const cstDay = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
  const maxRuns = Number.isInteger(vCfg.maxRunsPerDay) ? vCfg.maxRunsPerDay : 3;

  let runsToday = 0; let obsRunsToday = 0; let fallbacks7d = 0; let consecutiveFallbacks = 0;
  let lastAction = null; let lastAtMs = 0;
  const jTail = readTailText(path.join(vBase, 'journal.jsonl'), 65536);
  if (jTail) {
    const parsed = jTail.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const isFb = (o) => o && (o.outcome === 'failed' || String(o.summary || '').includes('决策阶段异常安全回退休息'));
    for (const o of parsed) {
      const t = typeof o.at === 'number' ? o.at : Date.parse(o.at || '');
      const day = o.day || (Number.isFinite(t) ? new Date(t + 8 * 3600_000).toISOString().slice(0, 10) : '');
      if (day === cstDay) {
        runsToday += 1;
        if (o.opportunityKind === 'observation' || o.capability === 'volition:health_check') obsRunsToday += 1;
      }
      if (Number.isFinite(t) && nowMs - t <= 7 * 86400_000 && isFb(o)) fallbacks7d += 1;
    }
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      if (isFb(parsed[i])) consecutiveFallbacks += 1; else break;
    }
    const last = parsed[parsed.length - 1];
    if (last) {
      const t = typeof last.at === 'number' ? last.at : Date.parse(last.at || '');
      if (Number.isFinite(t)) lastAtMs = t;
      lastAction = { capability: last.capability || null, at: Number.isFinite(t) ? new Date(t).toISOString() : null, outcome: last.outcome || null };
    }
  }

  let activeFindings = 0;
  try {
    const artDir = path.join(vBase, 'artifacts');
    const files = fs.readdirSync(artDir).filter((n) => /^health-.*\.json$/.test(n)).sort().reverse();
    if (files.length) {
      const h = readJsonSafe(path.join(artDir, files[0]));
      const list = Array.isArray(h?.findings) ? h.findings : [];
      activeFindings = list.filter((f) => {
        if (!f || typeof f !== 'object') return false;
        const st = String(f.status || 'open').toLowerCase();
        if (st !== 'open' && st !== 'active') return false;
        if (Number.isFinite(Number(f.expiresAt)) && Number(f.expiresAt) > 0 && Number(f.expiresAt) < nowMs) return false;
        return true;
      }).length;
    }
  } catch { /* ignore */ }

  const aoiDir = path.join(cfg.svDataDir, 'plugins/always-on-intent/data');
  const aoiSettings = readJsonSafe(path.join(aoiDir, 'plugin-settings.json'));
  const aoiAudit = readJsonSafe(path.join(aoiDir, 'engine/audit-state.json'));
  const aoiRulebook = readJsonSafe(path.join(aoiDir, 'engine/rulebook.json'));
  const fastOn = Boolean(aoiSettings?.initialized && aoiSettings?.sensorEnabled);
  const fastRules = Array.isArray(aoiRulebook?.rules) ? aoiRulebook.rules.length : null;
  const fastAudits = Number.isInteger(aoiAudit?.totalAuditsCompleted) ? aoiAudit.totalAuditsCompleted : 0;
  const fastErr = aoiAudit?.lastAuditError ? String(aoiAudit.lastAuditError).slice(0, 120) : null;

  const enabled = typeof vCfg.enabled === 'boolean' ? vCfg.enabled : null;
  const paused = vState?.paused === true;
  const staleHours = lastAtMs > 0 ? Math.max(0, Number(((nowMs - lastAtMs) / 3600_000).toFixed(1))) : null;
  const r2Stalled = enabled === true && !paused && staleHours !== null && staleHours > cfg.thresholds.r2StaleHours;
  const intentionsCount = Array.isArray(vState?.intentions) ? vState.intentions.length : 0;
  const selfProposalsCount = Array.isArray(activeSelf?.recentProposals) ? activeSelf.recentProposals.length : 0;
  const gate = probeExpressionGate(cfg.dataDir, nowMs);

  const components = [
    wSelfWake,
    {
      id: 'volition-r2-slowloop',
      name: 'R2 慢循环自主内核',
      kind: 'plugin',
      state: paused ? 'paused' : (enabled === false ? 'disabled' : (r2Stalled ? 'stalled' : 'ok')),
      health: paused ? 'paused' : (enabled === false ? 'paused' : ((r2Stalled || consecutiveFallbacks >= 2) ? 'degraded' : 'ok')),
      detail: `今日 ${runsToday}/${maxRuns} · rev ${vState?.revision ?? '?'} · 最近 ${staleHours != null ? `${staleHours}h 前` : '无记录'}`,
    },
    {
      id: 'volition-always-on-intent',
      name: '常驻主动意图快循环 (AOI)',
      kind: 'plugin',
      state: fastOn ? (fastErr ? 'audit_error' : 'running') : 'disabled',
      health: !aoiSettings ? 'unobserved' : (!fastOn ? 'paused' : (fastErr ? 'degraded' : 'ok')),
      detail: `${fastRules ?? '?'} 规则 · 审计 ${fastAudits} 次${fastErr ? ' · 有错' : ' · 0 错'}`,
    },
    {
      id: 'volition-expression-gate',
      name: '跨端表达门控与草稿箱 (P2-27)',
      kind: 'plugin',
      state: gate.state,
      health: gate.health,
      detail: gate.detail,
    },
  ];

  if (r2Stalled) {
    incidents.push(makeIncident('VOLITION', 'r2-stalled', 'warn', `VOLITION R2 慢循环已 ${staleHours} 小时未运行`, '定时自醒与生活反思停摆，建议检查 self-wake-worker 与模型路由。', { component: 'volition-r2-slowloop' }));
  }
  if (consecutiveFallbacks >= 2) {
    incidents.push(makeIncident('VOLITION', 'r2-consecutive-fallback', 'warn', `VOLITION R2 连续异常回退 ${consecutiveFallbacks} 次`, '慢循环模型决策连续解析/调用失败，已安全退回休息。', { component: 'volition-r2-slowloop' }));
  }
  if (fastErr) {
    incidents.push(makeIncident('VOLITION', 'aoi-audit-error', 'warn', 'AOI 快循环 SM-C 审计报错', `最近一次主动意图审计失败：${fastErr}`, { component: 'volition-always-on-intent' }));
  }
  for (const gi of gate.incidents) incidents.push(gi);

  const metrics = [
    metric('r2_runs_today', '今日慢节拍', runsToday, { unit: `/${maxRuns}`, group: 'slow_loop', displayValue: `${runsToday}/${maxRuns}` }),
    metric('r2_obs_runs_today', '今日巡检槽位', obsRunsToday, { unit: '次', group: 'slow_loop' }),
    metric('r2_freshness_hours', '慢循环鲜度', staleHours, { unit: 'h', group: 'slow_loop', status: r2Stalled ? 'bad' : 'ok', displayValue: staleHours != null ? `${staleHours}h 前` : '无记录' }),
    metric('r2_fallbacks_7d', '7天异常回退', fallbacks7d, { unit: '次', group: 'slow_loop', status: fallbacks7d > 2 ? 'warn' : 'ok' }),
    metric('intentions_active', '活跃跨班次意向', intentionsCount, { unit: '条', group: 'autonomy' }),
    metric('self_proposals', '自我迭代提案', selfProposalsCount, { unit: '条', group: 'autonomy' }),
    metric('active_findings', '巡检待关注', activeFindings, { unit: '项', group: 'inspection', status: activeFindings > 0 ? 'warn' : 'ok' }),
    metric('fast_loop_rules', '快循环活跃规则', fastRules, { unit: '条', group: 'fast_loop' }),
    metric('fast_loop_audits', '快循环 SM-C 审计', fastAudits, { unit: '次', group: 'fast_loop', status: fastErr ? 'bad' : 'ok', displayValue: `${fastAudits} 次 / ${fastErr ? '有错' : '0 错'}` }),
    metric('aoi_audit_errors', 'AOI 审计报错数', fastErr ? 1 : 0, { unit: '次', group: 'fast_loop', status: fastErr ? 'bad' : 'ok' }),
    metric('gate_doctor_checks', '表达门控自检', gate.present ? gate.checksPassed : null, {
      unit: `/${gate.checksTotal}`,
      group: 'expression_gate',
      status: !gate.present ? 'ok' : (gate.health === 'degraded' ? 'bad' : (gate.health === 'attention' ? 'warn' : 'ok')),
      displayValue: gate.present ? `${gate.checksPassed}/${gate.checksTotal}` : '未部署',
      threshold: '6/6 通过',
    }),
    metric('gate_simmering_drafts', '静置草稿箱', gate.simmeringCount, {
      unit: '条',
      group: 'expression_gate',
      status: gate.staleSimmeringCount >= 5 ? 'warn' : 'ok',
      displayValue: gate.simmeringCount == null ? '—' : (gate.staleSimmeringCount > 0 ? `${gate.simmeringCount} 条 (${gate.staleSimmeringCount} 超72h)` : `${gate.simmeringCount} 条`),
      threshold: '超72h < 5 条',
    }),
    metric('gate_restraint_rate_7d', '门控7天克制率', gate.restraintRate7d, {
      unit: '%',
      group: 'expression_gate',
      status: gate.evaluated7d >= 5 && gate.restraintRate7d != null && gate.restraintRate7d >= 95 ? 'warn' : 'ok',
      displayValue: gate.evaluated7d > 0 ? `${gate.restraintRate7d}% (${gate.stashed7d + gate.dropped7d + gate.aegisBlocked7d}/${gate.evaluated7d})` : '暂无评估',
      threshold: '< 95% (样本>=5)',
    }),
    metric('gate_aegis_blocks_7d', '门控7天 AEGIS 硬拦截', gate.aegisBlocked7d, {
      unit: '次',
      group: 'expression_gate',
      status: gate.aegisBlocked7d > 0 ? 'warn' : 'ok',
      threshold: '0 次',
    }),
    metric('gate_corrupted_lines', '门控账本损坏行', gate.corruptedLines, {
      unit: '行',
      group: 'expression_gate',
      status: gate.corruptedLines > 0 ? 'bad' : 'ok',
      threshold: '0 行',
    }),
  ];

  const health = worstHealth([wSelfWake.health, ...components.map((c) => c.health), activeFindings > 0 ? 'attention' : 'ok']);
  return {
    id: 'VOLITION',
    health,
    summary: incidents.length
      ? `需关注：${incidents.map((i) => i.title).join('；')}`
      : `双节拍正常｜R2 今日 ${runsToday}/${maxRuns} · 快循环 ${fastRules ?? '?'} 规则 / ${fastAudits} 审计 / 0 错${gate.present ? ` · 表达门控 ${gate.checksPassed}/${gate.checksTotal} (静置 ${gate.simmeringCount})` : ''}`,
    layers: { source: vState ? 'present' : 'missing', deployed: wSelfWake.health === 'ok' ? 'present' : 'missing', loaded: typeof enabled === 'boolean' ? 'present' : 'unknown' },
    components,
    metrics,
    incidents,
    _volitionRaw: {
      state: toLegacyHealth(health),
      enabled,
      paused,
      revision: vState?.revision,
      counts: { intentions: intentionsCount, opportunities: Array.isArray(vState?.opportunities) ? vState.opportunities.length : 0, selfProposals: selfProposalsCount },
      slowLoop: { runsToday, maxRunsPerDay: maxRuns, runsTodayLabel: `${runsToday}/${maxRuns}`, fallbacks7d, consecutiveFallbacks, staleHours, freshnessLabel: staleHours == null ? '无记录' : (r2Stalled ? `停摆(${staleHours}h)` : `正常(${staleHours}h前)`) },
      fastLoop: aoiSettings ? { state: fastOn ? 'running' : 'disabled', ruleCount: fastRules, auditsCompleted: fastAudits, lastAuditError: fastErr, auditsLabel: `${fastAudits}次 / ${fastErr ? '有错' : '0错'}` } : null,
      lastTickAt: vState?.lastTickAt || vState?.updatedAt || lastAction?.at || null,
      lastAction,
      inspection: { activeFindingsCount: activeFindings },
      expressionGate: gate.present ? {
        health: gate.health,
        checksPassed: gate.checksPassed,
        checksTotal: gate.checksTotal,
        totalDrafts: gate.totalDrafts,
        simmeringCount: gate.simmeringCount,
        staleSimmeringCount: gate.staleSimmeringCount,
        evaluated7d: gate.evaluated7d,
        restraintRate7d: gate.restraintRate7d,
        aegisBlocked7d: gate.aegisBlocked7d,
        corruptedLines: gate.corruptedLines,
        indexSynced: gate.indexSynced,
        leakFindingsCount: gate.leakFindingsCount,
        lastEventAt: gate.lastEventAt,
      } : null,
    },
  };
}

function scanHygieneDrift({ cfg, systemd, interconnect }) {
  const items = [];
  for (const t of systemd.suspiciousTimers) {
    items.push({
      id: `hygiene:timer:${t}`,
      category: 'systemd_leftover',
      severity: 'info',
      title: `遗留一次性定时器：${t}`,
      detail: '历史热修/排空重启留下的带日期定时器仍挂在 systemd 列表里，确认无用后可清理。',
    });
  }
  for (const r of interconnect.retiredEndpoints) {
    items.push({
      id: `hygiene:retired_endpoint:${r.endpoint}`,
      category: 'retired_endpoint',
      severity: 'info',
      title: `已退役端点仍留在心跳表：${r.endpoint} (${r.host || 'unknown'})`,
      detail: `已离线 ${r.ageSeconds != null ? `${Math.round(r.ageSeconds / 3600)} 小时` : '长期'}；Host 运行时已清盘，建议从 heartbeat 表清理历史行。`,
    });
  }
  const cf = readJsonSafe(path.join(cfg.repoDir, 'argent/lantern/core/core_facts.json'));
  if (Array.isArray(cf?.facts)) {
    for (const f of cf.facts) {
      if (f && typeof f.fact === 'string' && /当前活跃三端为\s*Host/.test(f.fact)) {
        items.push({
          id: `hygiene:core_facts:${f.id || 'stale'}`,
          category: 'stale_core_fact',
          severity: 'info',
          title: `核心事实卡 ${f.id || ''} 仍写着「活跃三端为 Host」`,
          detail: '实际主宿主已切换为 argent-host，Host 运行时已清盘（P0-23），建议更新 core_facts.json。',
        });
      }
    }
  }
  const pm = readJsonSafe(path.join(cfg.repoDir, 'argent/polaris/core/asset-manifest.json'));
  const pPrimary = Array.isArray(pm?.assets) ? pm.assets.find((a) => a && a.asset_id === 'persona.primary') : null;
  if (pPrimary && typeof pPrimary.path === 'string' && pPrimary.path.includes('v1.8')) {
    items.push({
      id: 'hygiene:polaris_manifest_v18',
      category: 'stale_manifest',
      severity: 'info',
      title: 'POLARIS asset-manifest.json 仍指向旧人格 v1.8',
      detail: 'AGENTS.md 与运行端已切至 v1.9，建议同步更新 asset-manifest.json 与对应单测。',
    });
  }
  const logsDir = path.join(cfg.dataDir, 'logs');
  try {
    for (const name of fs.readdirSync(logsDir)) {
      if (!name.endsWith('.log')) continue;
      const st = statSafe(path.join(logsDir, name));
      const mb = st.size / 1048576;
      if (mb >= cfg.thresholds.oversizedLogMB) {
        items.push({
          id: `hygiene:log_size:${name}`,
          category: 'oversized_log',
          severity: 'info',
          title: `日志文件偏大：${name} (${mb.toFixed(1)} MB)`,
          detail: `超过 ${cfg.thresholds.oversizedLogMB} MB 建议轮转阈值，建议纳入 logrotate。`,
        });
      }
    }
  } catch { /* ignore */ }

  return items;
}

function buildFinOps(cfg, powertools) {
  const bal = readJsonSafe(path.join(cfg.svDataDir, 'balance-ledger.json'));
  const accounts = [];
  if (bal && bal.accounts && typeof bal.accounts === 'object') {
    for (const [id, a] of Object.entries(bal.accounts)) {
      if (!a || typeof a !== 'object') continue;
      const spentToday = (typeof a.dayStartBalance === 'number' && typeof a.lastBalance === 'number')
        ? Number(Math.max(0, a.dayStartBalance + (Number(a.dayToppedUp) || 0) - a.lastBalance).toFixed(4))
        : null;
      accounts.push({
        id,
        label: a.label || id,
        currency: a.currency || 'USD',
        lastBalance: a.lastBalance ?? null,
        spentToday,
        lastObservedAt: a.lastObservedAt || null,
      });
    }
  }
  return {
    ...powertools,
    accounts,
  };
}

export async function collectPulseSnapshot(overrides = {}, { storeStats = null, diskForecast = null } = {}) {
  const t0 = Date.now();
  const cfg = resolvePulseConfig(overrides);
  const nowMs = Date.now();
  const registry = readJsonSafe(cfg.registryPath);

  const systemd = probeSystemdUnits();
  const processes = probeProcesses();
  const host = probeHostResources(cfg.root);
  if (diskForecast && diskForecast.available && diskForecast.gbPerDay > 0.01 && host.diskFreeGB != null) {
    host.diskDaysToFullEst = Math.round(host.diskFreeGB / diskForecast.gbPerDay);
    host.diskGbPerDay = diskForecast.gbPerDay;
  } else {
    host.diskDaysToFullEst = null;
    host.diskGbPerDay = diskForecast?.gbPerDay ?? null;
  }

  const svToken = readLocalSvToken(cfg.svDataDir);
  const svHeaders = svToken ? { 'X-Argent-Token': svToken } : {};

  const [recallSock, embSock, svHealth, svLantern, svDejavu, svHmm] = await Promise.all([
    probeUnixSocket(cfg.recallSocketPath),
    probeUnixSocket(cfg.embeddingSocketPath),
    probeLocalJson(`${cfg.svHealthUrl}/api/health`),
    probeLocalJson(`${cfg.svHealthUrl}/api/lantern/status`, 2000, svHeaders),
    probeLocalJson(`${cfg.svHealthUrl}/api/p/dejavu/status`, 2000, svHeaders),
    probeLocalJson(`${cfg.svHealthUrl}/api/echo/hmm/state`, 2000, svHeaders),
  ]);

  const sockets = { recall: recallSock, embedding: embSock };
  const powertools = readPowertoolsWindow(cfg.svDataDir, { nowMs, windowHours: 24 });
  const relay = readRelayDbStats(cfg.relayDbPath, nowMs);
  const interconnect = readInterconnectDb(cfg.interconnectDbPath, nowMs);
  const backups = readBackupStatus(cfg.dataDir, nowMs, cfg.thresholds);
  const syncWm = readJsonSafe(path.join(cfg.dataDir, 'sync-watermarks.json'));
  const hygiene = scanHygieneDrift({ cfg, systemd, interconnect });

  const ctx = {
    cfg, nowMs, registry, systemd, processes, host, sockets,
    svHealth, svLantern, svDejavu, svHmm, powertools, relay, interconnect, backups, syncWm, hygiene,
    storeStats,
    collectMs: 0,
  };

  const builders = {
    POLARIS: buildPolaris,
    AEGIS: buildAegis,
    ATLAS: buildAtlas,
    WEAVE: buildWeave,
    LANTERN: buildLantern,
    SILVERLINE: buildSilverline,
    MORPH: buildMorph,
    BEACON: buildBeacon,
    PULSE: buildPulse,
    VOLITION: buildVolition,
  };

  const subsystems = [];
  const allIncidents = [];
  let affectOut = null;
  let volitionRaw = null;

  for (const spec of SUBSYSTEM_SPECS) {
    let built;
    try {
      if (spec.id === 'PULSE') ctx.collectMs = Date.now() - t0;
      built = builders[spec.id](ctx);
    } catch (err) {
      built = {
        id: spec.id,
        health: 'unobserved',
        summary: `探针执行异常：${err?.message || 'probe_error'}`,
        layers: { source: 'unknown', deployed: 'unknown', loaded: 'unknown' },
        components: [],
        metrics: [],
        incidents: [makeIncident(spec.id, 'collector-error', 'warn', `${spec.id} 探针执行异常`, String(err?.message || err).slice(0, 200))],
      };
    }
    if (built._affect) { affectOut = built._affect; delete built._affect; }
    if (built._volitionRaw) { volitionRaw = built._volitionRaw; delete built._volitionRaw; }
    const normHealth = normalizeHealth(built.health);
    const subInc = Array.isArray(built.incidents) ? built.incidents : [];
    for (const inc of subInc) allIncidents.push(inc);

    subsystems.push({
      id: spec.id,
      name: spec.id,
      displayName: spec.displayName,
      cnCode: spec.cnCode,
      cnTitle: spec.cnTitle,
      state: normHealth,
      health: normHealth,
      legacyHealth: toLegacyHealth(normHealth),
      summary: built.summary || '',
      layers: built.layers || { source: 'unknown', deployed: 'unknown', loaded: 'unknown' },
      components: Array.isArray(built.components) ? built.components : [],
      metrics: Array.isArray(built.metrics) ? built.metrics : [],
      incidents: subInc,
      volition: { linkedIncidents: 0, recentActions: [], pendingProposals: spec.id === 'VOLITION' ? (volitionRaw?.counts?.selfProposals || 0) : 0 },
      updatedAt: new Date(nowMs).toISOString(),
    });
  }

  const summary = {
    total: subsystems.length,
    ok: 0,
    idle_on_demand: 0,
    behind: 0,
    attention: 0,
    paused: 0,
    degraded: 0,
    down: 0,
    unobserved: 0,
    unknown: 0,
  };
  for (const s of subsystems) {
    if (Object.prototype.hasOwnProperty.call(summary, s.health)) summary[s.health] += 1;
    else summary.attention += 1;
  }
  summary.unknown = summary.unobserved;

  const atlasSub = subsystems.find((s) => s.id === 'ATLAS');
  const lanternSub = subsystems.find((s) => s.id === 'LANTERN');
  const polarisSub = subsystems.find((s) => s.id === 'POLARIS');
  const finops = buildFinOps(cfg, powertools);
  const cognitive = {
    personaVersion: polarisSub?.metrics.find((m) => m.key === 'declared_version')?.value || null,
    personaSha: polarisSub?.metrics.find((m) => m.key === 'persona_sha')?.value || null,
    personaLoaded: polarisSub?.metrics.find((m) => m.key === 'sv_persona_loaded')?.value === true,
    semanticCoveragePct: lanternSub?.metrics.find((m) => m.key === 'semantic_coverage_pct')?.value ?? null,
    lanternAvgTraceMs: lanternSub?.metrics.find((m) => m.key === 'sv_lantern_trace_ms')?.value ?? null,
    bitemporalActiveEdges: atlasSub?.metrics.find((m) => m.key === 'bitemporal_active_edges')?.value ?? null,
    coreFactsLoaded: lanternSub?.metrics.find((m) => m.key === 'core_facts_loaded')?.value ?? null,
    affectState: affectOut?.state || 'unobserved',
    affectTone: affectOut?.toneLabel || null,
  };

  const endpoints = interconnect.endpoints.slice();
  if (!endpoints.some((e) => e.endpoint === 'argent-host') && svHealth.ok) {
    endpoints.unshift({ endpoint: 'argent-host', state: 'online', online: true, acceptingTasks: true, host: 'sv-prod', pluginVersion: svHealth.data?.version || null, ageSeconds: 0 });
  }

  const memory = {
    state: atlasSub?.health === 'ok' ? 'complete' : 'partial',
    coverage: {
      events: 'verified',
      long_term: statSafe(path.join(cfg.repoDir, 'argent/atlas/memory/long_term_memory.md')).isFile ? 'verified' : 'missing',
      short_term: statSafe(path.join(cfg.repoDir, 'argent/atlas/memory/short_term_memory.md')).isFile ? 'verified' : 'missing',
      episodes: (atlasSub?.metrics.find((m) => m.key === 'episodes')?.value || 0) > 0 ? 'verified' : 'missing',
    },
    remoteFreshnessVerified: syncWm?.lastFetch?.at != null,
    sourceEventCount: atlasSub?.metrics.find((m) => m.key === 'event_files')?.value ?? null,
  };

  const elapsedMs = Date.now() - t0;
  const observedAt = new Date(nowMs).toISOString();

  return sanitizeTree({
    schemaVersion: PULSE_SCHEMA_VERSION,
    ok: true,
    available: true,
    reason: null,
    source: 'pulse-collector-v2',
    registryVersion: registry?.registry_version || null,
    observedAt,
    observedAtMs: nowMs,
    collectMs: elapsedMs,
    ageSeconds: 0,
    summary,
    subsystems,
    incidents: allIncidents,
    hygiene,
    host,
    endpoints,
    endpointsOnline: endpoints.filter((e) => e.online).map((e) => e.endpoint),
    memory,
    affect: affectOut,
    relay: { pending: relay.pending, messages: relay.messages, oldestPendingAgeSec: relay.oldestPendingAgeSec, handled24h: relay.handled24h ?? 0 },
    backups,
    finops,
    cognitive,
    volition: volitionRaw,
    telemetry: storeStats || null,
  });
}
