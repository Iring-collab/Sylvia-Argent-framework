/**
 * handoff-core.mjs — 纯业务层（无 HTTP 依赖），供独立站 /ui/handoff 与 argent-host /api/argent/relay/handoff 共用。
 *
 * 核心不变量：
 *   1. 目录级排他锁（.handoff.lock，wx 原子抢占 + 15s 陈旧锁自清）保护「查-改-移-记日志」临界区；
 *   2. 原子写 + POSIX renameSync 移动，杜绝双份文件或并发重复通知；
 *   3. 默认通知收件人改为 argent-host（不再写死已冻结的 dsh）；
 *      - approve / reject → handling:'model' + execution_scope:'headless'（唤醒 argent-host 处理并结算 handled）
 *      - ack / defer → handling:'none' + execution_scope:'none'（静默归档结单，不耗模型）
 *   4. sendNote 严格校验 2xx + 返回消息 id，绝不把 403/500 假报成 notified: true；
 *   5. 统计非 .json 遗留文件（legacyCount），避免旧 .md 文件在面板里隐形。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_ROOT = process.env.ARGENT_ROOT ?? process.cwd();

export const NEED_LABEL = Object.freeze({
  judge: '等你判断',
  action: '等你授权',
  notify: '知会',
});

export const DECISION_LABEL = Object.freeze({
  approve: '同意执行',
  reject: '否决',
  defer: '先放着',
  ack: '知道了',
});

export const PRINCIPAL_LABEL = Object.freeze({
  operator: '你',
  codex: 'Codex',
  dsh: 'Host',
  'argent-host': 'argent-host',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  'gpt-work': 'GPT Work',
  'github-bridge': 'GPT 端',
});

const EPHEMERAL_KEYS = ['state', 'file', '_route'];
const RESTORE_CLEAR_KEYS = [
  'decision',
  'decision_note',
  'decided_at',
  'decided_by',
  'done_at',
  'done_by',
  'notify_status',
  'notify_error',
  'notify_msg_id',
  'notify_target',
];

const _dbCache = new Map();

function getRelayDb(relayDbPath) {
  const dbPath = relayDbPath || path.join(DEFAULT_ROOT, 'argent-data/relay/relay.db');
  if (_dbCache.has(dbPath)) return _dbCache.get(dbPath);
  try {
    if (!fs.existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    _dbCache.set(dbPath, db);
    return db;
  } catch {
    return null;
  }
}

export function resolveHandoffTarget() {
  const envTarget = String(process.env.HANDOFF_NOTIFY_RECIPIENT || '').trim();
  return envTarget || 'argent-host';
}

export function resolveHandoffDirs(baseDir) {
  const base = baseDir || path.join(DEFAULT_ROOT, 'argent-data/handoff');
  return {
    base,
    pending: path.join(base, 'pending'),
    taken: path.join(base, 'taken'),
    done: path.join(base, 'done'),
    log: path.join(base, 'handoff.log'),
    lock: path.join(base, '.handoff.lock'),
  };
}

function routeOf(rec, relayDbPath) {
  const msgId = String((rec && (rec.msg ?? rec.source_msg_id)) || '').trim();
  if (!msgId) return null;
  const db = getRelayDb(relayDbPath);
  if (!db) return null;
  try {
    const m = db.prepare('select source_principal, kind from message where id = ?').get(msgId);
    if (!m) return null;
    const to = db
      .prepare('select recipient from delivery where message_id = ?')
      .all(msgId)
      .map((r) => PRINCIPAL_LABEL[r.recipient] ?? r.recipient);
    return {
      from: PRINCIPAL_LABEL[m.source_principal] ?? m.source_principal,
      to: to.length ? to.join('、') : null,
      kind: m.kind,
      msg: msgId.slice(0, 8),
    };
  } catch {
    return null;
  }
}

function readDir(dirs, state, relayDbPath, { includeRoute = true } = {}) {
  const dir = dirs[state];
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => !f.startsWith('.'));
  } catch {
    return { rows: [], corruptCount: 0, legacyFiles: [] };
  }
  const names = [];
  const legacyFiles = [];
  for (const f of entries) {
    if (f.endsWith('.json')) {
      names.push(f);
    } else {
      try {
        if (fs.statSync(path.join(dir, f)).isFile()) legacyFiles.push(f);
      } catch { /* ignore */ }
    }
  }
  const rows = [];
  let corruptCount = 0;
  for (const n of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      const route = includeRoute ? routeOf(record, relayDbPath) : null;
      rows.push({ ...record, _route: route, state, file: n });
    } catch (e) {
      corruptCount += 1;
      try {
        console.warn('[handoff] bad json skipped:', path.join(dir, n), (e && e.message) || e);
      } catch { /* ignore */ }
    }
  }
  rows.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  return { rows, corruptCount, legacyFiles };
}

