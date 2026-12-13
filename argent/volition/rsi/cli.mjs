#!/usr/bin/env node
// repo/argent/volition/rsi/cli.mjs
// Standalone CLI entry point for RSI Route A (P1-99).
//
// Commands:
//   --status                      Print read-only RSI queue, rollouts, and meta-learning summary
//   --ingest                      Ingest firing L2 signals / escalations from PULSE latest.json
//   --verify-rollouts             Verify pending T+1h/T+24h L2-Auto rollouts & auto-rollback if worsened
//   --run-once [--dry-run]        Run one semi-auto RSI cycle using configured host model planner
//              [--mode=pr-only]   Force L2-PR only mode for this run
//              [--force]          Bypass quiet-hours/resource gate (still enforces L3 redline & test gates!)
//   --rollback <expId>            Manually roll back an applied L2-Auto experiment by ID

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePrivateLifeChoice } from './model-choice.mjs';
import { openTelemetryStore } from '../../pulse/core/telemetry-store.mjs';
import {
  buildRsiStatusSummary,
  ingestPulseSnapshotToRsiQueue,
} from './queue.mjs';
import {
  runRsiCycle,
  evaluateActiveRollouts,
  rollbackExperiment,
} from './engine.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq > 2) {
        args[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          args[key] = next;
          i += 1;
        } else {
          args[key] = true;
        }
      }
    } else {
      args._.push(tok);
    }
  }
  return args;
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function defaultModelPlanner(root, { prompt }) {
  const choice = resolvePrivateLifeChoice(root);
  const responses = choice.protocol === 'responses';
  const body = responses
    ? { model: choice.model, max_output_tokens: 4096, store: false, instructions: prompt.system, input: prompt.user }
    : {
        model: choice.model,
        max_tokens: 4096,
        ...(choice.provider === 'deepseek-official' ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
      };
  const res = await fetch(choice.endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${choice.key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`rsi-planner-http-${res.status}`);
  const out = await res.json();
  if (!responses) {
    const content = out.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('rsi-planner-empty');
    return content;
  }
  if (out.status !== 'completed' || !Array.isArray(out.output)) throw new Error('rsi-planner-incomplete');
  return out.output
    .filter((item) => item.type === 'message' && item.role === 'assistant')
    .flatMap((item) => item.content)
    .filter((item) => item?.type === 'output_text')
    .map((item) => item.text)
    .join('');
}

function tryOpenPulseStore(root) {
  const dbPath = path.join(root, 'argent-data', 'pulse', 'pulse-telemetry.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  try {
    return openTelemetryStore(dbPath, { readonly: false });
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = String(args.root || process.env.ARGENT_ROOT || process.cwd());

  if (args.status) {
    process.stdout.write(`${JSON.stringify({ ok: true, rsi: buildRsiStatusSummary(root) }, null, 2)}\n`);
    return;
  }

  if (args.ingest) {
    const snap = readJsonSafe(path.join(root, 'argent-data', 'pulse', 'latest.json'));
    const ingested = ingestPulseSnapshotToRsiQueue(root, snap);
    process.stdout.write(`${JSON.stringify({ ok: true, ingestedCount: ingested.length, ingested }, null, 2)}\n`);
    return;
  }

  if (args.rollback) {
    const expId = String(args.rollback).trim();
    const store = tryOpenPulseStore(root);
    try {
      const res = rollbackExperiment(root, expId, { reason: 'cli_manual_rollback', store });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = 1;
    } finally {
      if (store) store.close();
    }
    return;
  }

  if (args['verify-rollouts']) {
    const snap = readJsonSafe(path.join(root, 'argent-data', 'pulse', 'latest.json'));
    const store = tryOpenPulseStore(root);
    try {
      const actions = evaluateActiveRollouts(root, { snapshot: snap, store });
      process.stdout.write(`${JSON.stringify({ ok: true, actions }, null, 2)}\n`);
    } finally {
      if (store) store.close();
    }
    return;
  }

  if (args['run-once']) {
    const store = tryOpenPulseStore(root);
    try {
      const res = await runRsiCycle({
        root,
        mode: args.mode ? String(args.mode) : null,
        dryRun: Boolean(args['dry-run']),
        force: Boolean(args.force),
        planner: args['no-planner'] ? null : (ctx) => defaultModelPlanner(root, ctx),
        store,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = 1;
    } finally {
      if (store) store.close();
    }
    return;
  }

  process.stdout.write(`${JSON.stringify({ ok: true, rsi: buildRsiStatusSummary(root) }, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`[volition-rsi] fatal: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
