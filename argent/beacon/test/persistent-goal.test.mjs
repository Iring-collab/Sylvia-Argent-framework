// argent/beacon/test/persistent-goal.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_GOAL_AUTO_WAVES,
  MAX_INTRA_TURN_GOAL_NUDGES,
  formatGoalDuration,
  computeGoalElapsedMs,
  createPersistentGoalStore,
  buildPersistentGoalTailSection,
} from '../core/persistent-goal.mjs';

describe('BEACON Persistent Goal Core, Active Clock, Step-Boundary Pause & Anti-Zombie Guards', () => {
  it('1. Active duration clock ticks ONLY while active, freezes atomically on Pause/Complete, preserves elapsed across edits, and auto-pauses on cold reboot', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argent-clock-'));
    const stateFile = path.join(tmpDir, 'persistent-goals.json');
    try {
      let fakeNow = 1_700_000_000_000;
      const store = createPersistentGoalStore({ stateFilePath: stateFile, nowFn: () => fakeNow });

      const created = store.setGoal('s_1', { text: '持续推进 样例格式迁移' });
      assert.equal(created.ok, true);
      assert.equal(created.goal.status, 'active');
      assert.equal(created.goal.elapsedMs, 0);

      fakeNow += (53 * 60 + 6) * 1000;
      const mid = store.getGoal('s_1');
      assert.equal(mid.elapsedMs, 3_186_000);
      assert.equal(mid.elapsedFormatted, '53m 6s');

      const paused = store.pauseGoal('s_1', { reason: 'user_paused', byUser: true });
      assert.equal(paused.goal.status, 'paused');
      assert.equal(paused.goal.elapsedFormatted, '53m 6s');

      fakeNow += 2 * 3600 * 1000;
      assert.equal(store.getGoal('s_1').elapsedMs, 3_186_000);
      assert.equal(store.getGoal('s_1').elapsedFormatted, '53m 6s');

      const edited = store.setGoal('s_1', { text: '持续推进 样例格式迁移（含 WASM 校验）', status: 'paused' });
      assert.equal(edited.goal.revision, 2);
      assert.equal(edited.goal.elapsedMs, 3_186_000);

      const resumed = store.resumeGoal('s_1');
      assert.equal(resumed.goal.status, 'active');
      fakeNow += 14_000;
      assert.equal(store.getGoal('s_1').elapsedFormatted, '53m 20s');

      const rebootedStore = createPersistentGoalStore({ stateFilePath: stateFile, nowFn: () => fakeNow + 60_000 });
      const afterBoot = rebootedStore.getGoal('s_1');
      assert.equal(afterBoot.status, 'paused');
      assert.equal(afterBoot.pauseReason, 'process_restarted');
      assert.equal(formatGoalDuration(3_724_000), '1h 2m 4s');
      assert.equal(computeGoalElapsedMs(null), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. Asymmetric human sovereignty: model can set/progress/complete/block, NEVER resume a user-paused goal or delete', () => {
    const store = createPersistentGoalStore();
    const ctx = { admissionVerified: true, activeBehaviorMode: 'continuous' };

    const setRes = store.applyModelGoalToolCall('s_2', { action: 'set', goal: '跑通全部 12 份报告迁移' }, ctx);
    assert.equal(setRes.ok, true);
    assert.equal(setRes.goal.status, 'active');

    const planBlocked = store.applyModelGoalToolCall('s_2', { action: 'progress', summary: 'x' }, { admissionVerified: true, activeBehaviorMode: 'plan' });
    assert.equal(planBlocked.ok, false);
    assert.equal(planBlocked.code, 'PLAN_MODE_READONLY_GATE');

    const progRes = store.applyModelGoalToolCall('s_2', { action: 'progress', summary: '已完成模块 1-4' }, ctx);
    assert.equal(progRes.ok, true);
    assert.equal(progRes.goal.progressSummary, '已完成模块 1-4');

    store.pauseGoal('s_2', { reason: 'user_paused', byUser: true });
    assert.equal(store.applyModelGoalToolCall('s_2', { action: 'resume' }, ctx).code, 'GOAL_HUMAN_ONLY_ACTION');
    assert.equal(store.applyModelGoalToolCall('s_2', { action: 'delete' }, ctx).code, 'GOAL_HUMAN_ONLY_ACTION');
    assert.equal(store.applyModelGoalToolCall('s_2', { action: 'set', goal: '偷偷重启' }, ctx).code, 'GOAL_LOCKED_PAUSED_BY_USER');

    store.resumeGoal('s_2');
    const blk = store.applyModelGoalToolCall('s_2', { action: 'block', reason: '需要确认目标资源权限' }, ctx);
    assert.equal(blk.ok, true);
    assert.equal(blk.goal.status, 'paused');
    assert.equal(blk.goal.pauseReason, 'model_blocked');

    store.resumeGoal('s_2');
    const comp = store.applyModelGoalToolCall('s_2', { action: 'complete', summary: '12/12 报告全部迁移并测试通过' }, ctx);
    assert.equal(comp.ok, true);
    assert.equal(comp.goal.status, 'completed');
  });

  it('3. Intra-turn nudges, cross-240-step wave relay, zero-progress circuit breaker, max-wave cap, and abort/AEGIS auto-pause', () => {
    const store = createPersistentGoalStore();
    store.setGoal('s_3', { text: '长程攻坚测试' });

    const n1 = store.arbitrateGoalTurnBoundary('s_3', {
      turnId: 't_1',
      step: 3,
      remainingSteps: 100,
      maxStepsReached: false,
      admissionVerified: true,
      activeBehaviorMode: 'continuous',
      intraTurnGoalNudges: 0,
      turnProgressCount: 2,
      progressSinceLastGoalNudge: 2,
    });
    assert.equal(n1.action, 'intra_turn_nudge');
    assert.equal(n1.nudgeIndex, 1);
    assert.equal(n1.maxIntraTurnNudges, MAX_INTRA_TURN_GOAL_NUDGES);

    const wave1 = store.arbitrateGoalTurnBoundary('s_3', {
      turnId: 't_1',
      step: 240,
      remainingSteps: 0,
      maxStepsReached: true,
      admissionVerified: true,
      activeBehaviorMode: 'continuous',
      turnProgressCount: 15,
    });
    assert.equal(wave1.action, 'auto_continue_wave');
    assert.equal(wave1.autoWaveCount, 1);

    store.arbitrateGoalTurnBoundary('s_3', {
      turnId: 't_2',
      step: 2,
      remainingSteps: 50,
      intraTurnGoalNudges: 1,
      turnProgressCount: 0,
      progressSinceLastGoalNudge: 0,
      admissionVerified: true,
    });
    const trip = store.arbitrateGoalTurnBoundary('s_3', {
      turnId: 't_2',
      step: 3,
      remainingSteps: 49,
      intraTurnGoalNudges: 2,
      turnProgressCount: 0,
      progressSinceLastGoalNudge: 0,
      admissionVerified: true,
    });
    assert.equal(trip.action, 'paused');
    assert.equal(trip.reason, 'no_progress_guard');
    assert.equal(store.getGoal('s_3').status, 'paused');

    store.resumeGoal('s_3');
    const aborted = store.arbitrateGoalTurnBoundary('s_3', {
      signalAborted: true,
      admissionVerified: true,
    });
    assert.equal(aborted.action, 'paused');
    assert.equal(aborted.reason, 'user_aborted');
    assert.equal(store.getGoal('s_3').status, 'paused');

    store.resumeGoal('s_3');
    for (let i = 1; i <= MAX_GOAL_AUTO_WAVES; i++) {
      const w = store.arbitrateGoalTurnBoundary('s_3', {
        maxStepsReached: true,
        turnProgressCount: 5,
        admissionVerified: true,
      });
      assert.equal(w.action, 'auto_continue_wave');
    }
    const capped = store.arbitrateGoalTurnBoundary('s_3', {
      maxStepsReached: true,
      turnProgressCount: 5,
      admissionVerified: true,
    });
    assert.equal(capped.action, 'paused');
    assert.equal(capped.reason, 'max_waves_reached');

    store.resumeGoal('s_3');
    const activeTail = buildPersistentGoalTailSection(store.getGoal('s_3'));
    assert.equal(activeTail.id, 'persistent-goal-active');
    store.pauseGoal('s_3');
    const pausedTail = buildPersistentGoalTailSection(store.getGoal('s_3'));
    assert.equal(pausedTail.id, 'persistent-goal-paused');
  });
});
