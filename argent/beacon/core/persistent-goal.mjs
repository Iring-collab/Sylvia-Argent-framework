// argent/beacon/core/persistent-goal.mjs
// ARGENT BEACON × SILVERLINE × AEGIS — Pure, zero-dependency Persistent Goal ("进行中的目标")
// state machine, active duration clock, safe step-boundary pause/resume coordinator,
// multi-wave continuation arbiter, and anti-zombie circuit breakers.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const GOAL_STATUSES = Object.freeze(['active', 'paused', 'completed']);
export const MAX_INTRA_TURN_GOAL_NUDGES = 3;
export const MAX_GOAL_AUTO_WAVES = 24;
export const MAX_CONSECUTIVE_NO_PROGRESS = 2;
export const MAX_GOAL_TEXT_CHARS = 2000;
export const MAX_GOAL_SUMMARY_CHARS = 1200;

function clampText(raw, maxChars) {
  const s = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  return s.length > maxChars ? s.slice(0, maxChars) : s;
}

export function formatGoalDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function computeGoalElapsedMs(goal, nowMs = Date.now()) {
  if (!goal || typeof goal !== 'object') return 0;
  const base = Math.max(0, Math.floor(Number(goal.accumulatedMs) || 0));
  if (goal.status === 'active' && Number.isFinite(Number(goal.activeSinceMs)) && Number(goal.activeSinceMs) > 0) {
    return base + Math.max(0, Math.floor(nowMs - Number(goal.activeSinceMs)));
  }
  return base;
}

function writeJsonAtomicSync(filePath, obj) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Durable per-session Persistent Goal store (`<dataDir>/persistent-goals.json`).
 */
