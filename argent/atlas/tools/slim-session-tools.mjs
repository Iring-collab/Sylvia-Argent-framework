#!/usr/bin/env node
// repo/argent/atlas/tools/slim-session-tools.mjs
// ATLAS × SILVERLINE 存量与常态化冷层会话 frames.jsonl 无损瘦身、还原校验与备份回收工具
//
// 安全铁律（P1-91 + P1-93 + P1-95 ATLAS Memory Governance）：
//   1. 默认 dryRun=true（0 写盘）；
//   2. apply=true 时：
//      - 文件热写保护：nowMs - beforeStat.mtimeMs >= minIdleMs（默认 30min，防活跃会话并发写）；
//      - 思考链冷层判定：优先读取尾帧真实对话时间戳 lastFrameTsMs（nowMs - lastFrameTsMs >= reasoningMinIdleMs，默认 24h），
//        彻底避免维护工具自身重写文件刷新 mtime 后把几个月前的老会话误判为热会话；
//      - rename 前执行 mtime/size/ino 竞态防吞帧守卫；
//   3. 先写入 ATLAS tool-vault → 逐条回读并校验 SHA-256 → 1:1 保留原帧所有结构与语义字段（绝不动 assistant.text）
//      → 备份原文件（含 SHA-256 receipt）→ 原子替换并恢复原文件属主与权限；
//   4. hydrateSessionFrames() 提供工具帧 + 思考链帧的整会话严格等效还原与断链检测；
//   5. gcVerifiedBackups() 仅在 live 会话通过全量门牌验真且超保护期后才回收 .bak 原件。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  shouldFoldToolPayload,
  shouldFoldReasoningPayload,
  extractStructuredDigest,
  extractReasoningDigest,
  renderSilverlineToolRef,
  renderSilverlineReasoningRef,
  DEFAULT_MIN_REASONING_FOLD_CHARS,
} from '../../silverline/core/tool-digest.mjs';
import { createAtlasToolVault } from '../core/tool-vault.mjs';

export const DEFAULT_REASONING_MIN_IDLE_MS = 24 * 3600_000;
const TAIL_SCAN_BYTES = 65536;

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function restoreOwnerAndMode(targetPath, stat) {
  if (!stat) return;
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const cur = fs.statSync(targetPath);
      if (cur.uid !== stat.uid || cur.gid !== stat.gid) {
        fs.chownSync(targetPath, stat.uid, stat.gid);
      }
    }
    fs.chmodSync(targetPath, stat.mode & 0o7777);
  } catch (err) {
    console.warn(`[slim-session-tools] 属主/权限恢复失败 ${targetPath}: ${err?.message || err}`);
  }
}