function findIn(dirs, state, id, relayDbPath) {
  const { rows } = readDir(dirs, state, relayDbPath, { includeRoute: false });
  return rows.find((r) => r.id === id || r.file === `${id}.json`) || null;
}

function stripEphemeral(rec) {
  const out = { ...rec };
  for (const k of EPHEMERAL_KEYS) delete out[k];
  return out;
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function moveRecordAtomic(dirs, rec, toState, mut, logAction, logActor) {
  const src = path.join(dirs[rec.state], rec.file);
  const dst = path.join(dirs[toState], rec.file);
  const out = stripEphemeral({ ...rec, ...mut });
  writeJsonAtomic(dst, out);
  if (src !== dst) {
    try { fs.unlinkSync(src); } catch (e) {
      if (e && e.code !== 'ENOENT') throw e;
    }
  }
  try {
    fs.appendFileSync(dirs.log, `${new Date().toISOString()} ${logAction} ${rec.id} by ${logActor}\n`, 'utf8');
  } catch { /* 台账不挡主动作 */ }
  return out;
}

async function withHandoffLock(dirs, fn, { timeoutMs = 1500, staleMs = 15000 } = {}) {
  fs.mkdirSync(dirs.base, { recursive: true });
  const lockPath = dirs.lock;
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  let delay = 25;

  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n', 'utf8');
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock disappeared */ }
      if (Date.now() >= deadline) {
        const err = new Error('handoff_lock_busy');
        err.code = 'LOCK_BUSY';
        throw err;
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(120, delay * 2);
    }
  }

  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

export function handoffCounts(opts = {}) {
  const dirs = resolveHandoffDirs(opts.baseDir);
  const p = readDir(dirs, 'pending', opts.relayDbPath, { includeRoute: false });
  const t = readDir(dirs, 'taken', opts.relayDbPath, { includeRoute: false });
  const d = readDir(dirs, 'done', opts.relayDbPath, { includeRoute: false });
  return {
    pending: p.rows.length,
    taken: t.rows.length,
    done: d.rows.length,
    legacyPending: p.legacyFiles.length,
  };
}

export function pendingCount(opts = {}) {
  return handoffCounts(opts).pending;
}

export function listHandoffs(opts = {}) {
  const normalized = typeof opts === 'number' ? { pendingLimit: opts } : (opts || {});
  const dirs = resolveHandoffDirs(normalized.baseDir);
  const pendingLimit = Math.min(500, Math.max(1, Number(normalized.pendingLimit) || 200));
  const takenLimit = Math.min(200, Math.max(1, Number(normalized.takenLimit) || 50));
  const doneLimit = Math.min(100, Math.max(1, Number(normalized.doneLimit) || 20));
  const doneOffset = Math.max(0, Math.floor(Number(normalized.doneOffset) || 0));

  const p = readDir(dirs, 'pending', normalized.relayDbPath);
  const t = readDir(dirs, 'taken', normalized.relayDbPath);
  const d = readDir(dirs, 'done', normalized.relayDbPath);

  const doneSlice = d.rows.slice(doneOffset, doneOffset + doneLimit);
  return {
    pending: p.rows.slice(0, pendingLimit),
    taken: t.rows.slice(0, takenLimit),
    done: doneSlice,
    doneTotal: d.rows.length,
    doneOffset,
    doneLimit,
    doneHasMore: doneOffset + doneSlice.length < d.rows.length,
    counts: {
      pending: p.rows.length,
      taken: t.rows.length,
      done: d.rows.length,
      legacyPending: p.legacyFiles.length,
    },
    legacyCount: p.legacyFiles.length,
    legacyFiles: p.legacyFiles,
    corruptCount: p.corruptCount + t.corruptCount + d.corruptCount,
  };
}