export function createPersistentGoalStore({ stateFilePath = '', nowFn = () => Date.now() } = {}) {
  const goalsBySession = new Map();

  function reloadFromDiskIfPresent() {
    if (!stateFilePath || !fs.existsSync(stateFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      const dict = (raw && typeof raw === 'object' && raw.goals && typeof raw.goals === 'object') ? raw.goals : {};
      goalsBySession.clear();
      for (const [sid, rec] of Object.entries(dict)) {
        if (!sid || !rec || typeof rec !== 'object' || !GOAL_STATUSES.includes(rec.status)) continue;
        goalsBySession.set(sid, { ...rec, sessionId: sid });
      }
    } catch {
      // keep in-memory copy on transient parse error
    }
  }

  function persistNow() {
    if (!stateFilePath) return;
    const goals = {};
    for (const [sid, rec] of goalsBySession.entries()) {
      goals[sid] = rec;
    }
    writeJsonAtomicSync(stateFilePath, {
      schemaVersion: 1,
      updatedAt: new Date(nowFn()).toISOString(),
      goals,
    });
  }

  reloadFromDiskIfPresent();

  // On cold process boot, safely freeze and pause any goal left `active` across a process restart
  // so rebooted instances never fire surprise background waves without explicit user click.
  {
    let mutatedOnBoot = false;
    for (const rec of goalsBySession.values()) {
      if (rec.status === 'active') {
        const refEnd = Number.isFinite(Number(rec.updatedAtMs)) ? Number(rec.updatedAtMs) : (Number(rec.activeSinceMs) || nowFn());
        const delta = Number.isFinite(Number(rec.activeSinceMs)) ? Math.max(0, refEnd - Number(rec.activeSinceMs)) : 0;
        rec.accumulatedMs = Math.max(0, Math.floor(Number(rec.accumulatedMs) || 0)) + delta;
        rec.activeSinceMs = null;
        rec.status = 'paused';
        rec.pauseReason = 'process_restarted';
        rec.pausedByUser = false;
        rec.updatedAtMs = nowFn();
        rec.updatedAt = new Date(rec.updatedAtMs).toISOString();
        mutatedOnBoot = true;
      }
    }
    if (mutatedOnBoot) {
      try { persistNow(); } catch { /* ignore */ }
    }
  }

  function toPublicSnapshot(rec, nowMs = nowFn()) {
    if (!rec) return null;
    const elapsedMs = computeGoalElapsedMs(rec, nowMs);
    return {
      goalId: rec.goalId,
      sessionId: rec.sessionId,
      text: rec.text,
      status: rec.status,
      revision: rec.revision || 1,
      progressSummary: rec.progressSummary || '',
      completionSummary: rec.completionSummary || '',
      blockedReason: rec.blockedReason || '',
      pauseReason: rec.pauseReason || null,
      pausedByUser: Boolean(rec.pausedByUser),
      accumulatedMs: Math.max(0, Math.floor(Number(rec.accumulatedMs) || 0)),
      activeSinceMs: rec.status === 'active' ? rec.activeSinceMs : null,
      elapsedMs,
      elapsedFormatted: formatGoalDuration(elapsedMs),
      autoWaveCount: rec.autoWaveCount || 0,
      maxAutoWaves: MAX_GOAL_AUTO_WAVES,
      consecutiveNoProgress: rec.consecutiveNoProgress || 0,
      totalCompletedWaves: rec.totalCompletedWaves || 0,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      completedAt: rec.completedAt || null,
    };
  }

  function getGoal(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const rec = goalsBySession.get(sid);
    return rec ? toPublicSnapshot(rec) : null;
  }

  function setGoal(sessionId, {
    text = '',
    status = 'active',
    progressSummary = undefined,
    resetTimer = false,
    actor = 'user',
  } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { ok: false, code: 'GOAL_MISSING_SESSION_ID', error: '缺少 sessionId' };
    const cleanText = clampText(text, MAX_GOAL_TEXT_CHARS);
    if (!cleanText) return { ok: false, code: 'GOAL_EMPTY_TEXT', error: '目标内容不能为空' };
    const targetStatus = GOAL_STATUSES.includes(status) ? status : 'active';

    const now = nowFn();
    const nowIso = new Date(now).toISOString();
    const existing = goalsBySession.get(sid);

    if (existing && !resetTimer && existing.status !== 'completed') {
      let acc = Math.max(0, Math.floor(Number(existing.accumulatedMs) || 0));
      if (existing.status === 'active' && Number.isFinite(Number(existing.activeSinceMs))) {
        acc += Math.max(0, now - Number(existing.activeSinceMs));
      }
      existing.text = cleanText;
      existing.revision = (existing.revision || 1) + 1;
      if (progressSummary !== undefined) {
        existing.progressSummary = clampText(progressSummary, MAX_GOAL_SUMMARY_CHARS);
      }
      existing.accumulatedMs = acc;
      existing.status = targetStatus;
      existing.activeSinceMs = targetStatus === 'active' ? now : null;
      if (targetStatus === 'active') {
        existing.pauseReason = null;
        existing.pausedByUser = false;
        existing.blockedReason = '';
        existing.autoWaveCount = 0;
        existing.consecutiveNoProgress = 0;
      } else if (targetStatus === 'paused') {
        existing.pauseReason = existing.pauseReason || (actor === 'user' ? 'user_paused' : 'paused');
        existing.pausedByUser = actor === 'user';
      }
      existing.updatedAtMs = now;
      existing.updatedAt = nowIso;
      persistNow();
      return { ok: true, created: false, goal: toPublicSnapshot(existing, now) };
    }

    const fresh = {
      goalId: `goal_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      sessionId: sid,
      text: cleanText,
      status: targetStatus,
      revision: 1,
      progressSummary: progressSummary !== undefined ? clampText(progressSummary, MAX_GOAL_SUMMARY_CHARS) : '',
      completionSummary: '',
      blockedReason: '',
      pauseReason: targetStatus === 'paused' ? (actor === 'user' ? 'user_paused' : 'paused') : null,
      pausedByUser: targetStatus === 'paused' && actor === 'user',
      accumulatedMs: 0,
      activeSinceMs: targetStatus === 'active' ? now : null,
      autoWaveCount: 0,
      consecutiveNoProgress: 0,
      totalCompletedWaves: 0,
      createdBy: actor,
      createdAt: nowIso,
      updatedAtMs: now,
      updatedAt: nowIso,
      completedAt: targetStatus === 'completed' ? nowIso : null,
    };
    goalsBySession.set(sid, fresh);
    persistNow();
    return { ok: true, created: true, goal: toPublicSnapshot(fresh, now) };
  }

  function pauseGoal(sessionId, { reason = 'user_paused', byUser = true, blockedReason = '' } = {}) {
    const sid = String(sessionId || '').trim();
    const rec = sid ? goalsBySession.get(sid) : null;
    if (!rec) return { ok: false, code: 'GOAL_NOT_FOUND', error: '当前会话没有设置目标' };
    const now = nowFn();
    if (rec.status === 'active' && Number.isFinite(Number(rec.activeSinceMs))) {
      rec.accumulatedMs = Math.max(0, Math.floor(Number(rec.accumulatedMs) || 0)) + Math.max(0, now - Number(rec.activeSinceMs));
    }
    rec.activeSinceMs = null;
    if (rec.status !== 'completed') {
      rec.status = 'paused';
      rec.pauseReason = String(reason || 'user_paused');
      rec.pausedByUser = Boolean(byUser);
      if (blockedReason) rec.blockedReason = clampText(blockedReason, MAX_GOAL_SUMMARY_CHARS);
    }
    rec.updatedAtMs = now;
    rec.updatedAt = new Date(now).toISOString();
    persistNow();
    return { ok: true, goal: toPublicSnapshot(rec, now) };
  }

  function resumeGoal(sessionId) {
    const sid = String(sessionId || '').trim();
    const rec = sid ? goalsBySession.get(sid) : null;
    if (!rec) return { ok: false, code: 'GOAL_NOT_FOUND', error: '当前会话没有可继续的目标' };
    const now = nowFn();
    if (rec.status !== 'active') {
      rec.status = 'active';
      rec.activeSinceMs = now;
      rec.completedAt = null;
    } else if (!Number.isFinite(Number(rec.activeSinceMs))) {
      rec.activeSinceMs = now;
    }
    rec.pauseReason = null;
    rec.pausedByUser = false;
    rec.blockedReason = '';
    rec.autoWaveCount = 0;
    rec.consecutiveNoProgress = 0;
    rec.updatedAtMs = now;
    rec.updatedAt = new Date(now).toISOString();
    persistNow();
    return { ok: true, goal: toPublicSnapshot(rec, now) };
  }

  function completeGoal(sessionId, { summary = '' } = {}) {
    const sid = String(sessionId || '').trim();
    const rec = sid ? goalsBySession.get(sid) : null;
    if (!rec) return { ok: false, code: 'GOAL_NOT_FOUND', error: '当前会话没有进行中的目标' };
    const now = nowFn();
    if (rec.status === 'active' && Number.isFinite(Number(rec.activeSinceMs))) {
      rec.accumulatedMs = Math.max(0, Math.floor(Number(rec.accumulatedMs) || 0)) + Math.max(0, now - Number(rec.activeSinceMs));
    }
    rec.activeSinceMs = null;
    rec.status = 'completed';
    rec.pauseReason = null;
    rec.pausedByUser = false;
    rec.blockedReason = '';
    if (summary) {
      const clean = clampText(summary, MAX_GOAL_SUMMARY_CHARS);
      rec.completionSummary = clean;
      rec.progressSummary = clean;
    }
    rec.updatedAtMs = now;
    rec.updatedAt = new Date(now).toISOString();
    rec.completedAt = rec.updatedAt;
    persistNow();
    return { ok: true, goal: toPublicSnapshot(rec, now) };
  }

  function deleteGoal(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid || !goalsBySession.has(sid)) {
      return { ok: true, deleted: false, sessionId: sid };
    }
    const prev = toPublicSnapshot(goalsBySession.get(sid));
    goalsBySession.delete(sid);
    persistNow();
    return { ok: true, deleted: true, sessionId: sid, previousGoal: prev };
  }

  function applyModelGoalToolCall(sessionId, rawArgs = {}, {
    admissionVerified = false,
    activeBehaviorMode = 'continuous',
    securityBlocked = false,
  } = {}) {
    const sid = String(sessionId || '').trim();
    const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};
    const action = String(args.action || 'status').trim().toLowerCase();

    if (action === 'status') {
      return { ok: true, action: 'status', goal: getGoal(sid) };
    }
    if (securityBlocked) {
      return { ok: false, code: 'GOAL_SECURITY_GUARD_ACTIVE', error: '当前回合处于安全护栏受限态，禁止修改持续目标。' };
    }
    if (!admissionVerified) {
      return { ok: false, code: 'GOAL_INTERACTIVE_WEB_ONLY', error: '持续目标仅支持交互式 Web 私聊会话。' };
    }
    if (activeBehaviorMode === 'plan') {
      return { ok: false, code: 'PLAN_MODE_READONLY_GATE', error: '计划模式下禁止变更持续目标状态，请先输出只读方案。' };
    }
    if (action === 'resume' || action === 'delete') {
      return {
        ok: false,
        code: 'GOAL_HUMAN_ONLY_ACTION',
        error: `操作「${action}」仅限用户通过界面按钮触发，模型不得自行解除暂停或删除目标。`,
      };
    }

    const existing = goalsBySession.get(sid);

    if (action === 'set') {
      if (existing && existing.status === 'paused' && existing.pausedByUser) {
        return {
          ok: false,
          code: 'GOAL_LOCKED_PAUSED_BY_USER',
          error: '当前目标已被用户手动暂停，模型不得覆写重启；请先回答当前问题并等待用户点击「继续」。',
          goal: toPublicSnapshot(existing),
        };
      }
      const res = setGoal(sid, {
        text: args.goal || args.text || '',
        status: 'active',
        progressSummary: args.summary || args.progress || undefined,
        actor: 'model',
      });
      return { ...res, action: 'set' };
    }

    if (action === 'progress') {
      if (!existing) {
        return { ok: false, code: 'GOAL_NOT_FOUND', error: '当前会话尚未设定持续目标，无法记录进度。' };
      }
      const now = nowFn();
      const summary = clampText(args.summary || args.progress || '', MAX_GOAL_SUMMARY_CHARS);
      if (summary) existing.progressSummary = summary;
      existing.updatedAtMs = now;
      existing.updatedAt = new Date(now).toISOString();
      persistNow();
      return { ok: true, action: 'progress', goal: toPublicSnapshot(existing, now) };
    }

    if (action === 'complete') {
      const res = completeGoal(sid, { summary: args.summary || args.progress || '' });
      return { ...res, action: 'complete' };
    }

    if (action === 'block') {
      const why = clampText(args.reason || args.summary || '需要用户确认或外部依赖解锁', MAX_GOAL_SUMMARY_CHARS);
      const res = pauseGoal(sid, { reason: 'model_blocked', byUser: false, blockedReason: why });
      return { ...res, action: 'block' };
    }

    return {
      ok: false,
      code: 'GOAL_UNKNOWN_ACTION',
      error: `未知 action: ${action}（支持 set / progress / complete / block / status）`,
    };
  }

  function arbitrateGoalTurnBoundary(sessionId, {
    turnId = '',
    step = 1,
    remainingSteps = 0,
    maxStepsReached = false,
    admissionVerified = false,
    activeBehaviorMode = 'continuous',
    intraTurnGoalNudges = 0,
    turnProgressCount = 0,
    progressSinceLastGoalNudge = 0,
    signalAborted = false,
    pausedByUser = false,
    pausedForRestart = false,
    fenceTainted = false,
    identityDoubt = false,
    bystanderShield = false,
    loopGuardTriggered = false,
    huanqiBreak = false,
    turnError = '',
    pendingSteerCount = 0,
  } = {}) {
    const sid = String(sessionId || '').trim();
    const rec = sid ? goalsBySession.get(sid) : null;
    if (!rec || rec.status !== 'active') {
      return { action: 'none', goal: rec ? toPublicSnapshot(rec) : null };
    }

    if (pausedForRestart) {
      return { action: 'stop_for_drain', goal: toPublicSnapshot(rec) };
    }
    if (pausedByUser) {
      const p = pauseGoal(sid, { reason: 'user_paused', byUser: true });
      return { action: 'paused', reason: 'user_paused', goal: p.goal };
    }
    if (signalAborted) {
      const p = pauseGoal(sid, { reason: 'user_aborted', byUser: true });
      return { action: 'paused', reason: 'user_aborted', goal: p.goal };
    }
    if (fenceTainted || identityDoubt || bystanderShield) {
      const p = pauseGoal(sid, { reason: 'aegis_guard', byUser: false });
      return { action: 'paused', reason: 'aegis_guard', goal: p.goal };
    }
    if (loopGuardTriggered || huanqiBreak) {
      const p = pauseGoal(sid, { reason: 'loop_guard', byUser: false });
      return { action: 'paused', reason: 'loop_guard', goal: p.goal };
    }
    if (turnError) {
      const p = pauseGoal(sid, { reason: 'turn_error', byUser: false, blockedReason: turnError });
      return { action: 'paused', reason: 'turn_error', goal: p.goal };
    }
    if (Number(pendingSteerCount) > 0) {
      return { action: 'consume_steer', goal: toPublicSnapshot(rec) };
    }
    if (!admissionVerified || activeBehaviorMode === 'plan') {
      return { action: 'none', goal: toPublicSnapshot(rec) };
    }

    if (!maxStepsReached) {
      if (intraTurnGoalNudges > 0 && progressSinceLastGoalNudge <= 0) {
        rec.consecutiveNoProgress = (rec.consecutiveNoProgress || 0) + 1;
        if (rec.consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
          const p = pauseGoal(sid, {
            reason: 'no_progress_guard',
            byUser: false,
            blockedReason: '连续两次推进未产生新的工具执行或实质进展，已自动暂停等待检查。',
          });
          return { action: 'paused', reason: 'no_progress_guard', goal: p.goal };
        }
        persistNow();
      } else if (progressSinceLastGoalNudge > 0) {
        rec.consecutiveNoProgress = 0;
      }

      if (remainingSteps >= 4 && intraTurnGoalNudges < MAX_INTRA_TURN_GOAL_NUDGES) {
        const nextNudgeIdx = intraTurnGoalNudges + 1;
        const snap = toPublicSnapshot(rec);
        return {
          action: 'intra_turn_nudge',
          nudgeIndex: nextNudgeIdx,
          maxIntraTurnNudges: MAX_INTRA_TURN_GOAL_NUDGES,
          goal: snap,
          eventFrame: {
            kind: 'goal-continue-nudge',
            turnId: String(turnId || ''),
            goalId: rec.goalId,
            nudgeIndex: nextNudgeIdx,
            step,
            at: new Date(nowFn()).toISOString(),
          },
          tailSection: {
            id: 'persistent-goal-nudge',
            title: `进行中的目标尚未完结（回合内续推 ${nextNudgeIdx}/${MAX_INTRA_TURN_GOAL_NUDGES}）`,
            text:
              `当前会话存在「进行中的目标」：${rec.text}\n` +
              `你尚未调用 manage_persistent_goal(action="complete") 标记目标达成。` +
              `若目标仍有剩余子项，请立即调用工具继续实质推进（并用 action="progress" 更新里程碑）；` +
              `若全部目标均已验证达成，请调用 manage_persistent_goal(action="complete", summary="...") 收官；` +
              `若遇到必须由对方拍板的分歧或外部权限/离线阻断，请调用 manage_persistent_goal(action="block", reason="...") 自动暂停目标并向对方说明。`,
          },
        };
      }
    }

    if (turnProgressCount <= 0) {
      rec.consecutiveNoProgress = (rec.consecutiveNoProgress || 0) + 1;
      if (rec.consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
        const p = pauseGoal(sid, {
          reason: 'no_progress_guard',
          byUser: false,
          blockedReason: '本波次未产生任何实质工具进展，已自动暂停防止空转。',
        });
        return { action: 'paused', reason: 'no_progress_guard', goal: p.goal };
      }
    } else {
      rec.consecutiveNoProgress = 0;
      rec.totalCompletedWaves = (rec.totalCompletedWaves || 0) + 1;
    }

    if ((rec.autoWaveCount || 0) >= MAX_GOAL_AUTO_WAVES) {
      const p = pauseGoal(sid, {
        reason: 'max_waves_reached',
        byUser: false,
        blockedReason: `已连续自动接力达到单次安全波次上限（${MAX_GOAL_AUTO_WAVES} 波），已暂停供阶段检视，点「继续」即可接着推进。`,
      });
      return { action: 'paused', reason: 'max_waves_reached', goal: p.goal };
    }

    rec.autoWaveCount = (rec.autoWaveCount || 0) + 1;
    rec.updatedAtMs = nowFn();
    rec.updatedAt = new Date(rec.updatedAtMs).toISOString();
    persistNow();

    return {
      action: 'auto_continue_wave',
      autoWaveCount: rec.autoWaveCount,
      maxAutoWaves: MAX_GOAL_AUTO_WAVES,
      goal: toPublicSnapshot(rec),
    };
  }

  return {
    getGoal,
    setGoal,
    pauseGoal,
    resumeGoal,
    completeGoal,
    deleteGoal,
    applyModelGoalToolCall,
    arbitrateGoalTurnBoundary,
  };
}

export function buildPersistentGoalTailSection(goalSnapshot) {
  if (!goalSnapshot || typeof goalSnapshot !== 'object') return null;
  if (goalSnapshot.status === 'active') {
    const progressLine = goalSnapshot.progressSummary
      ? `\n- 最近进度锚点：${goalSnapshot.progressSummary}`
      : '';
    return {
      id: 'persistent-goal-active',
      title: `进行中的目标（Persistent Goal · 已活跃 ${goalSnapshot.elapsedFormatted || '0s'} · 波次 ${(goalSnapshot.autoWaveCount || 0) + 1}/${goalSnapshot.maxAutoWaves || MAX_GOAL_AUTO_WAVES}）`,
      text:
        `- 核心目标（v${goalSnapshot.revision || 1}）：${goalSnapshot.text}${progressLine}\n` +
        `- 执行纪律：这是跨回合持续攻坚目标——不达目的不停手。请持续调用工具扎实推进并验证每一阶段成果，取得阶段进展时调用 manage_persistent_goal(action="progress", summary="...") 更新锚点；` +
        `严禁只完成局部就自行收手结束。仅当整个目标已全部落地并验证通过时，调用 manage_persistent_goal(action="complete", summary="...") 结项；` +
        `若确实遇到必须对方拍板的不可逆选项或外部权限/离线硬阻断，调用 manage_persistent_goal(action="block", reason="...") 自动暂停目标并清晰提问。`,
    };
  }
  if (goalSnapshot.status === 'paused') {
    return {
      id: 'persistent-goal-paused',
      title: '会话挂起目标提示（当前已暂停）',
      text: `本会话有一项处于「已暂停」状态的长期目标（${goalSnapshot.text}）。当前暂停期间请仅直接回应对方本轮的新消息，不要擅自恢复或自动推进该挂起目标（恢复只能由对方点击「继续」按钮触发）。`,
    };
  }
  return null;
}