function snapshotStat(targetPath) {
  try {
    const st = fs.statSync(targetPath);
    return { uid: st.uid, gid: st.gid, mode: st.mode, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

function parseFrameTsMs(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const raw = frame.t ?? frame.at ?? frame.ts ?? frame.createdAt ?? frame.updatedAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : (raw > 1e9 ? raw * 1000 : null);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * O(1) 读取 frames.jsonl 末尾窗口，提取最后一帧真实对话时间（ms）；取不到时返回 null（调用方回落文件 mtimeMs）。
 */
export function readLastFrameTimestampMs(framesPath, stat = null) {
  try {
    const st = stat || fs.statSync(framesPath);
    if (!st || st.size <= 0) return null;
    const len = Math.min(st.size, TAIL_SCAN_BYTES);
    const start = Math.max(0, st.size - len);
    const fd = fs.openSync(framesPath, 'r');
    let chunkStr = '';
    try {
      const buf = Buffer.alloc(len);
      const readBytes = fs.readSync(fd, buf, 0, len, start);
      chunkStr = buf.subarray(0, readBytes).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunkStr.split('\n');
    const firstIdx = start > 0 ? 1 : 0; // drop possibly truncated first line when sliced mid-file
    for (let i = lines.length - 1; i >= firstIdx; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const frame = JSON.parse(line);
        const ts = parseFrameTsMs(frame);
        if (Number.isFinite(ts)) return ts;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return null;
}

function sanitizePtrToken(raw, fallback) {
  const s = String(raw || '').trim();
  if (/^[A-Za-z0-9._~:-]{1,128}$/.test(s) && !s.includes('..')) return s;
  const cleaned = s.replace(/[^A-Za-z0-9._~:-]/g, '_').replace(/\.\.+/g, '_').slice(0, 128);
  return cleaned || fallback;
}

export function slimSessionFramesFile({
  sessionId,
  framesPath,
  vaultDir,
  backupDir,
  vault: externalVault = null,
  apply = false,
  minFoldChars = 4096,
  minIdleMs = 0,
  foldReasoning = false,
  minReasoningChars = DEFAULT_MIN_REASONING_FOLD_CHARS,
  reasoningMinIdleMs = DEFAULT_REASONING_MIN_IDLE_MS,
  nowMs = Date.now(),
}) {
  const safeSessionId = sanitizePtrToken(sessionId, 'session');
  const beforeStat = snapshotStat(framesPath);
  if (!beforeStat) {
    return { ok: false, mode: 'missing', sessionId: safeSessionId, error: 'frames_not_found' };
  }

  const fileAgeMs = nowMs - beforeStat.mtimeMs;
  const allowToolFold = minIdleMs <= 0 || fileAgeMs >= minIdleMs;
  const lastFrameTsMs = readLastFrameTimestampMs(framesPath, beforeStat);
  // Reasoning cold-check: file must still satisfy hot-write guard (minIdleMs),
  // AND its true dialogue age (min of file mtime or last frame timestamp, falling back to mtime) must exceed reasoningMinIdleMs.
  const effectiveDialogueTsMs = Number.isFinite(lastFrameTsMs)
    ? Math.min(lastFrameTsMs, beforeStat.mtimeMs)
    : beforeStat.mtimeMs;
  const dialogueAgeMs = nowMs - effectiveDialogueTsMs;
  const allowReasoningFold =
    Boolean(foldReasoning) &&
    allowToolFold &&
    (reasoningMinIdleMs <= 0 || dialogueAgeMs >= reasoningMinIdleMs);

  if (!allowToolFold && !allowReasoningFold) {
    return {
      ok: true,
      mode: 'skipped_hot',
      reason: 'cooling_window',
      sessionId: safeSessionId,
      totalFrames: 0,
      eligibleFrames: 0,
      eligibleToolResults: 0,
      eligibleToolCalls: 0,
      eligibleReasoning: 0,
      foldedFrames: 0,
      foldedToolFrames: 0,
      foldedReasoningFrames: 0,
      reasoningCovered: false,
      lastFrameTsMs,
      originalBytes: beforeStat.size,
      estimatedSavedBytes: 0,
      savedBytes: 0,
      receiptPath: null,
    };
  }

  const rawBuf = fs.readFileSync(framesPath);
  const originalBytes = rawBuf.length;
  const originalSha = sha256Buf(rawBuf);
  const lines = rawBuf.toString('utf8').split('\n');
  const ownVault = apply && !externalVault ? createAtlasToolVault(vaultDir) : null;
  const vault = apply ? (externalVault || ownVault) : null;

  let totalFrames = 0;
  let eligibleFrames = 0;
  let eligibleToolResults = 0;
  let eligibleToolCalls = 0;
  let eligibleReasoning = 0;
  let foldedFrames = 0;
  let foldedToolFrames = 0;
  let foldedReasoningFrames = 0;
  let savedBytes = 0;
  const outLines = [];

  try {
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      if (!rawLine.trim()) {
        outLines.push(rawLine);
        continue;
      }
      let frame;
      try {
        frame = JSON.parse(rawLine);
      } catch {
        outLines.push(rawLine);
        continue;
      }
      totalFrames += 1;

      if (
        allowReasoningFold &&
        frame.type === 'assistant' &&
        !frame.atlasReasoningPtr &&
        typeof frame.reasoning === 'string' &&
        frame.reasoning.length > 0
      ) {
        const rDecision = shouldFoldReasoningPayload(frame.reasoning, { minReasoningChars });
        if (rDecision.fold) {
          eligibleFrames += 1;
          eligibleReasoning += 1;
          const rDigest = extractReasoningDigest(frame.reasoning);
          const rCallId = sanitizePtrToken(`reasoning_seq_${frame.seq ?? i}`, `reasoning_${i}`);

          if (!apply) {
            const mockRef = renderSilverlineReasoningRef(`atlas:tool:202612p1:${safeSessionId}#call=${rCallId}`, rDigest);
            savedBytes += Math.max(0, Buffer.byteLength(frame.reasoning, 'utf8') - Buffer.byteLength(mockRef, 'utf8'));
            outLines.push(rawLine);
            continue;
          }

          const putRes = vault.put({
            sessionId: safeSessionId,
            callId: rCallId,
            toolName: 'assistant_reasoning',
            kind: 'reasoning',
            content: frame.reasoning,
          });
          const verify = vault.get(putRes.ptr);
          if (!verify.ok || verify.record.content !== frame.reasoning) {
            throw new Error(`Vault reasoning readback verification failed for ${putRes.ptr}: ${verify.code || 'content_mismatch'}`);
          }

          const refText = renderSilverlineReasoningRef(putRes.ptr, rDigest);
          const nextFrame = {
            ...frame,
            reasoning: refText,
            atlasReasoningPtr: putRes.ptr,
            atlasReasoningSha256: putRes.sha256,
            atlasReasoningBytes: rDigest.bytes,
          };
          const nextLine = JSON.stringify(nextFrame);
          savedBytes += Math.max(0, Buffer.byteLength(rawLine, 'utf8') - Buffer.byteLength(nextLine, 'utf8'));
          foldedFrames += 1;
          foldedReasoningFrames += 1;
          outLines.push(nextLine);
          continue;
        }
        outLines.push(rawLine);
        continue;
      }

      if (!allowToolFold || frame.atlasToolPtr) {
        outLines.push(rawLine);
        continue;
      }

      const isToolResult = frame.type === 'tool_result' && typeof frame.content === 'string';
      const isToolCall =
        frame.type === 'tool_call' &&
        frame.args &&
        typeof frame.args === 'object' &&
        typeof frame.args._folded !== 'string';

      if (!isToolResult && !isToolCall) {
        outLines.push(rawLine);
        continue;
      }

      const payloadText = isToolResult ? frame.content : JSON.stringify(frame.args);
      const toolName = String(frame.name || 'tool');
      const decision = shouldFoldToolPayload(toolName, payloadText, {
        minFoldChars,
        meta: { ok: frame.ok, isError: frame.isError },
        allowErrorFold: isToolCall,
      });

      if (!decision.fold) {
        outLines.push(rawLine);
        continue;
      }

      eligibleFrames += 1;
      if (isToolResult) eligibleToolResults += 1;
      else eligibleToolCalls += 1;

      const digest = extractStructuredDigest(toolName, payloadText);
      const callId = sanitizePtrToken(frame.callId, `seq_${frame.seq ?? i}`);

      if (!apply) {
        const mockRef = renderSilverlineToolRef(`atlas:tool:202612p1:${safeSessionId}#call=${callId}`, digest);
        savedBytes += Math.max(0, Buffer.byteLength(payloadText, 'utf8') - Buffer.byteLength(mockRef, 'utf8'));
        outLines.push(rawLine);
        continue;
      }

      const putRes = vault.put({
        sessionId: safeSessionId,
        callId: isToolCall ? `${callId}_args` : callId,
        toolName,
        kind: frame.type,
        content: payloadText,
      });

      const verify = vault.get(putRes.ptr);
      if (!verify.ok || verify.record.content !== payloadText) {
        throw new Error(`Vault readback verification failed for ${putRes.ptr}: ${verify.code || 'content_mismatch'}`);
      }

      const refText = renderSilverlineToolRef(putRes.ptr, digest);
      const nextFrame = isToolResult
        ? { ...frame, content: refText, atlasToolPtr: putRes.ptr, atlasToolSha256: putRes.sha256, atlasToolBytes: digest.bytes }
        : { ...frame, args: { _folded: refText }, atlasToolPtr: putRes.ptr, atlasToolSha256: putRes.sha256, atlasToolBytes: digest.bytes };

      const nextLine = JSON.stringify(nextFrame);
      savedBytes += Math.max(0, Buffer.byteLength(rawLine, 'utf8') - Buffer.byteLength(nextLine, 'utf8'));
      foldedFrames += 1;
      foldedToolFrames += 1;
      outLines.push(nextLine);
    }

    if (!apply || foldedFrames === 0) {
      return {
        ok: true,
        mode: apply ? 'apply_noop' : 'dry_run',
        sessionId: safeSessionId,
        totalFrames,
        eligibleFrames,
        eligibleToolResults,
        eligibleToolCalls,
        eligibleReasoning,
        foldedFrames,
        foldedToolFrames,
        foldedReasoningFrames,
        reasoningCovered: !foldReasoning || allowReasoningFold,
        lastFrameTsMs,
        originalBytes,
        estimatedSavedBytes: savedBytes,
        savedBytes: 0,
        receiptPath: null,
        afterStat: beforeStat,
      };
    }

    const preSwapStat = snapshotStat(framesPath);
    if (
      !preSwapStat ||
      preSwapStat.mtimeMs !== beforeStat.mtimeMs ||
      preSwapStat.size !== beforeStat.size ||
      preSwapStat.ino !== beforeStat.ino
    ) {
      return {
        ok: true,
        mode: 'skipped_concurrent_write',
        reason: 'file_changed_during_slim',
        sessionId: safeSessionId,
        totalFrames,
        eligibleFrames,
        eligibleToolResults,
        eligibleToolCalls,
        eligibleReasoning,
        foldedFrames: 0,
        foldedToolFrames: 0,
        foldedReasoningFrames: 0,
        reasoningCovered: false,
        lastFrameTsMs,
        originalBytes,
        estimatedSavedBytes: savedBytes,
        savedBytes: 0,
        receiptPath: null,
      };
    }

    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupPath = path.join(backupDir, `${safeSessionId}.frames.jsonl.bak.${stamp}`);
    fs.writeFileSync(backupPath, rawBuf);
    if (sha256Buf(fs.readFileSync(backupPath)) !== originalSha) {
      throw new Error('Backup checksum verification failed');
    }

    const nextBuf = Buffer.from(outLines.join('\n'), 'utf8');
    const tmpPath = `${framesPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, nextBuf);

    const finalStat = snapshotStat(framesPath);
    if (
      !finalStat ||
      finalStat.mtimeMs !== beforeStat.mtimeMs ||
      finalStat.size !== beforeStat.size ||
      finalStat.ino !== beforeStat.ino
    ) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      try { fs.rmSync(backupPath, { force: true }); } catch {}
      return {
        ok: true,
        mode: 'skipped_concurrent_write',
        reason: 'file_changed_before_rename',
        sessionId: safeSessionId,
        totalFrames,
        eligibleFrames,
        eligibleToolResults,
        eligibleToolCalls,
        eligibleReasoning,
        foldedFrames: 0,
        foldedToolFrames: 0,
        foldedReasoningFrames: 0,
        reasoningCovered: false,
        lastFrameTsMs,
        originalBytes,
        estimatedSavedBytes: savedBytes,
        savedBytes: 0,
        receiptPath: null,
      };
    }

    fs.renameSync(tmpPath, framesPath);
    restoreOwnerAndMode(framesPath, beforeStat);
    const afterStat = snapshotStat(framesPath);

    const receipt = {
      sessionId: safeSessionId,
      framesPath: path.resolve(framesPath),
      backupPath: path.resolve(backupPath),
      originalSha256: originalSha,
      originalBytes,
      newSha256: sha256Buf(nextBuf),
      newBytes: nextBuf.length,
      foldedFrames,
      foldedToolFrames,
      foldedReasoningFrames,
      createdAt: new Date(nowMs).toISOString(),
    };
    const receiptPath = path.join(backupDir, `${safeSessionId}.receipt.${stamp}.json`);
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

    return {
      ok: true,
      mode: 'applied',
      sessionId: safeSessionId,
      totalFrames,
      eligibleFrames,
      eligibleToolResults,
      eligibleToolCalls,
      eligibleReasoning,
      foldedFrames,
      foldedToolFrames,
      foldedReasoningFrames,
      reasoningCovered: !foldReasoning || allowReasoningFold,
      lastFrameTsMs,
      originalBytes,
      newBytes: nextBuf.length,
      savedBytes: originalBytes - nextBuf.length,
      receiptPath,
      afterStat,
    };
  } finally {
    if (ownVault) ownVault.close();
  }
}

export function rollbackSessionFrames(receiptPath) {
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const backupBuf = fs.readFileSync(receipt.backupPath);
  const actualSha = sha256Buf(backupBuf);
  if (actualSha !== receipt.originalSha256) {
    throw new Error(`Rollback aborted: backup SHA-256 mismatch (${actualSha} !== ${receipt.originalSha256})`);
  }
  const tmpPath = `${receipt.framesPath}.rollback.${process.pid}`;
  const prevOwner = snapshotStat(receipt.framesPath);
  fs.writeFileSync(tmpPath, backupBuf);
  fs.renameSync(tmpPath, receipt.framesPath);
  restoreOwnerAndMode(receipt.framesPath, prevOwner);
  return { ok: true, restored: receipt.framesPath, sha256: actualSha, bytes: backupBuf.length };
}

export function hydrateSessionFrames({
  framesPath,
  vaultDir,
  vault: externalVault = null,
  verifySha = true,
  includeFrames = false,
}) {
  const raw = fs.readFileSync(framesPath, 'utf8');
  const lines = raw.split('\n');
  const ownVault = !externalVault ? createAtlasToolVault(vaultDir) : null;
  const vault = externalVault || ownVault;

  let totalFrames = 0;
  let pointerFrames = 0;
  let toolPointerFrames = 0;
  let reasoningPointerFrames = 0;
  let restoredFrames = 0;
  const brokenPtrs = [];
  const hydrated = includeFrames ? [] : null;

  try {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      totalFrames += 1;

      const hasToolPtr = Boolean(frame.atlasToolPtr);
      const hasReasoningPtr = Boolean(frame.atlasReasoningPtr);
      if (!hasToolPtr && !hasReasoningPtr) {
        if (hydrated) hydrated.push(frame);
        continue;
      }

      const clone = hydrated ? { ...frame } : null;
      let frameBroken = false;

      if (hasToolPtr) {
        pointerFrames += 1;
        toolPointerFrames += 1;
        const ptr = String(frame.atlasToolPtr);
        const res = vault.get(ptr);
        if (!res.ok) {
          brokenPtrs.push({ seq: frame.seq ?? i, field: 'tool', ptr, code: res.code || 'GET_FAILED' });
          frameBroken = true;
        } else if (verifySha && frame.atlasToolSha256 && res.record.sha256 !== frame.atlasToolSha256) {
          brokenPtrs.push({
            seq: frame.seq ?? i,
            field: 'tool',
            ptr,
            code: 'FRAME_SHA_MISMATCH',
            expected: frame.atlasToolSha256,
            actual: res.record.sha256,
          });
          frameBroken = true;
        } else {
          restoredFrames += 1;
          if (clone) {
            delete clone.atlasToolPtr;
            delete clone.atlasToolSha256;
            delete clone.atlasToolBytes;
            if (clone.type === 'tool_result') {
              clone.content = res.record.content;
            } else if (clone.type === 'tool_call') {
              try {
                clone.args = JSON.parse(res.record.content);
              } catch {
                clone.args = { _raw: res.record.content };
              }
            }
          }
        }
      }

      if (hasReasoningPtr) {
        pointerFrames += 1;
        reasoningPointerFrames += 1;
        const ptr = String(frame.atlasReasoningPtr);
        const res = vault.get(ptr);
        if (!res.ok) {
          brokenPtrs.push({ seq: frame.seq ?? i, field: 'reasoning', ptr, code: res.code || 'GET_FAILED' });
          frameBroken = true;
        } else if (verifySha && frame.atlasReasoningSha256 && res.record.sha256 !== frame.atlasReasoningSha256) {
          brokenPtrs.push({
            seq: frame.seq ?? i,
            field: 'reasoning',
            ptr,
            code: 'FRAME_SHA_MISMATCH',
            expected: frame.atlasReasoningSha256,
            actual: res.record.sha256,
          });
          frameBroken = true;
        } else {
          restoredFrames += 1;
          if (clone) {
            delete clone.atlasReasoningPtr;
            delete clone.atlasReasoningSha256;
            delete clone.atlasReasoningBytes;
            clone.reasoning = res.record.content;
          }
        }
      }

      if (hydrated) hydrated.push(frameBroken ? frame : clone);
    }

    return {
      ok: brokenPtrs.length === 0,
      framesPath: path.resolve(framesPath),
      totalFrames,
      pointerFrames,
      toolPointerFrames,
      reasoningPointerFrames,
      restoredFrames,
      brokenCount: brokenPtrs.length,
      brokenPtrs: brokenPtrs.slice(0, 20),
      ...(includeFrames ? { frames: hydrated } : {}),
    };
  } finally {
    if (ownVault) ownVault.close();
  }
}

export function gcVerifiedBackups({
  backupDir,
  vaultDir,
  vault: externalVault = null,
  maxAgeHours = 48,
  dryRun = false,
  nowMs = Date.now(),
}) {
  if (!fs.existsSync(backupDir)) {
    return { ok: true, scannedReceipts: 0, cleaned: 0, reclaimedBytes: 0, reclaimedMB: 0, keptRecent: 0, keptFailedVerify: 0, alreadyCleaned: 0, brokenReceipts: [] };
  }
  const ownVault = !externalVault ? createAtlasToolVault(vaultDir) : null;
  const vault = externalVault || ownVault;
  const maxAgeMs = Math.max(0, Number(maxAgeHours)) * 3600 * 1000;

  let scannedReceipts = 0;
  let cleaned = 0;
  let reclaimedBytes = 0;
  let keptRecent = 0;
  let keptFailedVerify = 0;
  let alreadyCleaned = 0;
  const brokenReceipts = [];

  try {
    for (const name of fs.readdirSync(backupDir)) {
      if (!name.includes('.receipt.') || !name.endsWith('.json')) continue;
      scannedReceipts += 1;
      const receiptPath = path.join(backupDir, name);
      let receipt;
      try {
        receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      } catch {
        continue;
      }
      if (!receipt?.backupPath || !fs.existsSync(receipt.backupPath)) {
        alreadyCleaned += 1;
        continue;
      }
      const createdTs = Date.parse(receipt.createdAt || '');
      const bakStat = fs.statSync(receipt.backupPath);
      const refTs = Number.isFinite(createdTs) ? createdTs : bakStat.mtimeMs;
      if (maxAgeMs > 0 && nowMs - refTs < maxAgeMs) {
        keptRecent += 1;
        continue;
      }

      let verified = false;
      if (receipt.framesPath && fs.existsSync(receipt.framesPath)) {
        const h = hydrateSessionFrames({ framesPath: receipt.framesPath, vault, verifySha: true, includeFrames: false });
        if (h.ok) {
          verified = true;
        } else {
          keptFailedVerify += 1;
          brokenReceipts.push({ receipt: name, sessionId: receipt.sessionId, brokenCount: h.brokenCount, brokenPtrs: h.brokenPtrs.slice(0, 3) });
        }
      } else {
        keptFailedVerify += 1;
        brokenReceipts.push({ receipt: name, sessionId: receipt.sessionId, reason: 'live_frames_missing' });
      }

      if (!verified) continue;
      reclaimedBytes += bakStat.size;
      cleaned += 1;
      if (!dryRun) {
        fs.rmSync(receipt.backupPath, { force: true });
        receipt.backupCleanedAt = new Date(nowMs).toISOString();
        receipt.backupReclaimedBytes = bakStat.size;
        const tmp = `${receiptPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, receiptPath);
      }
    }

    return {
      ok: brokenReceipts.length === 0,
      dryRun,
      scannedReceipts,
      cleaned,
      reclaimedBytes,
      reclaimedMB: Number((reclaimedBytes / 1048576).toFixed(2)),
      keptRecent,
      keptFailedVerify,
      alreadyCleaned,
      brokenReceipts: brokenReceipts.slice(0, 20),
    };
  } finally {
    if (ownVault) ownVault.close();
  }
}

export function analyzeSessionsStorage(sessionsDir) {
  const byType = Object.create(null);
  let sessions = 0;
  let totalBytes = 0;
  let totalFrames = 0;
  let assistantReasoningBytes = 0;
  let inlineReasoningBytes = 0;
  let assistantTextBytes = 0;
  let foldedPtrFrames = 0;
  let foldedToolFrames = 0;
  let foldedReasoningFrames = 0;

  if (!fs.existsSync(sessionsDir)) {
    return {
      sessions: 0,
      totalBytes: 0,
      totalMB: 0,
      totalFrames: 0,
      foldedPtrFrames: 0,
      foldedToolFrames: 0,
      foldedReasoningFrames: 0,
      assistantReasoningBytes: 0,
      assistantReasoningMB: 0,
      assistantReasoningPct: 0,
      inlineReasoningBytes: 0,
      inlineReasoningMB: 0,
      assistantTextBytes: 0,
      assistantTextMB: 0,
      byType: {},
    };
  }

  for (const ent of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const fp = path.join(sessionsDir, ent.name, 'frames.jsonl');
    let st;
    try { st = fs.statSync(fp); } catch { continue; }
    if (!st.isFile()) continue;
    sessions += 1;
    totalBytes += st.size;

    let raw = '';
    try { raw = fs.readFileSync(fp, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      totalFrames += 1;
      const t = String(frame.type || 'unknown');
      if (!byType[t]) byType[t] = { frames: 0, bytes: 0 };
      byType[t].frames += 1;
      byType[t].bytes += lineBytes;
      if (frame.atlasToolPtr) {
        foldedPtrFrames += 1;
        foldedToolFrames += 1;
      }
      if (frame.atlasReasoningPtr) {
        foldedPtrFrames += 1;
        foldedReasoningFrames += 1;
      }
      if (t === 'assistant') {
        if (typeof frame.reasoning === 'string' && frame.reasoning) {
          const rb = Buffer.byteLength(frame.reasoning, 'utf8');
          assistantReasoningBytes += rb;
          if (!frame.atlasReasoningPtr) inlineReasoningBytes += rb;
        }
        const body = typeof frame.text === 'string' ? frame.text : (typeof frame.content === 'string' ? frame.content : '');
        if (body) assistantTextBytes += Buffer.byteLength(body, 'utf8');
      }
    }
  }

  const formattedByType = {};
  for (const [k, v] of Object.entries(byType).sort((a, b) => b[1].bytes - a[1].bytes)) {
    formattedByType[k] = {
      frames: v.frames,
      bytes: v.bytes,
      mb: Number((v.bytes / 1048576).toFixed(2)),
      pct: totalBytes > 0 ? Number(((v.bytes / totalBytes) * 100).toFixed(2)) : 0,
    };
  }

  return {
    sessions,
    totalBytes,
    totalMB: Number((totalBytes / 1048576).toFixed(2)),
    totalFrames,
    foldedPtrFrames,
    foldedToolFrames,
    foldedReasoningFrames,
    assistantReasoningBytes,
    assistantReasoningMB: Number((assistantReasoningBytes / 1048576).toFixed(2)),
    assistantReasoningPct: totalBytes > 0 ? Number(((assistantReasoningBytes / totalBytes) * 100).toFixed(2)) : 0,
    inlineReasoningBytes,
    inlineReasoningMB: Number((inlineReasoningBytes / 1048576).toFixed(2)),
    assistantTextBytes,
    assistantTextMB: Number((assistantTextBytes / 1048576).toFixed(2)),
    byType: formattedByType,
  };
}

function loadSlimState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) return { version: 3, clean: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.clean && typeof parsed.clean === 'object') {
      return parsed;
    }
  } catch {}
  return { version: 3, clean: {} };
}

function saveSlimState(statePath, state) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, statePath);
}

