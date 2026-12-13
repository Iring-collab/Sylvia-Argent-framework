/**
 * Drop-in Cloud Sensor: VOLITION R2 Slow-Loop & Dual-Beat Health Bridge (`argent_volition_bridge`).
 *
 * Bridges VOLITION slow autonomy loop (`argent-data/volition/journal.jsonl`) and dual-beat health
 * into `always-on-intent` v2.4 fast event-driven state machine:
 *   - `life:volition_note_written`: new private life note recorded by R2
 *   - `task:volition_health_finding`: R2 health_check found items needing attention
 *   - `task:volition_r2_error`: consecutive R2 fallbacks, R2 stall (>36h while enabled), or fast-loop audit error
 *   - `life:volition_health_checkin`: quiet 72h daytime health check-in (never during late_night)
 * Zero PII / zero note-body / zero chat-content inspection: reads structured metadata only.
 */

import fs from 'node:fs';
import path from 'node:path';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const STALL_THRESHOLD_MS = 36 * 3600 * 1000;
const STALL_COOLDOWN_MS = 12 * 3600 * 1000;
const AUDIT_ERR_COOLDOWN_MS = 6 * 3600 * 1000;
const CHECKIN_INTERVAL_MS = 72 * 3600 * 1000;
const REAL_EPOCH_FLOOR_MS = 1_700_000_000_000;

export const meta = {
  sensorKey: 'argent_volition_bridge',
  label: 'VOLITION 双节拍桥接与健康自检探针（巡检/随笔/停摆告警/定期报平安）',
  domain: 'mixed',
  privacyNote: '仅读取 volition/journal.jsonl、state.json、active-self.json 与 always-on-intent/audit-state.json 的结构化状态元数据，绝不读取随笔正文或对话原文',
  supportedTriggerKinds: [
    'task:volition_health_finding',
    'life:volition_note_written',
    'task:volition_r2_error',
    'life:volition_health_checkin',
  ],
  supportedTags: ['volition_r2', 'host_health', 'life_note', 'r2_error', 'health_checkin'],
  pollIntervalMs: 60_000,
  enabledByDefault: true,
};

function getRoot() {
  return process.env.ARGENT_ROOT || process.cwd();
}

function computeTimeBucketCST(nowMs = Date.now()) {
  const h = new Date(nowMs + CST_OFFSET_MS).getUTCHours();
  if (h < 6) return 'late_night';
  if (h < 12) return 'morning';
  if (h < 14) return 'noon';
  if (h < 18) return 'afternoon';
  if (h < 23) return 'evening';
  return 'late_night';
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {}
}

function readJournalTail(journalPath, limit = 40) {
  try {
    if (!fs.existsSync(journalPath)) return [];
    const raw = fs.readFileSync(journalPath, 'utf8').trim();
    if (!raw) return [];
    return raw
      .split('\n')
      .slice(-limit)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((item) => item && typeof item === 'object' && Number.isFinite(Number(item.at)));
  } catch {
    return [];
  }
}

function isR2FallbackEntry(entry) {
  const summary = String(entry?.summary || '');
  return entry?.outcome === 'failed' || summary.includes('决策阶段异常安全回退休息');
}

function extractFindingsCount(root, entry) {
  if (entry?.artifactPath && typeof entry.artifactPath === 'string') {
    const abs = path.isAbsolute(entry.artifactPath)
      ? entry.artifactPath
      : path.join(root, entry.artifactPath);
    const artifact = readJsonSafe(abs);
    if (artifact && Number.isFinite(Number(artifact.findingsCount))) {
      return Number(artifact.findingsCount);
    }
  }
  const m = /发现\s*(\d+)\s*项/u.exec(String(entry?.summary || ''));
  return m ? Number(m[1]) : 0;
}

export async function probe() {
  const root = getRoot();
  const journalPath = path.join(root, 'argent-data', 'volition', 'journal.jsonl');
  const statePath = path.join(root, 'argent-data', 'volition', 'state.json');
  if (!fs.existsSync(journalPath) && !fs.existsSync(statePath)) {
    return { available: false, liveSample: '未发现 argent-data/volition/ 运行目录' };
  }
  const st = readJsonSafe(statePath);
  const rows = readJournalTail(journalPath, 10);
  const last = rows[rows.length - 1];
  const rev = Number.isFinite(Number(st?.revision)) ? st.revision : '?';
  const lastOutcome = last?.outcome || 'none';
  const aoiAudit = readJsonSafe(path.join(root, 'argent-host', 'data', 'plugins', 'always-on-intent', 'data', 'engine', 'audit-state.json'));
  const auditNote = aoiAudit ? ` · 快循环审计=${aoiAudit.totalAuditsCompleted ?? 0}次(${aoiAudit.lastAuditError ? '报错' : '正常'})` : '';
  return {
    available: true,
    liveSample: `已连接 VOLITION 双节拍（rev=${rev}, 最近=${lastOutcome} @ ${last?.atCST || 'n/a'}${auditNote}）`,
  };
}

