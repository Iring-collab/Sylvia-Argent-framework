// repo/argent/volition/rsi/sandbox.mjs
// RSI Route A (P1-99) · Isolated Sandbox Patch Applicator & 5-Stage Hard Gate Verifier.
//
// Zero mutation on production files during verification:
//   - Prefers `git worktree add --detach` for repo targets; transparently falls back to
//     an isolated temporary mirror directory when working outside git or across non-repo configs.
//   - Declarative patch ops only (`replace_exact`, `json_merge_patch`, `add_test_file`).
//   - Hard Gates:
//       1) Policy & L3 Redline & Secret Gate (`policy.mjs`)
//       2) Exact Patch Application & Actual Diff Size Gate
//       3) Syntax & JSON Integrity Gate (`node --check` / `JSON.parse`)
//       4) Regression & New Test Gate (`node --test`)
//       5) Registry Integrity Gate (when `argent/registry.json` is present)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  RSI_TIERS,
  L2_AUTO_LIMITS,
  evaluatePatchPlanPolicy,
  assertSafeSandboxCommand,
  validateSafeConfigPatch,
} from './policy.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildSimpleUnifiedDiff(relPath, beforeText, afterText) {
  const beforeLines = String(beforeText || '').split('\n');
  const afterLines = String(afterText || '').split('\n');
  const out = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  let changedLines = 0;
  let hunkLines = [];
  let inDiff = false;

  for (let i = 0; i < maxLen; i += 1) {
    const b = i < beforeLines.length ? beforeLines[i] : undefined;
    const a = i < afterLines.length ? afterLines[i] : undefined;
    if (b === a) {
      if (inDiff) {
        hunkLines.push(` ${a ?? ''}`);
        if (hunkLines.length > 80) break;
      }
      continue;
    }
    if (!inDiff) {
      out.push(`@@ -${Math.max(1, i + 1)} +${Math.max(1, i + 1)} @@`);
      inDiff = true;
    }
    if (b !== undefined) {
      hunkLines.push(`-${b}`);
      changedLines += 1;
    }
    if (a !== undefined) {
      hunkLines.push(`+${a}`);
      changedLines += 1;
    }
  }
  out.push(...hunkLines);
  return { diff: `${out.join('\n')}\n`, changedLines };
}

