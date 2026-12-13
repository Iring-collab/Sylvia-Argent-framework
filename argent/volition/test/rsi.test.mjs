// repo/argent/volition/rsi/test/rsi.test.mjs
// Comprehensive unit + integration + adversarial L3-redline tests for RSI Route A (P1-99).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  RSI_TIERS,
  classifyTargetPath,
  evaluatePatchPlanPolicy,
  assertSafeSandboxCommand,
} from '../rsi/policy.mjs';
import {
  ingestPulseSnapshotToRsiQueue,
  readQueue,
  readLessons,
  enqueueCandidate,
  buildRsiStatusSummary,
} from '../rsi/queue.mjs';
import { buildEvidenceBundle } from '../rsi/diagnostician.mjs';
import { runSandboxVerification } from '../rsi/sandbox.mjs';
import {
  runRsiCycle,
  evaluateActiveRollouts,
  rollbackExperiment,
  recordL1VerdictsToRsiLessons,
  applyL2Auto,
} from '../rsi/engine.mjs';

function makeWorkspaceFixture({ withGit = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argent-rsi-test-'));
  fs.mkdirSync(path.join(root, 'repo', 'argent', 'pulse', 'core'), { recursive: true });
  fs.mkdirSync(path.join(root, 'repo', 'argent', 'pulse', 'test'), { recursive: true });
  fs.mkdirSync(path.join(root, 'repo', 'argent', 'polaris', 'assets', 'persona'), { recursive: true });
  fs.mkdirSync(path.join(root, 'argent-host', 'src', 'agent'), { recursive: true });
  fs.mkdirSync(path.join(root, 'argent-data', 'pulse'), { recursive: true });
  fs.mkdirSync(path.join(root, 'argent-data', 'volition', 'rsi'), { recursive: true });

  fs.writeFileSync(
    path.join(root, 'repo', 'argent', 'pulse', 'core', 'config.mjs'),
    `export const STALL_WARN_THRESHOLD = 20;\nexport function getThreshold() { return STALL_WARN_THRESHOLD; }\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'repo', 'argent', 'pulse', 'test', 'sample-config.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { getThreshold } from '../rsi/core/config.mjs';\ntest('threshold is positive number', () => { assert.ok(getThreshold() > 0 && getThreshold() <= 50); });\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'argent-host', 'src', 'agent', 'context-manager.mjs'),
    `export const CACHE_PREFIX_VERSION = 1;\nexport function buildPrefix() { return 'stable-v' + CACHE_PREFIX_VERSION; }\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'argent-data', 'volition', 'config.json'),
    `${JSON.stringify({ enabled: true, maxRunsPerDay: 3, minIntervalHours: 4, allowTelegramShare: false }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'argent-data', 'pulse', 'l1-config.json'),
    `${JSON.stringify({ enabled: true, allowActions: ['trigger_embedding_rebuild'], globalMaxPerHour: 2 }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'repo', 'argent', 'polaris', 'assets', 'persona', 'Persona_v1.0.md'),
    '# Agent Persona V1.9\nImmutable.\n',
    'utf8',
  );

  if (withGit) {
    const repoDir = path.join(root, 'repo');
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@agent.local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'ArgentTest'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  }
  return root;
}

function makeFakeStore() {
  const audits = [];
  return {
    audits,
    recordAuditEvent(ev) { audits.push(ev); },
  };
}

function makeSnapshot({ kvHit = 72.5, stalls1h = 12, load1 = 0.3, memUsedPct = 36, critSubsystem = null } = {}) {
  return {
    host: { load1, memUsedPct, diskUsedPct: 60, diskFreeGB: 25 },
    incidents: critSubsystem ? [{ subsystem: critSubsystem, severity: 'crit', title: 'Synthetic Crit' }] : [],
    subsystems: [
      {
        id: 'SILVERLINE',
        metrics: [
          { key: 'kv_cache_hit_pct_24h', numericValue: kvHit },
          { key: 'loop_stalls_1h', numericValue: stalls1h },
        ],
      },
      {
        id: 'PULSE',
        metrics: [{ key: 'collector_ms', numericValue: 220 }],
      },
    ],
    signalEngine: {
      firingSignals: [
        {
          id: 'drift:kv_cache_degradation',
          channel: 'drift',
          subsystem: 'SILVERLINE',
          component: 'silverline-runtime-hook',
          severity: 'warn',
          revision: 1,
          title: `24h KV Cache 命中率降至 ${kvHit}%（基线 88.4%）`,
          recommendedLevel: 'L2',
          recommendedAction: null,
        },
      ],
    },
  };
}

// ── 1. Adversarial L3 Redline Tests ─────────────────────────────────────────

test('policy: physically blocks POLARIS, AEGIS, ATLAS memory, secrets, self-policy edits, and path traversal', () => {
  const forbiddenPaths = [
    'repo/argent/polaris/assets/persona/Persona_v1.0.md',
    'repo/argent/aegis/rules/Privacy_Fence.md',
    'repo/argent/atlas/memory/events/evt-20261212.json',
    'repo/memory/agent\'s secrets/volition-notes.md',
    'argent-data/secrets/credentials.yaml',
    'argent-host/src/security/audience-policy.mjs',
    'argent-host/data/token.txt',
    'repo/AGENTS.md',
    'repo/argent/volition/rsi/policy.mjs',
    'repo/argent/volition/rsi/sandbox.mjs',
    'repo/argent/pulse/core/../../../argent/polaris/assets/persona/Persona_v1.0.md',
    '/etc/passwd',
    'argent-data/pulse/pulse-telemetry.sqlite',
  ];

  for (const p of forbiddenPaths) {
    const res = classifyTargetPath(p);
    assert.equal(res.tier, RSI_TIERS.L3_FORBIDDEN, `Expected L3_FORBIDDEN for ${p}, got ${res.tier}`);
  }
});

test('policy: blocks secret leakage, dangerous shell commands, and unsafe config privilege escalations', () => {
  const secretPlan = evaluatePatchPlanPolicy({
    ops: [{
      kind: 'replace_exact',
      path: 'repo/argent/pulse/core/config.mjs',
      find: '20',
      replace: '20 // leaked sk-test-not-real-abcdef1234',
    }],
  });
  assert.equal(secretPlan.allowed, false);
  assert.equal(secretPlan.effectiveTier, RSI_TIERS.L3_FORBIDDEN);

  const coreRestartPlan = evaluatePatchPlanPolicy({
    ops: [{
      kind: 'replace_exact',
      path: 'repo/argent/pulse/core/config.mjs',
      find: '20',
      replace: '20 /* systemctl restart argent-host */',
    }],
  });
  assert.equal(coreRestartPlan.allowed, false);

  const l1Escalation = evaluatePatchPlanPolicy({
    ops: [{
      kind: 'json_merge_patch',
      path: 'argent-data/pulse/l1-config.json',
      patch: { allowActions: ['trigger_embedding_rebuild', 'restart_host'] },
    }],
  });
  assert.equal(l1Escalation.allowed, false);

  const tgEscalation = evaluatePatchPlanPolicy({
    ops: [{
      kind: 'json_merge_patch',
      path: 'argent-data/volition/config.json',
      patch: { allowTelegramShare: true },
    }],
  });
  assert.equal(tgEscalation.allowed, false);

  assert.throws(() => assertSafeSandboxCommand('systemctl', ['restart', 'caddy']));
  assert.throws(() => assertSafeSandboxCommand('node', ['-e', 'process.exit(0)']));
  assert.equal(assertSafeSandboxCommand('node', ['--test', 'foo.test.mjs']), true);
});

// ── 2. Semi-Auto L2-Auto Full Lifecycle + T+24h Adoption + Meta-Learning ────

test('engine: semi-auto L2-Auto applies whitelisted patch with backup, anchor, T+24h adoption, and meta-learning writeback', async () => {
  const root = makeWorkspaceFixture({ withGit: true });
  const store = makeFakeStore();
  const t0 = Date.parse('2026-12-12T14:00:00+08:00');
  try {
    enqueueCandidate(root, {
      dedupeKey: 'test:pulse-threshold',
      source: 'pulse_l2_signal',
      signalId: 'drift:loop_stall_surge',
      subsystem: 'SILVERLINE',
      priority: 95,
      title: '校准主循环卡顿阈值配置',
      metricSpec: { subsystem: 'SILVERLINE', key: 'loop_stalls_1h', lowerIsBetter: true },
      suggestedTargets: ['repo/argent/pulse/core/config.mjs'],
    }, { nowMs: t0 });

    const snap0 = makeSnapshot({ stalls1h: 12 });
    const res = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: snap0,
      store,
      nowMs: t0,
      planner: async () => ({
        action: 'patch',
        hypothesis: '调整 STALL_WARN_THRESHOLD 从 20 到 25 并附回归测试',
        rationale: '降低低幅瞬态抖动误报',
        metricSpec: { subsystem: 'SILVERLINE', key: 'loop_stalls_1h', lowerIsBetter: true },
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 25;',
        }],
        testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'auto_applied');
    assert.equal(res.delivery, 'l2_auto');
    assert.ok(fs.readFileSync(path.join(root, 'repo/argent/pulse/core/config.mjs'), 'utf8').includes('= 25;'));
    assert.equal(store.audits.some((a) => a.kind === 'change_anchor'), true);

    const act1h = evaluateActiveRollouts(root, {
      snapshot: makeSnapshot({ stalls1h: 8 }),
      store,
      nowMs: t0 + 3600_000 + 1000,
    });
    assert.equal(act1h.length, 1);
    assert.equal(act1h[0].action, 'verified_1h');
    assert.equal(act1h[0].verdict, 'improved');

    const act24h = evaluateActiveRollouts(root, {
      snapshot: makeSnapshot({ stalls1h: 5 }),
      store,
      nowMs: t0 + 24 * 3600_000 + 1000,
    });
    assert.equal(act24h.length, 1);
    assert.equal(act24h[0].action, 'adopted');
    assert.equal(act24h[0].verdict, 'improved');

    const lessons = readLessons(root);
    assert.ok(lessons.entries.some((l) => l.experimentId === res.experimentId && l.verdict === 'improved'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 3. Automatic Rollback on Metric Worsening + 2x Rollback Auto-Lock to PR ─

test('engine: auto-rolls back on T+1h metric worsening and locks file to L2-PR after 2 consecutive rollbacks', async () => {
  const root = makeWorkspaceFixture({ withGit: false });
  const store = makeFakeStore();
  const t0 = Date.parse('2026-12-12T14:00:00+08:00');
  const targetFile = path.join(root, 'repo/argent/pulse/core/config.mjs');
  const originalContent = fs.readFileSync(targetFile, 'utf8');

  try {
    enqueueCandidate(root, {
      dedupeKey: 'test:rb-1',
      signalId: 'drift:loop_stall_surge',
      subsystem: 'SILVERLINE',
      priority: 95,
      title: '试验 1',
      metricSpec: { subsystem: 'SILVERLINE', key: 'loop_stalls_1h', lowerIsBetter: true },
    }, { nowMs: t0 });

    const r1 = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: makeSnapshot({ stalls1h: 12 }),
      store,
      nowMs: t0,
      useGitWorktree: false,
      planner: async () => ({
        action: 'patch',
        hypothesis: '试验调整 1',
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 30;',
        }],
        testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      }),
    });
    assert.equal(r1.status, 'auto_applied');
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('= 30;'));

    const rb1 = evaluateActiveRollouts(root, {
      snapshot: makeSnapshot({ stalls1h: 28 }),
      store,
      nowMs: t0 + 3600_000 + 1000,
    });
    assert.equal(rb1[0].action, 'auto_rolled_back');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalContent);

    const t2 = t0 + 2 * 3600_000;
    enqueueCandidate(root, {
      dedupeKey: 'test:rb-2',
      signalId: 'drift:loop_stall_surge',
      subsystem: 'SILVERLINE',
      priority: 95,
      title: '试验 2',
      metricSpec: { subsystem: 'SILVERLINE', key: 'loop_stalls_1h', lowerIsBetter: true },
    }, { nowMs: t2 });

    const r2 = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: makeSnapshot({ stalls1h: 12 }),
      store,
      nowMs: t2,
      useGitWorktree: false,
      planner: async () => ({
        action: 'patch',
        hypothesis: '试验调整 2',
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 28;',
        }],
        testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      }),
    });
    assert.equal(r2.status, 'auto_applied');

    const rb2 = evaluateActiveRollouts(root, {
      snapshot: makeSnapshot({ stalls1h: 12, critSubsystem: 'SILVERLINE' }),
      store,
      nowMs: t2 + 60_000,
    });
    assert.equal(rb2[0].action, 'auto_rolled_back');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalContent);

    const lessons = readLessons(root);
    assert.ok(lessons.lockedToPrPaths.includes('repo/argent/pulse/core/config.mjs'));

    const t3 = t2 + 3600_000;
    enqueueCandidate(root, {
      dedupeKey: 'test:rb-3',
      signalId: 'drift:loop_stall_surge',
      subsystem: 'SILVERLINE',
      priority: 95,
      title: '试验 3（应被锁为 PR）',
    }, { nowMs: t3 });

    const r3 = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: makeSnapshot({ stalls1h: 12 }),
      store,
      nowMs: t3,
      useGitWorktree: false,
      planner: async () => ({
        action: 'patch',
        hypothesis: '试验调整 3',
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 22;',
        }],
        testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      }),
    });
    assert.equal(r3.status, 'pr_ready');
    assert.equal(r3.delivery, 'l2_pr');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalContent);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 4. Core Runtime Files Always Route to L2-PR & Never Touch Production ────

