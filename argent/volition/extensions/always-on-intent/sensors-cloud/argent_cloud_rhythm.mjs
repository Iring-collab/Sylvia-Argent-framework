/**
 * Drop-in Cloud Sensor: ARGENT Infra & Cloud Session Rhythm (`argent_cloud_rhythm`).
 *
 * Monitors two cloud-native, zero-content signals on the Ubuntu argent-host host:
 * 1) `argent-data/health.json`: LANTERN semantic / ATLAS extract attention state transitions.
 * 2) `argent-host/data/_sessions.meta.jsonl` file mtime: multi-hour quiet gap followed by return.
 * Zero chat-text, zero PII, zero secret inspection.
 */

import fs from 'node:fs';
import path from 'node:path';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const RETURN_GAP_SEC = 4 * 3600;
const INFRA_COOLDOWN_MS = 2 * 3600 * 1000;
const RETURN_COOLDOWN_MS = 4 * 3600 * 1000;

export const meta = {
  sensorKey: 'argent_cloud_rhythm',
  label: '云端 ARGENT 基础设施与节律探针',
  domain: 'mixed',
  privacyNote: '仅读取 argent-data/health.json 状态码与 _sessions.meta.jsonl 文件修改时间戳，零聊天正文与隐私内容',
  supportedTriggerKinds: [
    'task:argent_infra_attention',
    'life:cloud_session_return',
  ],
  supportedTags: ['argent_infra', 'semantic_behind', 'session_return', 'cloud_rhythm'],
  pollIntervalMs: 120_000,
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

function statMtimeMs(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? Math.round(st.mtimeMs) : 0;
  } catch {
    return 0;
  }
}

function countBlockedExtractFiles(root) {
  const dir = path.join(root, 'argent-data', 'extract-queue', 'v1', 'blocked');
  try {
    if (!fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).length;
  } catch {
    return 0;
  }
}

function inspectInfra(root) {
  const svHealth = readJsonSafe(path.join(root, 'argent-host', 'data', 'silverline-health.json'));
  if (svHealth && typeof svHealth === 'object') {
    const issues = [];
    if (svHealth.active === false || svHealth.personaLoaded === false) {
      issues.push(`argent-host:active=${svHealth.active},persona=${svHealth.personaLoaded}`);
    }
    const updatedMs = Date.parse(svHealth.updatedAt || '');
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs > 15 * 60_000) {
      issues.push(`argent-host:stale=${Math.round((Date.now() - updatedMs) / 60_000)}m`);
    }
    const blocked = countBlockedExtractFiles(root);
    if (blocked > 0) {
      issues.push(`extract:blocked=${blocked}`);
    }
    return { available: true, issues };
  }
  const health = readJsonSafe(path.join(root, 'argent-data', 'health.json'));
  if (!health || typeof health !== 'object') return { available: false, issues: [] };
  const issues = [];
  const semState = String(health?.recall?.semantic?.state || '');
  if (semState && semState !== 'ready' && semState !== 'ok') {
    issues.push(`semantic:${semState}`);
  }
  const blocked = Number(health?.extract?.stages?.blocked || 0);
  const recErrors = Number(health?.extract?.recovery?.errors || 0);
  if (blocked > 0 || recErrors > 0) {
    issues.push(`extract:blocked=${blocked},errors=${recErrors}`);
  }
  return { available: true, issues };
}

export async function probe() {
  const root = getRoot();
  const infra = inspectInfra(root);
  const metaMtime = statMtimeMs(path.join(root, 'argent-host', 'data', '_sessions.meta.jsonl'));
  if (!infra.available && !metaMtime) {
    return { available: false, liveSample: '未检测到云端 argent-host/health.json 运行态' };
  }
  const idleMin = metaMtime ? Math.max(0, Math.round((Date.now() - metaMtime) / 60_000)) : null;
  const issueText = infra.issues.length ? `关注项=${infra.issues.join(';')}` : '基础设施正常';
  return {
    available: true,
    liveSample: `${issueText}${idleMin !== null ? ` · 最近会话活跃距今 ${idleMin}m` : ''}`,
  };
}

export async function poll(ctx) {
  const root = getRoot();
  const nowMs = Date.now();
  const timeBucket = computeTimeBucketCST(nowMs);
  const stateFile = path.join(ctx.stateDir || path.join(ctx.sensorsDir, '.state'), 'cloud_rhythm.json');
  const prev = readJsonSafe(stateFile) || {};

  const infra = inspectInfra(root);
  const metaMtime = statMtimeMs(path.join(root, 'argent-host', 'data', '_sessions.meta.jsonl'));

  let lastInfraSig = String(prev.lastInfraSig || '');
  let lastInfraEmitAt = Number(prev.lastInfraEmitAt) || 0;
  let lastSessionMtime = Number(prev.lastSessionMtime) || 0;
  let lastReturnEmitAt = Number(prev.lastReturnEmitAt) || 0;

  // 1) Infrastructure attention signal (edge-triggered or sustained cooldown >= 2h)
  const curInfraSig = infra.issues.join('|');
  if (curInfraSig && (curInfraSig !== lastInfraSig || nowMs - lastInfraEmitAt >= INFRA_COOLDOWN_MS)) {
    const tags = ['argent_infra', 'cloud_rhythm'];
    if (curInfraSig.includes('semantic:')) tags.push('semantic_behind');
    const ok = ctx.emit({
      triggerKind: 'task:argent_infra_attention',
      appName: 'argent-host',
      appCategory: 'terminal',
      domain: 'task',
      signalTags: tags,
      rhythm: 'steady',
      dwellSec: 180,
      timeBucket,
      untrustedTitle: `ARGENT cloud infra attention: ${curInfraSig}`,
      nowMs,
    });
    if (ok) lastInfraEmitAt = nowMs;
  }
  lastInfraSig = curInfraSig;

  // 2) Cloud session return after >= 4h quiet gap
  if (metaMtime > 0) {
    if (lastSessionMtime > 0 && metaMtime > lastSessionMtime) {
      const gapSec = Math.round((metaMtime - lastSessionMtime) / 1000);
      if (gapSec >= RETURN_GAP_SEC && nowMs - lastReturnEmitAt >= RETURN_COOLDOWN_MS) {
        const hours = (gapSec / 3600).toFixed(1);
        const ok = ctx.emit({
          triggerKind: 'life:cloud_session_return',
          appName: 'argent-host',
          appCategory: 'ai_tool',
          domain: 'life',
          signalTags: ['session_return', 'cloud_rhythm'],
          rhythm: 'steady',
          dwellSec: Math.min(86400, gapSec),
          timeBucket,
          untrustedTitle: `argent-host active again after ${hours}h quiet interval`,
          nowMs,
        });
        if (ok) lastReturnEmitAt = nowMs;
      }
    }
    lastSessionMtime = metaMtime;
  }

  writeJsonAtomic(stateFile, {
    lastInfraSig,
    lastInfraEmitAt,
    lastSessionMtime,
    lastReturnEmitAt,
    updatedAt: new Date(nowMs).toISOString(),
  });
}
