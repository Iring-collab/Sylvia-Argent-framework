#!/usr/bin/env node
/**
 * Agent Expression Gate & 「想了想算了」 Draft Box CLI
 *
 * Zero external dependencies, Node 24 ESM.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateExpressionGate } from './gate-core.mjs';
import {
  listDrafts,
  findReawakenCandidates,
  transitionDraft,
  addDraftNote,
  computeCalibrationStats,
} from './draft-box.mjs';
import {
  collectLiveSignals,
  evaluateAndRouteOutreach,
  promoteDraftToCabinet,
  buildSimulationMatrix,
  runDoctor,
} from './adapters.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = process.env.ARGENT_EXPRESSION_GATE_DIR || path.join(__dirname, 'data');

const BOOLEAN_FLAGS = new Set([
  'json',
  'commit',
  'self-restraint',
  'include-aegis',
  'help',
]);

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx > 2) {
        const key = a.slice(2, eqIdx);
        const val = a.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = !['false', '0', 'no'].includes(val.toLowerCase());
        } else {
          flags[key] = val;
        }
        continue;
      }
      const key = a.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = undefined;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function numFlag(flags, key, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (typeof flags[key] !== 'string' || flags[key].trim() === '') return fallback;
  const n = Number(flags[key]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function strFlag(flags, key, fallback = '') {
  return typeof flags[key] === 'string' ? flags[key] : fallback;
}

function csvFlag(flags, key) {
  if (!flags[key] || typeof flags[key] !== 'string') return [];
  return flags[key].split(/[,，]/u).map((s) => s.trim()).filter(Boolean);
}

function parseNowFlag(flags) {
  if (typeof flags.now !== 'string' || !flags.now.trim()) return Date.now();
  const num = Number(flags.now.trim());
  if (Number.isSafeInteger(num) && num > 0) return num;
  const parsed = Date.parse(flags.now.trim());
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function printUsage() {
  console.log(`Agent Expression Gate CLI (P2-27 VOLITION × MORPH)

用法:
  node gate-cli.mjs <command> [options]

子命令:
  evaluate    评估一条主动发言候选（默认 --dry-run，加 --commit 才落盘草稿箱/遥测）
              --channel <tg_private|qq_private|desktop_sidecar|tg_group|qq_group> --target-id <id>
              --text "<正文>" --relevance 0.8 --novelty 0.8 --resonance 0.7 --proximity 0.7
              --visibility <private_owner|agent_internal|shareable> --source-class <class_b_shared|public_topic|none>
              --tags "标签1,标签2" --self-restraint --root <agent_root> --commit --json
  drafts      查看「想了想算了」草稿箱
              --audience <private|public_group> --status <simmering|reawakened|sent|archived|dismissed|promoted_to_cabinet>
              --channel <ch> --tag <tag> --q <关键词> --include-aegis --limit 20 --json
  reawaken    按当前新语境扫描可重新唤醒的静置草稿
              --context "<当前对话语境>" --tags "标签1,标签2" --channel <ch> --target-id <id> --root <agent_root> --limit 5 --json
  transition  推进草稿状态
              --id <draft_id> --status <reawakened|sent|archived|dismissed|promoted_to_cabinet> --reason "<理由>"
  note        给某条未发出的草稿追加复盘批注
              --id <draft_id> --text "<批注内容>" --author <agent|owner>
  promote     将值得沉淀的草稿转入奇思阁 (P2-26)
              --id <draft_id> [--cabinet-dir <path>] --json
  stats       查看克制率、渠道分布与阈值校准建议
              --days 7 --json
  doctor      自检门控不变量、AEGIS 红线、账本零泄漏与现役 argent-data schema
              [--root <agent_root>] --json
  simulate    运行 8 场景内置门控沙盒矩阵（私聊/群聊/深夜/冷却/AEGIS 拦截）
              --json

通用参数:
  --data-dir <path>   指定草稿箱数据目录（默认 ${DEFAULT_DATA_DIR}）
  --json              输出原始 JSON
`);
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  const { flags } = parseFlags(rest);
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : DEFAULT_DATA_DIR;
  const asJson = flags.json === true;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printUsage();
    process.exit(0);
  }

  if (cmd === 'simulate') {
    const matrix = buildSimulationMatrix();
    const results = matrix.map((item) => {
      const ev = evaluateExpressionGate(item.candidate, item.signals, item.options);
      return {
        name: item.name,
        channel: ev.channel,
        audience: ev.audience,
        decision: ev.decision,
        reasonCode: ev.reasonCode,
        urge: ev.effectiveUrge,
        threshold: ev.effectiveThreshold,
        margin: ev.margin,
        humanReason: ev.humanReason,
      };
    });
    if (asJson) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      console.log('=== VOLITION × MORPH 表达欲阈值门控 · 8 场景沙盒矩阵 ===\n');
      for (const r of results) {
        const badge = r.decision === 'send' ? '[SEND]' : r.decision === 'block_aegis' ? '[AEGIS-BLOCK]' : '[STASH]';
        console.log(`${badge} ${r.name}`);
        console.log(`  通道=${r.channel}(${r.audience}) | 表达欲=${r.urge} vs 阈值=${r.threshold} (余量 ${r.margin >= 0 ? '+' : ''}${r.margin})`);
        console.log(`  判定=${r.reasonCode} — ${r.humanReason}\n`);
      }
    }
    return;
  }

  if (cmd === 'evaluate') {
    const candidate = {
      channel: strFlag(flags, 'channel', 'tg_private'),
      ...(typeof flags['target-id'] === 'string' ? { targetId: flags['target-id'] } : {}),
      draftText: strFlag(flags, 'text', ''),
      relevance: numFlag(flags, 'relevance', 0.5, { min: 0, max: 1 }),
      novelty: numFlag(flags, 'novelty', 0.5, { min: 0, max: 1 }),
      resonance: numFlag(flags, 'resonance', 0.5, { min: 0, max: 1 }),
      contextProximity: numFlag(flags, 'proximity', 0.4, { min: 0, max: 1 }),
      urgency: numFlag(flags, 'urgency', 0, { min: 0, max: 1 }),
      visibility: strFlag(flags, 'visibility', 'private_owner'),
      sourceClass: typeof flags['source-class'] === 'string' ? flags['source-class'] : undefined,
      tone: strFlag(flags, 'tone', 'natural'),
      topicTags: csvFlag(flags, 'tags'),
      selfRestraint: flags['self-restraint'] === true,
      origin: 'cli',
    };
    if (!candidate.draftText) {
      console.error('错误：evaluate 需要提供 --text "<正文>"');
      process.exit(2);
    }
    const res = await evaluateAndRouteOutreach({
      candidate,
      root: typeof flags.root === 'string' ? flags.root : null,
      dataDir,
      now: parseNowFlag(flags),
      dryRun: flags.commit !== true,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const ev = res.evaluation;
      console.log(`判定: ${res.action} (allowSend=${ev.allowSend}, dryRun=${res.dryRun})`);
      console.log(`通道: ${ev.channelLabel} (${ev.audience}) | 表达欲 ${ev.effectiveUrge} vs 阈值 ${ev.effectiveThreshold} (余量 ${ev.margin})`);
      console.log(`理由: [${ev.reasonCode}] ${ev.humanReason}`);
      if (res.draft) console.log(`已存入草稿箱: ${res.draft.id}`);
    }
    return;
  }

  if (cmd === 'drafts') {
    const rawAud = strFlag(flags, 'audience', 'private');
    const audience = rawAud === 'private' ? 'private' : 'public_group';
    const items = listDrafts(dataDir, {
      audience,
      status: strFlag(flags, 'status', ''),
      channel: strFlag(flags, 'channel', ''),
      tag: strFlag(flags, 'tag', ''),
      q: strFlag(flags, 'q', ''),
      includeAegisBlocked: flags['include-aegis'] === true,
      limit: Math.trunc(numFlag(flags, 'limit', 20, { min: 1, max: 500 })),
    });
    if (asJson) {
      console.log(JSON.stringify(items, null, 2));
    } else {
      console.log(`=== 「想了想算了」草稿箱（audience=${audience}，共 ${items.length} 条）===\n`);
      for (const d of items) {
        console.log(`- [${d.id}] (${d.status} · ${d.channel} · ${d.restraintReason})`);
        console.log(`  正文: ${d.draftText}`);
        if (d.topicTags?.length) console.log(`  标签: ${d.topicTags.join(', ')}`);
        if (d.restraintNote) console.log(`  克制注记: ${d.restraintNote}`);
        console.log('');
      }
    }
    return;
  }

  if (cmd === 'reawaken') {
    const ch = strFlag(flags, 'channel', 'tg_private');
    const nowMs = parseNowFlag(flags);
    const liveSignals = typeof flags.root === 'string' && flags.root.trim()
      ? collectLiveSignals(flags.root.trim(), {
          channel: ch,
          targetId: strFlag(flags, 'target-id', ''),
          dataDir,
          now: nowMs,
        })
      : { proactiveEnabled: true };
    const hits = findReawakenCandidates(dataDir, {
      contextText: strFlag(flags, 'context', ''),
      contextTags: csvFlag(flags, 'tags'),
      channel: ch,
      audience: typeof flags.audience === 'string' ? flags.audience : undefined,
      targetId: typeof flags['target-id'] === 'string' ? flags['target-id'] : undefined,
      signals: liveSignals,
      now: nowMs,
      limit: Math.trunc(numFlag(flags, 'limit', 5, { min: 1, max: 50 })),
    });
    if (asJson) {
      console.log(JSON.stringify(hits, null, 2));
    } else {
      console.log(`=== 语境唤醒候选（共 ${hits.length} 条）===\n`);
      for (const h of hits) {
        console.log(`- [${h.draft.id}] readyToSend=${h.readyToSend} | cue=${h.cueScore} | age=${h.ageHours}h`);
        console.log(`  正文: ${h.draft.draftText}`);
        console.log(`  复评: [${h.evaluation.reasonCode}] ${h.evaluation.humanReason}\n`);
      }
    }
    return;
  }

  if (cmd === 'transition') {
    const id = strFlag(flags, 'id', '').trim();
    const st = strFlag(flags, 'status', '').trim();
    if (!id || !st) {
      console.error('错误：transition 需要 --id 与 --status');
      process.exit(2);
    }
    const updated = transitionDraft(dataDir, id, st, {
      reason: strFlag(flags, 'reason', ''),
      actor: strFlag(flags, 'actor', 'agent'),
    });
    console.log(asJson ? JSON.stringify(updated, null, 2) : `已更新 ${updated.id} -> ${updated.status}`);
    return;
  }

  if (cmd === 'note') {
    const id = strFlag(flags, 'id', '').trim();
    const text = strFlag(flags, 'text', '').trim();
    if (!id || !text) {
      console.error('错误：note 需要 --id 与 --text');
      process.exit(2);
    }
    const updated = addDraftNote(dataDir, id, {
      text,
      author: strFlag(flags, 'author', 'agent'),
    });
    console.log(asJson ? JSON.stringify(updated, null, 2) : `已追加批注到 ${updated.id}（共 ${updated.notes.length} 条）`);
    return;
  }

  if (cmd === 'promote') {
    const id = strFlag(flags, 'id', '').trim();
    if (!id) {
      console.error('错误：promote 需要 --id');
      process.exit(2);
    }
    const res = await promoteDraftToCabinet({
      dataDir,
      cabinetDir: strFlag(flags, 'cabinet-dir', ''),
      draftId: id,
    });
    console.log(asJson ? JSON.stringify(res, null, 2) : res.promoted
      ? `已转入奇思阁: ${res.cabinetItem.id}（草稿 ${res.draft.id} -> promoted_to_cabinet）`
      : `已生成奇思阁转入载荷（dryPayload），传入 --cabinet-dir 可直接落柜。`);
    return;
  }

  if (cmd === 'doctor') {
    const report = runDoctor({
      dataDir,
      root: strFlag(flags, 'root', ''),
      now: parseNowFlag(flags),
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`=== Expression Gate 自检报告 (${report.ok ? 'HEALTHY' : 'DEGRADED'}) ===`);
      for (const c of report.checks) {
        console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id}: ${c.detail}`);
      }
      if (report.stats) {
        console.log(`  健康级别: ${report.stats.health} | 异常标记: ${report.stats.anomalies.join(', ') || '无'}`);
      }
    }
    process.exit(report.ok ? 0 : 1);
  }

  if (cmd === 'stats') {
    const stats = computeCalibrationStats(dataDir, {
      windowDays: Math.trunc(numFlag(flags, 'days', 7, { min: 1, max: 365 })),
    });
    if (asJson) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(`=== 表达欲门控与克制率统计（近 ${stats.windowDays} 天 · 状态=${stats.health}）===`);
      console.log(`总评估: ${stats.evaluatedCount} | 开口: ${stats.sentCount} (${(stats.sendRate * 100).toFixed(1)}%) | 静默入箱: ${stats.stashedCount} | AEGIS 拦截: ${stats.aegisBlockedCount} | 总克制率: ${(stats.restraintRate * 100).toFixed(1)}%`);
      console.log(`草稿箱: 总计 ${stats.totalDrafts} | 静置中 ${stats.simmeringCount} | 已唤醒 ${stats.reawakenedCount} | 已转奇思阁 ${stats.promotedCount} | 已归档 ${stats.archivedCount}`);
      if (stats.anomalies?.length) console.log(`异常告警: ${stats.anomalies.join(', ')}`);
      console.log('校准建议:');
      for (const h of stats.calibrationHints) console.log(`  - ${h}`);
    }
    return;
  }

  console.error(`未知子命令: ${cmd}`);
  printUsage();
  process.exit(2);
}

main().catch((err) => {
  console.error(`执行失败: ${err?.message || err}`);
  process.exit(1);
});