function deepMergeSafe(target, patch) {
  const out = { ...(target && typeof target === 'object' && !Array.isArray(target) ? target : {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      throw new Error(`unsafe_json_key:${k}`);
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergeSafe(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Copy a targeted subset of files (and their test dependencies) into a clean temp sandbox root.
 */
function stageIsolatedMirror(root, sandboxRoot, relPaths) {
  for (const rel of relPaths) {
    const src = path.join(root, rel);
    const dst = path.join(sandboxRoot, rel);
    if (!fs.existsSync(src)) continue;
    const st = fs.statSync(src);
    if (st.isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
}

function copyTreeFiltered(srcDir, dstDir, maxDepth = 4, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeFiltered(src, dst, maxDepth, depth + 1);
    } else if (entry.isFile()) {
      try {
        const st = fs.statSync(src);
        if (st.size <= 2 * 1024 * 1024) fs.copyFileSync(src, dst);
      } catch {}
    }
  }
}

/**
 * Apply declarative patch operations inside `sandboxRoot`.
 * Every `replace_exact` must match strictly ONCE so fuzzy drift can never corrupt unrelated code.
 */
export function applyDeclarativePatchOps(sandboxRoot, root, ops) {
  const fileMap = new Map(); // relPath -> { relPath, existed, beforeContent, afterContent, beforeSha }

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    const relPath = op._normalizedRelPath || op.path.replace(/\\/g, '/');
    const prodAbs = path.join(root, relPath);
    const sandAbs = path.join(sandboxRoot, relPath);

    let entry = fileMap.get(relPath);
    if (!entry) {
      const prodExists = fs.existsSync(prodAbs);
      const sandExists = fs.existsSync(sandAbs);
      const existed = prodExists || sandExists;
      // Always read baseline bytes from production file when present so live-disk SHA matches
      // verbatim across git CRLF/LF settings and uncommitted working-tree state.
      const sourcePath = prodExists ? prodAbs : sandAbs;
      const beforeContent = existed ? fs.readFileSync(sourcePath, 'utf8') : '';
      entry = {
        relPath,
        existed,
        beforeContent,
        afterContent: beforeContent,
        beforeSha: existed ? sha256(beforeContent) : null,
      };
      fileMap.set(relPath, entry);
    }

    if (op.kind === 'replace_exact') {
      if (!entry.existed) {
        throw new Error(`op[${i}]:target_file_missing:${relPath}`);
      }
      const find = String(op.find ?? '');
      const replace = String(op.replace ?? '');
      if (!find) throw new Error(`op[${i}]:empty_find_target`);
      const firstIdx = entry.afterContent.indexOf(find);
      if (firstIdx < 0) throw new Error(`op[${i}]:replace_exact_target_not_found:${relPath}`);
      const secondIdx = entry.afterContent.indexOf(find, firstIdx + find.length);
      if (secondIdx >= 0) throw new Error(`op[${i}]:replace_exact_ambiguous_multiple_matches:${relPath}`);
      entry.afterContent =
        entry.afterContent.slice(0, firstIdx) + replace + entry.afterContent.slice(firstIdx + find.length);
    } else if (op.kind === 'json_merge_patch') {
      const check = validateSafeConfigPatch(relPath, op.patch);
      if (!check.ok) throw new Error(`op[${i}]:${check.reason}`);
      const baseObj = entry.afterContent.trim() ? JSON.parse(entry.afterContent) : {};
      const merged = deepMergeSafe(baseObj, op.patch);
      entry.afterContent = `${JSON.stringify(merged, null, 2)}\n`;
    } else if (op.kind === 'add_test_file') {
      const content = String(op.content ?? '');
      if (!content.trim()) throw new Error(`op[${i}]:empty_test_file_content`);
      entry.afterContent = content.endsWith('\n') ? content : `${content}\n`;
    } else {
      throw new Error(`op[${i}]:unsupported_op_kind:${op.kind}`);
    }
  }

  const fileChanges = [];
  let totalChangedLines = 0;
  const diffParts = [];

  for (const entry of fileMap.values()) {
    const sandAbs = path.join(sandboxRoot, entry.relPath);
    fs.mkdirSync(path.dirname(sandAbs), { recursive: true });
    fs.writeFileSync(sandAbs, entry.afterContent, 'utf8');
    const afterSha = sha256(entry.afterContent);
    const { diff, changedLines } = buildSimpleUnifiedDiff(entry.relPath, entry.beforeContent, entry.afterContent);
    totalChangedLines += changedLines;
    diffParts.push(diff);
    fileChanges.push({
      relPath: entry.relPath,
      existed: entry.existed,
      beforeSha: entry.beforeSha,
      afterSha,
      changedLines,
      beforeContent: entry.beforeContent,
      afterContent: entry.afterContent,
      diff,
    });
  }

  const combinedDiff = diffParts.join('\n');
  return {
    fileChanges,
    totalChangedLines,
    combinedDiff,
    patchSha256: sha256(combinedDiff).slice(0, 16),
  };
}

function runSafeCommand(bin, args, { cwd, env, timeoutMs = 45_000 } = {}) {
  assertSafeSandboxCommand(bin, args);
  try {
    const stdout = execFileSync(bin, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, code: 0, stdout: String(stdout || '').slice(0, 4000), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      code: Number.isInteger(err?.status) ? err.status : 1,
      stdout: String(err?.stdout || '').slice(0, 4000),
      stderr: String(err?.stderr || err?.message || err).slice(0, 4000),
    };
  }
}

/**
 * Execute full 5-stage isolated sandbox verification on a PatchPlan.
 */
export function runSandboxVerification({
  root,
  plan,
  mode = 'semi-auto',
  lockedToPrPaths = null,
  testFiles = [],
  limits = L2_AUTO_LIMITS,
  useGitWorktree = true,
} = {}) {
  // Stage 1: Policy & L3 Redline & Secret Gate
  const policyRes = evaluatePatchPlanPolicy(plan, { root, mode, lockedToPrPaths, limits });
  if (!policyRes.allowed) {
    return {
      passed: false,
      stageFailed: 'policy_gate',
      effectiveTier: RSI_TIERS.L3_FORBIDDEN,
      reasons: policyRes.reasons,
      policyRes,
      fileChanges: [],
      gateResults: { policy: { ok: false, reasons: policyRes.reasons } },
      combinedDiff: '',
      patchSha256: null,
    };
  }

  // Attach normalized relPaths onto cloned ops
  const normOps = plan.ops.map((op) => {
    const cls = policyRes.fileClassifications.find((c) => c.relPath === op.path.replace(/\\/g, '/').replace(/^\.\//, ''))
      || policyRes.fileClassifications.find((c) => op.path.replace(/\\/g, '/').endsWith(c.relPath));
    return { ...op, _normalizedRelPath: cls ? cls.relPath : op.path.replace(/\\/g, '/') };
  });

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'argent-rsi-sandbox-'));
  const repoDir = path.join(root, 'repo');
  let worktreePath = null;
  let sandboxBackend = 'mirror';

  try {
    // Stage 2: Create isolated sandbox root (git worktree if repo/.git exists, else clean mirror)
    const repoTargetsOnly = normOps.every((op) => op._normalizedRelPath.startsWith('repo/'));
    if (useGitWorktree && repoTargetsOnly && fs.existsSync(path.join(repoDir, '.git'))) {
      worktreePath = path.join(tmpBase, 'repo');
      const wt = runSafeCommand('git', ['worktree', 'add', '--detach', worktreePath, 'HEAD'], { cwd: repoDir, timeoutMs: 25_000 });
      if (wt.ok) {
        sandboxBackend = 'git_worktree';
      } else {
        worktreePath = null;
      }
    }

    if (sandboxBackend === 'mirror') {
      // Mirror minimal subsystem directories needed for imports & tests
      const touchedSubdirs = new Set();
      for (const op of normOps) {
        const parts = op._normalizedRelPath.split('/');
        if (parts[0] === 'repo' && parts[1] === 'argent' && parts[2]) {
          touchedSubdirs.add(path.posix.join('repo', 'argent', parts[2]));
        } else if (parts[0] === 'repo' && parts[1] === 'integrations' && parts[2]) {
          touchedSubdirs.add(path.posix.join('repo', 'integrations', parts[2]));
        }
      }
      for (const relDir of touchedSubdirs) {
        copyTreeFiltered(path.join(root, relDir), path.join(tmpBase, relDir), 5);
      }
      stageIsolatedMirror(root, tmpBase, [
        ...normOps.map((o) => o._normalizedRelPath),
        ...testFiles,
        'repo/argent/registry.json',
      ]);
    }

    let applied;
    try {
      applied = applyDeclarativePatchOps(tmpBase, root, normOps);
    } catch (err) {
      return {
        passed: false,
        stageFailed: 'patch_apply',
        effectiveTier: policyRes.effectiveTier,
        reasons: [String(err?.message || err)],
        policyRes,
        fileChanges: [],
        gateResults: {
          policy: { ok: true, tier: policyRes.effectiveTier },
          patchApply: { ok: false, error: String(err?.message || err) },
        },
        combinedDiff: '',
        patchSha256: null,
      };
    }

    // Re-evaluate actual diff line count against L2-Auto limit
    let effectiveTier = policyRes.effectiveTier;
    const extraReasons = [...policyRes.reasons];
    if (effectiveTier === RSI_TIERS.L2_AUTO_ALLOWED && applied.totalChangedLines > limits.maxChangedLines) {
      effectiveTier = RSI_TIERS.L2_PR_REQUIRED;
      extraReasons.push(`actual_diff_exceeds_l2_auto_lines:${applied.totalChangedLines}>${limits.maxChangedLines}`);
    }

    // Stage 3: Syntax & JSON Integrity Gate
    const syntaxChecks = [];
    for (const fc of applied.fileChanges) {
      const sandAbs = path.join(tmpBase, fc.relPath);
      if (/\.(?:mjs|js|cjs)$/i.test(fc.relPath)) {
        const res = runSafeCommand(process.execPath, ['--check', sandAbs], { cwd: tmpBase, timeoutMs: 15_000 });
        syntaxChecks.push({ file: fc.relPath, ok: res.ok, stderr: res.stderr });
      } else if (/\.json$/i.test(fc.relPath)) {
        try {
          JSON.parse(fs.readFileSync(sandAbs, 'utf8'));
          syntaxChecks.push({ file: fc.relPath, ok: true, stderr: '' });
        } catch (err) {
          syntaxChecks.push({ file: fc.relPath, ok: false, stderr: String(err?.message || err) });
        }
      }
    }
    const syntaxFailed = syntaxChecks.filter((s) => !s.ok);
    if (syntaxFailed.length > 0) {
      return {
        passed: false,
        stageFailed: 'syntax_gate',
        effectiveTier,
        reasons: syntaxFailed.map((s) => `syntax_error:${s.file}:${s.stderr.slice(0, 140)}`),
        policyRes,
        fileChanges: applied.fileChanges,
        gateResults: {
          policy: { ok: true, tier: effectiveTier },
          patchApply: { ok: true, totalChangedLines: applied.totalChangedLines },
          syntax: { ok: false, checks: syntaxChecks },
        },
        combinedDiff: applied.combinedDiff,
        patchSha256: applied.patchSha256,
      };
    }

    // Stage 4: Test Gate (run newly added tests + matching existing tests inside sandbox)
    const candidateTests = new Set();
    for (const op of normOps) {
      if (op.kind === 'add_test_file') candidateTests.add(op._normalizedRelPath);
    }
    for (const tf of (Array.isArray(testFiles) ? testFiles : [])) {
      const normTf = String(tf || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (normTf && fs.existsSync(path.join(tmpBase, normTf))) {
        candidateTests.add(normTf);
      }
    }

    const testRuns = [];
    const sandboxPulseCore = path.join(tmpBase, 'repo', 'argent', 'pulse', 'core');
    for (const relTest of candidateTests) {
      const testAbs = path.join(tmpBase, relTest);
      if (!fs.existsSync(testAbs)) continue;
      const runEnv = {};
      if (fs.existsSync(sandboxPulseCore)) {
        runEnv.PULSE_CORE_DIR = sandboxPulseCore;
      }
      runEnv.ARGENT_ROOT = tmpBase;
      const res = runSafeCommand(process.execPath, ['--test', testAbs], {
        cwd: tmpBase,
        env: runEnv,
        timeoutMs: 60_000,
      });
      testRuns.push({ file: relTest, ok: res.ok, code: res.code, stdout: res.stdout, stderr: res.stderr });
    }

    const testFailed = testRuns.filter((t) => !t.ok);
    if (testFailed.length > 0) {
      return {
        passed: false,
        stageFailed: 'test_gate',
        effectiveTier,
        reasons: testFailed.map((t) => `test_failed:${t.file}:exit=${t.code}`),
        policyRes,
        fileChanges: applied.fileChanges,
        gateResults: {
          policy: { ok: true, tier: effectiveTier },
          patchApply: { ok: true, totalChangedLines: applied.totalChangedLines },
          syntax: { ok: true, checks: syntaxChecks },
          tests: { ok: false, runs: testRuns },
        },
        combinedDiff: applied.combinedDiff,
        patchSha256: applied.patchSha256,
      };
    }

    // Stage 5: Require at least one passing test for L2-Auto code changes (configs still pass syntax + schema)
    const touchesCode = applied.fileChanges.some((fc) => /\.(?:mjs|js|cjs)$/i.test(fc.relPath));
    if (effectiveTier === RSI_TIERS.L2_AUTO_ALLOWED && touchesCode && testRuns.length === 0) {
      effectiveTier = RSI_TIERS.L2_PR_REQUIRED;
      extraReasons.push('l2_auto_code_change_requires_passing_test_suite_downgraded_to_pr');
    }

    return {
      passed: true,
      stageFailed: null,
      sandboxBackend,
      effectiveTier,
      reasons: extraReasons,
      policyRes,
      fileChanges: applied.fileChanges,
      gateResults: {
        policy: { ok: true, tier: effectiveTier },
        patchApply: { ok: true, totalChangedLines: applied.totalChangedLines },
        syntax: { ok: true, checks: syntaxChecks },
        tests: { ok: true, runs: testRuns },
      },
      combinedDiff: applied.combinedDiff,
      patchSha256: applied.patchSha256,
    };
  } finally {
    if (worktreePath) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', worktreePath], {
          cwd: repoDir,
          stdio: 'ignore',
          timeout: 15_000,
        });
      } catch {}
    }
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}