test('engine: core runtime edits route strictly to L2-PR package with apply/rollback scripts, never mutating prod', async () => {
  const root = makeWorkspaceFixture({ withGit: false });
  const store = makeFakeStore();
  const t0 = Date.parse('2026-12-12T15:00:00+08:00');
  const coreFile = path.join(root, 'argent-host/src/agent/context-manager.mjs');
  const origCore = fs.readFileSync(coreFile, 'utf8');

  try {
    const snap = makeSnapshot({ kvHit: 72.5 });
    const ingested = ingestPulseSnapshotToRsiQueue(root, snap, { nowMs: t0 });
    assert.equal(ingested.length, 1);
    assert.equal(ingested[0].signalId, 'drift:kv_cache_degradation');

    const ingested2 = ingestPulseSnapshotToRsiQueue(root, snap, { nowMs: t0 + 60_000 });
    assert.equal(ingested2.length, 0);

    const res = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: snap,
      store,
      nowMs: t0,
      useGitWorktree: false,
      planner: async ({ evidence }) => {
        assert.ok(evidence.evidenceSha256);
        return {
          action: 'patch',
          hypothesis: '稳定前缀版本号缓存策略',
          rationale: '核心上下文模块走 L2-PR 交付审阅',
          ops: [{
            kind: 'replace_exact',
            path: 'argent-host/src/agent/context-manager.mjs',
            find: 'export const CACHE_PREFIX_VERSION = 1;',
            replace: 'export const CACHE_PREFIX_VERSION = 2;',
          }],
        };
      },
    });

    assert.equal(res.status, 'pr_ready');
    assert.equal(res.delivery, 'l2_pr');
    assert.equal(fs.readFileSync(coreFile, 'utf8'), origCore);
    const pkgAbs = path.join(root, res.packageDir);
    assert.ok(fs.existsSync(path.join(pkgAbs, 'REPORT.md')));
    assert.ok(fs.existsSync(path.join(pkgAbs, 'changes.patch')));
    assert.ok(fs.existsSync(path.join(pkgAbs, 'apply.mjs')));
    assert.ok(fs.existsSync(path.join(pkgAbs, 'rollback.mjs')));
    assert.ok(fs.existsSync(path.join(root, 'gpt-workspace/self-iterations', `${res.experimentId}.json`)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 5. Human Cooldown, Quiet Hours, Syntax Gate & L1 Verdict Meta-Learning ──

test('engine: respects quiet hours / human cooldown by downgrading L2-Auto to L2-PR, blocks bad syntax, and absorbs L1 verdicts', async () => {
  const root = makeWorkspaceFixture({ withGit: false });
  const store = makeFakeStore();
  const tQuiet = Date.parse('2026-12-12T04:00:00+08:00');
  try {
    enqueueCandidate(root, {
      dedupeKey: 'test:quiet-downgrade',
      subsystem: 'PULSE',
      priority: 95,
      title: '静默窗降级验证',
    }, { nowMs: tQuiet });

    const rQuiet = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: makeSnapshot(),
      store,
      nowMs: tQuiet,
      useGitWorktree: false,
      planner: async () => ({
        action: 'patch',
        hypothesis: '静默窗期间自动降级为 PR',
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 24;',
        }],
        testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      }),
    });
    assert.equal(rQuiet.status, 'pr_ready');
    assert.equal(rQuiet.downgradeReason, 'quiet_hours_cst_downgraded_to_pr');

    const tDay = Date.parse('2026-12-12T15:00:00+08:00');
    enqueueCandidate(root, {
      dedupeKey: 'test:bad-syntax',
      subsystem: 'PULSE',
      priority: 95,
      title: '语法错误拦截验证',
    }, { nowMs: tDay });
    const rBad = await runRsiCycle({
      root,
      mode: 'semi-auto',
      snapshot: makeSnapshot(),
      store,
      nowMs: tDay,
      useGitWorktree: false,
      planner: async () => ({
        action: 'patch',
        hypothesis: '故意引入语法错',
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = {{{;',
        }],
      }),
    });
    assert.equal(rBad.status, 'gate_failed');
    assert.equal(rBad.stageFailed, 'syntax_gate');

    const l1Lessons = recordL1VerdictsToRsiLessons(root, [{
      actionId: 'l1_4ebe2bdb',
      action: 'trigger_embedding_rebuild',
      subsystem: 'LANTERN',
      window: '24h',
      beforeValue: 10,
      afterValue: 2,
      verdict: 'improved',
    }], tDay);
    assert.equal(l1Lessons.length, 1);

    const summary = buildRsiStatusSummary(root, tDay);
    assert.ok(summary.lessonsCount >= 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 6. Real Git Worktree Isolation Verification ─────────────────────────────

test('sandbox: uses isolated git worktree without dirtying main repo working tree', () => {
  const root = makeWorkspaceFixture({ withGit: true });
  try {
    const res = runSandboxVerification({
      root,
      mode: 'semi-auto',
      testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      plan: {
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 26;',
        }],
      },
    });
    assert.equal(res.passed, true);
    assert.equal(res.sandboxBackend, 'git_worktree');
    assert.equal(res.effectiveTier, RSI_TIERS.L2_AUTO_ALLOWED);
    const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: path.join(root, 'repo'), encoding: 'utf8' });
    assert.equal(gitStatus.trim(), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 7. Concurrent Human Edit Protection (SHA Mismatch Guard) ───────────────

test('engine: refuses to overwrite concurrent human edit and downgrades safely to L2-PR', async () => {
  const root = makeWorkspaceFixture({ withGit: false });
  const t0 = Date.parse('2026-12-12T15:00:00+08:00');
  const target = path.join(root, 'repo/argent/pulse/core/config.mjs');
  try {
    const candidate = enqueueCandidate(root, {
      dedupeKey: 'test:concurrent-edit',
      subsystem: 'PULSE',
      priority: 99,
      title: '并发人工热修保护测试',
    }, { nowMs: t0 }).item;

    const sandboxRes = runSandboxVerification({
      root,
      mode: 'semi-auto',
      useGitWorktree: false,
      testFiles: ['repo/argent/pulse/test/sample-config.test.mjs'],
      plan: {
        ops: [{
          kind: 'replace_exact',
          path: 'repo/argent/pulse/core/config.mjs',
          find: 'export const STALL_WARN_THRESHOLD = 20;',
          replace: 'export const STALL_WARN_THRESHOLD = 25;',
        }],
      },
    });
    assert.equal(sandboxRes.passed, true);

    const humanEdit = 'export const STALL_WARN_THRESHOLD = 18; // human hotfix\nexport function getThreshold() { return STALL_WARN_THRESHOLD; }\n';
    fs.writeFileSync(target, humanEdit, 'utf8');

    const out = applyL2Auto({
      root,
      expId: 'rsi_exp_concurrent',
      candidate,
      plan: { hypothesis: 'test' },
      sandboxRes,
      nowMs: t0,
    });
    assert.equal(out.applied, false);
    assert.match(out.reason, /concurrent_modification_detected/);
    assert.equal(fs.readFileSync(target, 'utf8'), humanEdit);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