export async function poll(ctx) {
  const root = getRoot();
  const volDir = path.join(root, 'argent-data', 'volition');
  const journalPath = path.join(volDir, 'journal.jsonl');
  const rows = readJournalTail(journalPath, 40);
  if (!rows.length) return;

  const cfg = readJsonSafe(path.join(volDir, 'config.json'));
  const st = readJsonSafe(path.join(volDir, 'state.json'));
  const activeSelf = readJsonSafe(path.join(volDir, 'active-self.json'));
  const aoiAudit = readJsonSafe(path.join(root, 'argent-host', 'data', 'plugins', 'always-on-intent', 'data', 'engine', 'audit-state.json'));

  const stateFile = path.join(ctx.stateDir || path.join(ctx.sensorsDir, '.state'), 'volition_r2_bridge.json');
  const prev = readJsonSafe(stateFile);
  const latestAt = Number(rows[rows.length - 1].at);
  const nowMs = Date.now();
  const timeBucket = computeTimeBucketCST(nowMs);

  // First run: anchor cursors so historical journal is never replayed and check-in waits 72h.
  if (!prev || !Number.isFinite(Number(prev.lastSeenAt))) {
    writeJsonAtomic(stateFile, {
      lastSeenAt: latestAt,
      lastErrorEmitAt: 0,
      lastStallEmitAt: 0,
      lastAuditErrSig: String(aoiAudit?.lastAuditError || ''),
      lastAuditErrEmitAt: 0,
      lastCheckinEmitAt: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    });
    return;
  }

  const lastSeenAt = Number(prev.lastSeenAt);
  const fresh = rows.filter((r) => Number(r.at) > lastSeenAt);
  let lastErrorEmitAt = Number(prev.lastErrorEmitAt) || 0;
  let lastStallEmitAt = Number(prev.lastStallEmitAt) || 0;
  let lastAuditErrSig = String(prev.lastAuditErrSig || '');
  let lastAuditErrEmitAt = Number(prev.lastAuditErrEmitAt) || 0;
  let lastCheckinEmitAt = Number.isFinite(Number(prev.lastCheckinEmitAt)) ? Number(prev.lastCheckinEmitAt) : nowMs;
  let dirty = false;

  // 1) Process fresh journal entries (note written / health finding / consecutive fallback)
  if (fresh.length > 0) {
    dirty = true;
    for (const entry of fresh) {
      if (entry.capability === 'volition:write_life_note' && entry.outcome === 'performed') {
        ctx.emit({
          triggerKind: 'life:volition_note_written',
          appName: 'volition_r2',
          appCategory: 'notes',
          domain: 'life',
          signalTags: ['volition_r2', 'life_note'],
          rhythm: 'steady',
          dwellSec: 300,
          timeBucket,
          untrustedTitle: 'VOLITION R2 recorded a new private reflection note',
          nowMs,
        });
      } else if (entry.capability === 'volition:health_check' && entry.outcome === 'performed') {
        const count = extractFindingsCount(root, entry);
        if (count > 0) {
          ctx.emit({
            triggerKind: 'task:volition_health_finding',
            appName: 'volition_r2',
            appCategory: 'terminal',
            domain: 'task',
            signalTags: ['volition_r2', 'host_health'],
            rhythm: 'steady',
            dwellSec: 180,
            timeBucket,
            untrustedTitle: `VOLITION R2 health_check found ${count} item(s) needing attention`,
            nowMs,
          });
        }
      }
    }

    const tail2 = rows.slice(-2);
    if (
      tail2.length >= 2 &&
      tail2.every(isR2FallbackEntry) &&
      nowMs - lastErrorEmitAt >= 2 * 3600 * 1000
    ) {
      const emitted = ctx.emit({
        triggerKind: 'task:volition_r2_error',
        appName: 'volition_r2',
        appCategory: 'terminal',
        domain: 'task',
        signalTags: ['volition_r2', 'r2_error'],
        rhythm: 'steady',
        dwellSec: 120,
        timeBucket,
        untrustedTitle: 'VOLITION R2 hit consecutive model/execution fallbacks',
        nowMs,
      });
      if (emitted) lastErrorEmitAt = nowMs;
    }
  }

  // 2) R2 stall watchdog: alert even when journal has zero fresh entries (>36h while enabled & unpaused)
  if (
    cfg?.enabled === true &&
    st?.paused !== true &&
    latestAt > REAL_EPOCH_FLOOR_MS &&
    nowMs - latestAt > STALL_THRESHOLD_MS &&
    nowMs - lastStallEmitAt >= STALL_COOLDOWN_MS
  ) {
    const staleH = Math.round((nowMs - latestAt) / 3600_000);
    const emitted = ctx.emit({
      triggerKind: 'task:volition_r2_error',
      appName: 'volition_r2',
      appCategory: 'terminal',
      domain: 'task',
      signalTags: ['volition_r2', 'r2_error'],
      rhythm: 'steady',
      dwellSec: 180,
      timeBucket,
      untrustedTitle: `VOLITION R2 stalled: no journal run for ${staleH}h`,
      nowMs,
    });
    if (emitted) {
      lastStallEmitAt = nowMs;
      dirty = true;
    }
  }

  // 3) Fast-loop SM-C audit error watchdog
  const curAuditErr = String(aoiAudit?.lastAuditError || '').trim();
  if (
    curAuditErr &&
    (curAuditErr !== lastAuditErrSig || nowMs - lastAuditErrEmitAt >= AUDIT_ERR_COOLDOWN_MS)
  ) {
    const emitted = ctx.emit({
      triggerKind: 'task:volition_r2_error',
      appName: 'always_on_intent',
      appCategory: 'terminal',
      domain: 'task',
      signalTags: ['volition_r2', 'r2_error'],
      rhythm: 'steady',
      dwellSec: 120,
      timeBucket,
      untrustedTitle: `VOLITION fast-loop SM-C audit error: ${curAuditErr.slice(0, 80)}`,
      nowMs,
    });
    if (emitted) {
      lastAuditErrSig = curAuditErr;
      lastAuditErrEmitAt = nowMs;
      dirty = true;
    }
  } else if (!curAuditErr && lastAuditErrSig) {
    lastAuditErrSig = '';
    dirty = true;
  }

  // 4) Quiet 72h daytime health check-in (never during late_night)
  if (
    cfg?.enabled === true &&
    st?.paused !== true &&
    timeBucket !== 'late_night' &&
    nowMs - lastCheckinEmitAt >= CHECKIN_INTERVAL_MS
  ) {
    const recent3d = rows.filter((r) => nowMs - Number(r.at) <= CHECKIN_INTERVAL_MS);
    const performed3d = recent3d.filter((r) => r.outcome === 'performed' || r.outcome === 'reflection').length;
    const fallbacks3d = recent3d.filter(isR2FallbackEntry).length;
    const intentsN = Array.isArray(activeSelf?.intentions) ? activeSelf.intentions.length : 0;
    const propsN = Array.isArray(activeSelf?.recentProposals) ? activeSelf.recentProposals.length : 0;
    const auditsN = Number(aoiAudit?.totalAuditsCompleted || 0);
    const emitted = ctx.emit({
      triggerKind: 'life:volition_health_checkin',
      appName: 'volition_r2',
      appCategory: 'ai_tool',
      domain: 'life',
      signalTags: ['volition_r2', 'health_checkin'],
      rhythm: 'steady',
      dwellSec: 300,
      timeBucket,
      untrustedTitle: `VOLITION 3-day health check-in: R2 active=${performed3d}, fallbacks=${fallbacks3d}, intents=${intentsN}, proposals=${propsN}, fastAudits=${auditsN}`,
      nowMs,
    });
    if (emitted) {
      lastCheckinEmitAt = nowMs;
      dirty = true;
    }
  }

  if (dirty) {
    writeJsonAtomic(stateFile, {
      lastSeenAt: latestAt,
      lastErrorEmitAt,
      lastStallEmitAt,
      lastAuditErrSig,
      lastAuditErrEmitAt,
      lastCheckinEmitAt,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }
}