export function buildHandoffNotePayload(rec, decision, note, target) {
  const recipient = String(target || resolveHandoffTarget()).trim() || 'argent-host';
  const body = [
    `[handoff ${decision}] ${rec.id}`,
    rec.brief ? `摘要：${rec.brief}` : '',
    note ? `Owner 的话：${note}` : '',
    `决定：${DECISION_LABEL[decision] ?? decision}`,
  ].filter(Boolean).join('\n');

  const isSilent = decision === 'ack' || decision === 'defer';
  return {
    source_msg_id: `handoff-${rec.id}-${decision}-${Date.now()}`,
    kind: 'note',
    body,
    to: [recipient],
    // 显式成对传递 handling + execution_scope，完全符合 relay-routing-core 协议 v1：
    //   approve / reject → model + headless（唤醒 argent-host 执行并回信 operator，投递结算 handled）
    //   ack / defer      → none + none（消费器归档后静默结单，不白烧模型 token）
    handling: isSilent ? 'none' : 'model',
    execution_scope: isSilent ? 'none' : 'headless',
  };
}

function normalizeNotifyResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 0, error: 'notify_empty_response', detail: '' };
  }
  const code = Number(raw.code ?? raw.status ?? 0);
  const out = raw.out || raw.json || raw;
  const deliveryId = String(out?.id || raw.deliveryId || '').trim();
  const is2xx = code >= 200 && code < 300;
  if (is2xx && deliveryId) {
    return {
      ok: true,
      code,
      deliveryId,
      deduped: Boolean(out?.deduped),
    };
  }
  const err = String(out?.error || raw.error || (code ? `HTTP_${code}` : 'notify_failed'));
  const detail = String(out?.detail || raw.detail || '');
  return {
    ok: false,
    code,
    error: detail ? `${err}: ${detail}` : err,
    detail,
  };
}

export async function takeHandoff({ baseDir, relayDbPath, id, actor = 'ui:operator' } = {}) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return { ok: false, status: 400, error: 'id_required' };
  const dirs = resolveHandoffDirs(baseDir);

  try {
    return await withHandoffLock(dirs, () => {
      const rec = findIn(dirs, 'pending', cleanId, relayDbPath);
      if (!rec) {
        if (findIn(dirs, 'taken', cleanId, relayDbPath) || findIn(dirs, 'done', cleanId, relayDbPath)) {
          return { ok: false, status: 409, error: 'already_claimed_or_done' };
        }
        return { ok: false, status: 404, error: 'not_found' };
      }
      const out = moveRecordAtomic(
        dirs,
        rec,
        'taken',
        { taken_by: actor, taken_at: new Date().toISOString() },
        'ui-taken',
        actor,
      );
      return { ok: true, status: 200, record: out, counts: handoffCounts({ baseDir, relayDbPath }) };
    });
  } catch (e) {
    if (e && e.code === 'LOCK_BUSY') return { ok: false, status: 409, error: 'handoff_lock_busy' };
    return { ok: false, status: 500, error: String((e && e.message) || e) };
  }
}