export function slimSessionsDirectory({
  sessionsDir,
  vaultDir,
  backupDir,
  apply = false,
  minFoldChars = 4096,
  minIdleMs = 0,
  foldReasoning = false,
  minReasoningChars = DEFAULT_MIN_REASONING_FOLD_CHARS,
  reasoningMinIdleMs = DEFAULT_REASONING_MIN_IDLE_MS,
  statePath = null,
  topN = 15,
  nowMs = Date.now(),
}) {
  const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  const state = loadSlimState(statePath);
  const vault = apply ? createAtlasToolVault(vaultDir) : null;
  const results = [];
  const appliedSessions = [];

  let totalOriginalBytes = 0;
  let totalSavedBytes = 0;
  let totalFrames = 0;
  let totalEligibleFrames = 0;
  let totalEligibleToolResults = 0;
  let totalEligibleToolCalls = 0;
  let totalEligibleReasoning = 0;
  let totalFoldedFrames = 0;
  let totalFoldedToolFrames = 0;
  let totalFoldedReasoningFrames = 0;
  let sessionsWithSavings = 0;
  let skippedCleanCache = 0;
  let skippedHot = 0;
  let skippedConcurrent = 0;

  try {
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const framesPath = path.join(sessionsDir, ent.name, 'frames.jsonl');
      const st = snapshotStat(framesPath);
      if (!st) continue;

      const cached = state.clean[ent.name];
      const baseMatch =
        Boolean(statePath && cached) &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size &&
        cached.minFoldChars === minFoldChars;

      let cacheHit = false;
      if (baseMatch) {
        if (!foldReasoning) {
          cacheHit = true;
        } else if (cached.foldReasoning === true && cached.minReasoningChars === minReasoningChars) {
          if (cached.reasoningCovered === true) {
            cacheHit = true;
          } else if (cached.reasoningAgeMode === 'last_frame_ts') {
            const refTs = Number.isFinite(cached.lastFrameTsMs) ? Math.min(cached.lastFrameTsMs, st.mtimeMs) : st.mtimeMs;
            const readyNow = (minIdleMs <= 0 || (nowMs - st.mtimeMs) >= minIdleMs) &&
              (reasoningMinIdleMs <= 0 || (nowMs - refTs) >= reasoningMinIdleMs);
            if (!readyNow) cacheHit = true;
          }
          // If cached.reasoningCovered === false without last_frame_ts (v2 legacy entry), re-evaluate once!
        }
      }

      if (cacheHit) {
        skippedCleanCache += 1;
        totalOriginalBytes += st.size;
        continue;
      }

      const r = slimSessionFramesFile({
        sessionId: ent.name,
        framesPath,
        vaultDir,
        backupDir,
        vault,
        apply,
        minFoldChars,
        minIdleMs,
        foldReasoning,
        minReasoningChars,
        reasoningMinIdleMs,
        nowMs,
      });

      if (r.mode === 'skipped_hot') {
        skippedHot += 1;
        totalOriginalBytes += r.originalBytes;
        continue;
      }
      if (r.mode === 'skipped_concurrent_write') {
        skippedConcurrent += 1;
        totalOriginalBytes += r.originalBytes;
        continue;
      }

      const saved = apply ? (r.savedBytes ?? 0) : (r.estimatedSavedBytes ?? 0);
      totalOriginalBytes += r.originalBytes;
      totalSavedBytes += saved;
      totalFrames += r.totalFrames;
      totalEligibleFrames += r.eligibleFrames;
      totalEligibleToolResults += r.eligibleToolResults;
      totalEligibleToolCalls += r.eligibleToolCalls;
      totalEligibleReasoning += r.eligibleReasoning || 0;
      totalFoldedFrames += r.foldedFrames;
      totalFoldedToolFrames += r.foldedToolFrames || 0;
      totalFoldedReasoningFrames += r.foldedReasoningFrames || 0;
      if (saved > 0) sessionsWithSavings += 1;
      if (r.mode === 'applied') {
        appliedSessions.push({
          sessionId: ent.name,
          framesPath,
          receiptPath: r.receiptPath,
          foldedFrames: r.foldedFrames,
          foldedToolFrames: r.foldedToolFrames || 0,
          foldedReasoningFrames: r.foldedReasoningFrames || 0,
          savedBytes: r.savedBytes,
        });
      }

      if (apply && statePath && (r.mode === 'apply_noop' || r.mode === 'applied') && r.afterStat) {
        state.clean[ent.name] = {
          mtimeMs: r.afterStat.mtimeMs,
          size: r.afterStat.size,
          minFoldChars,
          foldReasoning: Boolean(foldReasoning),
          minReasoningChars: foldReasoning ? minReasoningChars : null,
          reasoningCovered: Boolean(r.reasoningCovered),
          reasoningAgeMode: 'last_frame_ts',
          lastFrameTsMs: Number.isFinite(r.lastFrameTsMs) ? r.lastFrameTsMs : null,
          checkedAt: new Date(nowMs).toISOString(),
        };
      }
      results.push({ ...r, saved });
    }

    if (apply && statePath) {
      state.version = 3;
      state.updatedAt = new Date(nowMs).toISOString();
      saveSlimState(statePath, state);
    }
  } finally {
    if (vault) vault.close();
  }

  results.sort((a, b) => b.saved - a.saved);
  const pct = totalOriginalBytes > 0 ? ((totalSavedBytes / totalOriginalBytes) * 100) : 0;

  return {
    ok: true,
    mode: apply ? 'apply' : 'dry_run',
    sessionsDir: path.resolve(sessionsDir),
    scannedSessions: results.length,
    skippedCleanCache,
    skippedHot,
    skippedConcurrent,
    sessionsWithSavings,
    appliedSessions,
    totalFrames,
    totalEligibleFrames,
    totalEligibleToolResults,
    totalEligibleToolCalls,
    totalEligibleReasoning,
    totalFoldedFrames,
    totalFoldedToolFrames,
    totalFoldedReasoningFrames,
    totalOriginalBytes,
    totalSavedBytes,
    reductionPct: Number(pct.toFixed(2)),
    topSessions: results.slice(0, topN).map((r) => ({
      sessionId: r.sessionId,
      originalMB: Number((r.originalBytes / 1048576).toFixed(2)),
      savedMB: Number((r.saved / 1048576).toFixed(2)),
      reductionPct: r.originalBytes > 0 ? Number(((r.saved / r.originalBytes) * 100).toFixed(1)) : 0,
      eligibleFrames: r.eligibleFrames,
      toolResults: r.eligibleToolResults,
      toolCalls: r.eligibleToolCalls,
      reasoning: r.eligibleReasoning || 0,
    })),
  };
}