export async function decideHandoff({
  baseDir,
  relayDbPath,
  id,
  decision,
  note = '',
  actor = 'ui:operator',
  postNote = null,
  target = null,
} = {}) {
  const cleanId = String(id || '').trim();
  const cleanDecision = String(decision || '').trim();
  const cleanNote = String(note ?? '').slice(0, 2000);
  if (!cleanId) return { ok: false, status: 400, error: 'id_required' };
  if (!DECISION_LABEL[cleanDecision]) return { ok: false, status: 400, error: 'bad_decision' };

  const dirs = resolveHandoffDirs(baseDir);
  const resolvedTarget = String(target || resolveHandoffTarget()).trim() || 'argent-host';

  let moved;
  let movedFile;
  try {
    const locked = await withHandoffLock(dirs, () => {
      const rec = findIn(dirs, 'pending', cleanId, relayDbPath) ?? findIn(dirs, 'taken', cleanId, relayDbPath);
      if (!rec) {
        if (findIn(dirs, 'done', cleanId, relayDbPath)) {
          return { ok: false, status: 409, error: 'already_decided' };
        }
        return { ok: false, status: 404, error: 'not_found' };
      }
      const out = moveRecordAtomic(
        dirs,
        rec,
        'done',
        {
          decision: cleanDecision,
          decision_note: cleanNote || null,
          decided_at: new Date().toISOString(),
          decided_by: actor,
          notify_target: resolvedTarget,
          notify_status: 'pending',
          notify_error: null,
          notify_msg_id: null,
        },
        'ui-done',
        actor,
      );
      return { ok: true, rec, out, file: rec.file };
    });
    if (!locked.ok) return locked;
    moved = locked.out;
    movedFile = locked.file;
  } catch (e) {
    if (e && e.code === 'LOCK_BUSY') return { ok: false, status: 409, error: 'handoff_lock_busy' };
    return { ok: false, status: 500, error: String((e && e.message) || e) };
  }

  // 在锁外发 Relay 通知，避免网络 I/O 阻塞并发；发完后把真实投递结果回写进 done 记录
  let notifyRes;
  if (typeof postNote !== 'function') {
    notifyRes = { ok: false, code: 0, error: 'post_note_not_configured', detail: '' };
  } else {
    try {
      const notePayload = buildHandoffNotePayload(moved, cleanDecision, cleanNote, resolvedTarget);
      const raw = await postNote(notePayload);
      notifyRes = normalizeNotifyResult(raw);
    } catch (e) {
      notifyRes = { ok: false, code: 0, error: String((e && e.message) || e), detail: '' };
    }
  }

  const finalRecord = {
    ...moved,
    notify_status: notifyRes.ok ? 'sent' : 'failed',
    notify_msg_id: notifyRes.ok ? notifyRes.deliveryId : null,
    notify_error: notifyRes.ok ? null : notifyRes.error,
  };
  try {
    await withHandoffLock(dirs, () => {
      const donePath = path.join(dirs.done, movedFile);
      if (fs.existsSync(donePath)) writeJsonAtomic(donePath, finalRecord);
    });
  } catch { /* 回写通知元数据失败不逆转已落盘决策 */ }

  return {
    ok: true,
    status: 200,
    record: finalRecord,
    notified: notifyRes.ok,
    notifyStatus: notifyRes.ok ? 'sent' : 'failed',
    ...(notifyRes.ok ? { deliveryId: notifyRes.deliveryId } : { notifyError: notifyRes.error }),
    counts: handoffCounts({ baseDir, relayDbPath }),
  };
}

export async function restoreHandoff({ baseDir, relayDbPath, id, actor = 'owner' } = {}) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return { ok: false, status: 400, error: 'id_required' };
  const dirs = resolveHandoffDirs(baseDir);

  try {
    return await withHandoffLock(dirs, () => {
      const rec = findIn(dirs, 'done', cleanId, relayDbPath);
      if (!rec) {
        if (findIn(dirs, 'pending', cleanId, relayDbPath)) {
          return { ok: false, status: 409, error: 'already_pending' };
        }
        return { ok: false, status: 404, error: 'not_found' };
      }
      const cleaned = stripEphemeral(rec);
      for (const k of RESTORE_CLEAR_KEYS) delete cleaned[k];
      const src = path.join(dirs.done, rec.file);
      const dst = path.join(dirs.pending, rec.file);
      writeJsonAtomic(dst, cleaned);
      try { fs.unlinkSync(src); } catch (e) {
        if (e && e.code !== 'ENOENT') throw e;
      }
      try {
        fs.appendFileSync(dirs.log, `${new Date().toISOString()} ui-restored ${rec.id} by ${actor}\n`, 'utf8');
      } catch { /* ignore */ }
      return { ok: true, status: 200, record: cleaned, counts: handoffCounts({ baseDir, relayDbPath }) };
    });
  } catch (e) {
    if (e && e.code === 'LOCK_BUSY') return { ok: false, status: 409, error: 'handoff_lock_busy' };
    return { ok: false, status: 500, error: String((e && e.message) || e) };
  }
}