function parseCliArgs(argv) {
  const opts = {
    sessionsDir: '/path/to/argent-instance/argent-host/data/sessions',
    vaultDir: '/path/to/argent-instance/argent-data/atlas-tool-vault',
    backupDir: '/path/to/argent-instance/argent-data/atlas-tool-vault/backups',
    statePath: null,
    minFoldChars: 4096,
    minIdleMs: 0,
    foldReasoning: false,
    minReasoningChars: DEFAULT_MIN_REASONING_FOLD_CHARS,
    reasoningMinIdleMs: DEFAULT_REASONING_MIN_IDLE_MS,
    topN: 15,
    apply: false,
    rollback: null,
    hydrate: null,
    census: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--fold-reasoning') opts.foldReasoning = true;
    else if (a === '--sessions-dir' && argv[i + 1]) opts.sessionsDir = argv[++i];
    else if (a === '--vault-dir' && argv[i + 1]) opts.vaultDir = argv[++i];
    else if (a === '--backup-dir' && argv[i + 1]) opts.backupDir = argv[++i];
    else if (a === '--state-path' && argv[i + 1]) opts.statePath = argv[++i];
    else if (a === '--min-chars' && argv[i + 1]) opts.minFoldChars = Number(argv[++i]) || 4096;
    else if (a === '--min-idle-min' && argv[i + 1]) opts.minIdleMs = (Number(argv[++i]) || 0) * 60_000;
    else if (a === '--min-reasoning-chars' && argv[i + 1]) opts.minReasoningChars = Number(argv[++i]) || DEFAULT_MIN_REASONING_FOLD_CHARS;
    else if (a === '--reasoning-idle-hours' && argv[i + 1]) opts.reasoningMinIdleMs = (Number(argv[++i]) || 0) * 3600_000;
    else if (a === '--top' && argv[i + 1]) opts.topN = Number(argv[++i]) || 15;
    else if (a === '--rollback' && argv[i + 1]) opts.rollback = argv[++i];
    else if (a === '--hydrate' && argv[i + 1]) opts.hydrate = argv[++i];
    else if (a === '--census') opts.census = true;
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.rollback) {
    console.log(JSON.stringify(rollbackSessionFrames(opts.rollback), null, 2));
  } else if (opts.hydrate) {
    const res = hydrateSessionFrames({ framesPath: opts.hydrate, vaultDir: opts.vaultDir, verifySha: true, includeFrames: false });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (opts.census) {
    console.log(JSON.stringify(analyzeSessionsStorage(opts.sessionsDir), null, 2));
  } else {
    const t0 = Date.now();
    const summary = slimSessionsDirectory(opts);
    const elapsedMs = Date.now() - t0;
    const origMB = (summary.totalOriginalBytes / 1048576).toFixed(2);
    const savedMB = (summary.totalSavedBytes / 1048576).toFixed(2);
    const afterMB = ((summary.totalOriginalBytes - summary.totalSavedBytes) / 1048576).toFixed(2);
    console.log(`=== SILVERLINE × ATLAS Session Slim (${summary.mode}, reasoning=${opts.foldReasoning}) ===`);
    console.log(`sessionsDir   : ${summary.sessionsDir}`);
    console.log(`scanned       : ${summary.scannedSessions} sessions (cached=${summary.skippedCleanCache}, hot=${summary.skippedHot}, race=${summary.skippedConcurrent}, foldable=${summary.sessionsWithSavings}), elapsed=${elapsedMs}ms`);
    console.log(`frames        : total=${summary.totalFrames}, eligible=${summary.totalEligibleFrames} (tool_result=${summary.totalEligibleToolResults}, tool_call=${summary.totalEligibleToolCalls}, reasoning=${summary.totalEligibleReasoning})`);
    console.log(`size          : ${origMB} MB -> ${afterMB} MB (save ${savedMB} MB, -${summary.reductionPct}%)`);
    console.log(`top ${summary.topSessions.length} sessions by savings:`);
    for (const s of summary.topSessions) {
      console.log(`  - ${s.sessionId}: ${s.originalMB} MB -> save ${s.savedMB} MB (-${s.reductionPct}%) | eligible=${s.eligibleFrames} (res=${s.toolResults}, call=${s.toolCalls}, rsn=${s.reasoning})`);
    }
  }
}
