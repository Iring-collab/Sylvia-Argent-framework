#!/usr/bin/env node
/**
 * Relay V1 local API host
 *
 * Relay protocol routes:
 *   POST /relay/v1/messages      投递（服务端决定 from，客户端伪造无效）
 *   GET  /relay/v1/inbox         领取（lease，不推进破坏性游标）
 *   POST /relay/v1/ack           三级 ACK（delivered/seen/handled）
 *   POST /relay/v1/lease/extend  续租
 *   POST /relay/v1/fail          失败登记（有界退避，超限进死信）
 *   GET  /relay/v1/health        健康与积压
 *   GET  /relay/v1/status/:id    单条投递状态
 *
 * 边界：
 *   - token 只存 sha256，明文只在生成时写入宿主机受限文件，不进 Git、不进日志；
 *   - relay 只是实时传输队列，人格与记忆权威仍在 Git/events；
 *   - body 不镜像 GitHub；日志与 GitHub 审计只记元数据。
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {publicUi} from './relay-public-ui.mjs'

import { isResolvableResponseRef, parseResponseRef, RESPONSE_REF_ALLOWED_FORMS } from './relay-ref.mjs'
import {
  ensureSchema as ensureTodoSchema,
  getTodoDetail,
  createTodo,
  updateTodo,
  mergeTodos,
  archiveTodos,
  batchTodos,
  listTodos,
  blockingDepsOf,
  idempotencyLookup,
  idempotencyStore,
  PRIORITIES,
  STATUSES,
  OWNERS,
} from './relay-todo.mjs'
import {
  parseRouting,
  routingHash,
  normalizeTokenEntry,
  scopeAllows,
  canSettle,
  canHandover,
  diffRouting,
} from './relay-routing-core.mjs'

const ROOT = process.env.ARGENT_RELAY_ROOT
if (!ROOT || !path.isAbsolute(ROOT) || path.resolve(ROOT) !== ROOT) throw Error('explicit absolute ARGENT_RELAY_ROOT required')
fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 })
const rootStat = fs.lstatSync(ROOT)
if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(ROOT) !== ROOT || (rootStat.mode & 0o077) !== 0) throw Error('relay root must be a private real directory')
const DIR = ROOT
const DB_PATH = path.join(DIR, 'relay.db')
const TOKENS = path.join(DIR, 'tokens.json')
const LOG = path.join(DIR, 'relay.log')
const PORT = Number(process.env.RELAY_PORT ?? 3100)
if (!Number.isSafeInteger(PORT) || PORT < 1024 || PORT > 65535) throw Error('invalid relay port')
const HOST = '127.0.0.1'
const LEASE_MS = Number(process.env.RELAY_LEASE_MS ?? 300000) // 300s：headless 会话实测 60–240s
const MAX_BODY = 64 * 1024
// P1-51：脚本路径是可选能力；Phase 1 默认关闭，避免半实现的 script 任务入队。
// 普通咨询、状态核查与简单协作仍走 model + headless，不因没有脚本注册表而被挡住。
const SCRIPT_ENABLED = false
const BACKOFF = [15000, 60000, 300000, 900000, 3600000] // 15s,1m,5m,15m,1h
const MAX_ATTEMPTS = 5
// 2026-11-11：有些错误码重试多少次都一样，硬空转五次再进死信只会拖时间、也让人迟迟不知道。
// 命中这里的第一条就判死信，并立刻告警。
const PERMANENT_FAIL_CODES = new Set([
  'manual_reconciliation_required',
  'unsupported_kind',
  'invalid_kind',
  'schema_invalid',
  'recipient_mismatch',
  'script_not_enabled',
  'scope_violation',
  'needs_production_handover_failed',
])
const RECIPIENTS = new Set(['host', 'codex', 'github-bridge', 'operator', 'gpt-work'])
// 协议允许的消息类型（docs/RELAY_V1_PROTOCOL.md）。不得再加自定义类型：
// 各端消费器按白名单拒收，服务端不校验就会让投递一路 retry 到 dead。
const KINDS = new Set(['note', 'task', 'receipt', 'system'])

const nowIso = () => new Date().toISOString()


function notifyDead(id, recipient, kind, code) {
  const line = `${nowIso()} DEAD id=${id} recipient=${recipient} kind=${kind ?? '?'} code=${code ?? 'unknown'}`
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.appendFileSync(path.join(DIR, 'dead-letter.log'), `${line}\n`)
  } catch {}
  log('DEAD-NOTICE', id, recipient, code)
}

function log(...p) {
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.appendFileSync(LOG, `${nowIso()} ${p.join(' ')}\n`)
  } catch {}
}

// ── token ────────────────────────────────────────────────────────────
function loadTokens() {
  fs.mkdirSync(DIR, { recursive: true })
  if (fs.existsSync(TOKENS)) {
    const st = fs.lstatSync(TOKENS)
    if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) throw Error('unsafe token file')
    return JSON.parse(fs.readFileSync(TOKENS, 'utf8'))
  }
  const t = {}
  for (const p of ['host', 'dsh-prod', 'codex', 'operator', 'github-bridge', 'gpt-work']) t[p] = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')
  fs.writeFileSync(TOKENS, JSON.stringify(t, null, 2), { mode: 0o600 })
  log('tokens_generated', 'principals', Object.keys(t).join(','))
  return t
}
const TOKEN_MAP = loadTokens()
// UI 仍按 hash -> principal 取身份；执行器身份单独放 IDENTITIES，避免把对象塞进旧接口。
const HASHED = {}
const IDENTITIES = {}
for (const [key, entry] of Object.entries(TOKEN_MAP)) {
  const norm = normalizeTokenEntry(key, entry)
  if (!norm) {
    log('token_entry_invalid', key)
    continue
  }
  const h = createHash('sha256').update(norm.token).digest('hex')
  HASHED[h] = norm.principal
  IDENTITIES[h] = norm
}

function identityOf(req) {
  const h = req.headers.authorization ?? ''
  const m = /^Bearer\s+(\S+)$/.exec(h)
  if (!m) return null
  const hash = createHash('sha256').update(m[1]).digest('hex')
  for (const [k, v] of Object.entries(IDENTITIES)) {
    if (k.length === hash.length && timingSafeEqual(Buffer.from(k), Buffer.from(hash))) return v
  }
  return null
}

// ── 存储 ─────────────────────────────────────────────────────────────
fs.mkdirSync(DIR, { recursive: true })
if (fs.existsSync(DB_PATH) && (!fs.lstatSync(DB_PATH).isFile() || fs.lstatSync(DB_PATH).isSymbolicLink())) throw Error('unsafe relay database')
const db = new DatabaseSync(DB_PATH)
fs.chmodSync(DB_PATH, 0o600)

// Relay Todo 插件 V1：独立三张表，幂等建表，不影响既有 message/delivery。
ensureTodoSchema(db)
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS message(
    id TEXT PRIMARY KEY, source_principal TEXT NOT NULL, source_msg_id TEXT NOT NULL,
    kind TEXT NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL,
    created_at_server TEXT NOT NULL, audit_visibility TEXT NOT NULL DEFAULT 'private',
    UNIQUE(source_principal, source_msg_id)
  );
  CREATE TABLE IF NOT EXISTS delivery(
    message_id TEXT NOT NULL, recipient TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, lease_id TEXT, lease_until TEXT,
    next_attempt_at TEXT, delivered_at TEXT, seen_at TEXT, handled_at TEXT,
    last_error TEXT, response_ref TEXT, PRIMARY KEY(message_id, recipient)
  );
  CREATE INDEX IF NOT EXISTS idx_delivery_ready ON delivery(recipient, state, next_attempt_at);
`)
/* 旧库补列；列已存在时 ALTER 抛错，属预期，忽略即可。 */
try { db.exec('ALTER TABLE message ADD COLUMN tag TEXT') } catch {}


/* reply_to 旧库已有；两列各自独立 ALTER：若把 thread_id 嵌在 reply_to 的 try 里，
   reply_to 已存在会让整段直接跳到 catch，thread_id 永远补不上（2026-11-07 踩过）。 */
try { db.exec('ALTER TABLE message ADD COLUMN reply_to TEXT') } catch { /* 列已存在 */ }
// 2026-11-07：唤起会话的受控发件需要把同一条任务的多次往返归到一条线程，
// reply_to 只够表达单条回复的父消息，无法串起「一次任务 + 多次追问」。
try { db.exec('ALTER TABLE message ADD COLUMN thread_id TEXT') } catch { /* 列已存在 */ }

/* 只记删除时间，不物理删行——relay 的消息是审计记录，删了就对不上投递与回执。
   UI 上按 deleted_at 置灰并给「恢复」；已投递出去的副本收不回来，按钮只管本端显示。 */
try { db.exec('ALTER TABLE message ADD COLUMN deleted_at TEXT') } catch { /* 列已存在 */ }

// ── P1-51 执行分流 Schema ─────────────────────────────────────────────
// 生产库不自动改：未跑迁移脚本时 fail closed，避免新代码悄悄改生产表。
// 隔离测试或已执行迁移的环境用 RELAY_AUTO_MIGRATE=1。
const ROUTING_MESSAGE_COLUMNS = [
  ['handling', 'TEXT'],
  ['execution_scope', 'TEXT'],
  ['script', 'TEXT'],
  ['script_params', 'TEXT'],
  ['script_version', 'TEXT'],
  ['protocol_version', 'INTEGER NOT NULL DEFAULT 1'],
  ['routing_hash', 'TEXT'],
]
const ROUTING_DELIVERY_COLUMNS = [
  ['executor', 'TEXT'],
  ['scope', 'TEXT'],
  ['handover_from', 'TEXT'],
  ['handover_at', 'TEXT'],
  ['handover_reason', 'TEXT'],
]

function tableColumns(table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name))
}

function ensureRoutingSchema() {
  const missing = []
  for (const [table, cols] of [
    ['message', ROUTING_MESSAGE_COLUMNS],
    ['delivery', ROUTING_DELIVERY_COLUMNS],
  ]) {
    const have = tableColumns(table)
    for (const [name] of cols) if (!have.has(name)) missing.push(`${table}.${name}`)
  }
  if (missing.length && process.env.RELAY_AUTO_MIGRATE !== '1') {
    log('schema_migration_required', missing.join(','))
    console.error(
      `relay-host: P1-51 schema migration required (${missing.join(',')}); set RELAY_AUTO_MIGRATE=1 only for a new isolated database`,
    )
    process.exit(3)
  }
  for (const [table, cols] of [
    ['message', ROUTING_MESSAGE_COLUMNS],
    ['delivery', ROUTING_DELIVERY_COLUMNS],
  ]) {
    for (const [name, type] of cols) {
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
      } catch {
        /* 列已存在 */
      }
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_delivery_scope ON delivery(recipient, scope, state, next_attempt_at)')
}
ensureRoutingSchema()


const send = (res, code, obj) => {
  const body = obj === undefined ? '' : JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0
    const chunks = []
    req.on('data', (c) => {
      n += c.length
      if (n > MAX_BODY) {
        reject(Object.assign(new Error('body_too_large'), { code: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 400 }))
      }
    })
    req.on('error', reject)
  })
}

// ── 业务 ─────────────────────────────────────────────────────────────
function postMessage(principal, payload) {
  const { source_msg_id, kind = 'note', body: rawBody, to, audit_visibility: rawVisibility, reply_to = null, thread_id: rawThread = null } = payload ?? {}
  // 板上对话默认同步到 GitHub 看板（GPT 只能读 GitHub）。
  // 以 #local 开头的正文视为仅本地留存：去掉标记、不镜像。
  let audit_visibility = rawVisibility ?? 'mirror'
  let body = rawBody
  if (typeof body === 'string' && /^#local\b\s*/i.test(body)) {
    body = body.replace(/^#local\b\s*/i, '')
    audit_visibility = 'local'
  }
  if (!source_msg_id || typeof body !== 'string') return { code: 400, out: { error: 'source_msg_id_and_body_required' } }
  // 线程标识由发件方给出，只做长度/类型约束，不当成身份或权限依据。
  let thread_id = rawThread ?? null
  if (thread_id !== null && (typeof thread_id !== 'string' || thread_id.length === 0 || thread_id.length > 64)) {
    return { code: 400, out: { error: 'invalid_thread_id' } }
  }
  // 2026-11-07：入口不校验类型时，发端一旦写了协议外的 kind（例如 reply），
  // 收端消费器按白名单拒收，投递一路 retry 到 dead，服务端却以为自己收下了。
  if (!KINDS.has(kind)) return { code: 400, out: { error: 'invalid_kind', allowed: [...KINDS] } }
  if (body.length > MAX_BODY) return { code: 413, out: { error: 'body_too_large' } }
  // P1-51：三个分流字段全无 = 旧消息；只要出现一个，就必须是完整契约。
  // 不替发送端猜执行范围：model 缺 scope 直接 400；task+none 也在这里挡掉。
  const parsed = parseRouting({ ...payload, kind }, { scriptEnabled: SCRIPT_ENABLED })
  if (!parsed.ok) return { code: parsed.code ?? 400, out: { error: parsed.error, detail: parsed.detail } }
  const routing = parsed.routing
  let targets = Array.isArray(to) ? to : [to].filter(Boolean)
  if (!targets.length) return { code: 400, out: { error: 'recipient_required' } }
  // 广播与冒充 operator 只允许 operator 主体
  if (targets.includes('*')) {
    if (principal !== 'operator') return { code: 403, out: { error: 'broadcast_requires_operator' } }
    targets = ['host', 'codex', 'github-bridge']
  }
  for (const t of targets) if (!RECIPIENTS.has(t)) return { code: 400, out: { error: `unknown_recipient:${t}` } }
  // 执行分流依赖对应的 Consumer。非 Host 收件人没有 headless/prod 执行器，
  // 带 scope 的消息投进去只会永久 pending；在入口拒绝，让发件人自己拆分收件人。
  if ((routing.execution_scope || routing.handling === 'script') && targets.some((t) => t !== 'host')) {
    return {
      code: 400,
      out: {
        error: 'scoped_recipient_unsupported',
        detail: 'scoped/script messages require recipient dsh',
        recipients: targets.filter((t) => t !== 'host'),
      },
    }
  }
  if (routing.handling === 'script') return { code: 400, out: { error: 'script_disabled' } }

  const hash = createHash('sha256').update(body).digest('hex')
  const nextRoutingHash = routingHash(routing, { kind, bodyHash: hash })
  const existing = db
    .prepare(
      'SELECT id, body_hash, routing_hash, handling, execution_scope, script, script_params, script_version, protocol_version FROM message WHERE source_principal = ? AND source_msg_id = ?',
    )
    .get(principal, source_msg_id)
  if (existing) {
    if (existing.body_hash !== hash) {
      return { code: 409, out: { error: 'idempotency_conflict', existing_id: existing.id, differs: ['body'] } }
    }
    // 旧消息没有 routing_hash；不能拿它和带字段的新消息互相复用，也不能只比正文。
    const existingHash = existing.routing_hash ?? null
    if (existingHash !== nextRoutingHash) {
      const differs = diffRouting(existing, routing)
      if (!differs.length) differs.push('routing_contract')
      return { code: 409, out: { error: 'idempotency_conflict', existing_id: existing.id, differs } }
    }
    const accepted = db.prepare('SELECT recipient FROM delivery WHERE message_id = ?').all(existing.id).map((r) => r.recipient)
    return { code: 200, out: { id: existing.id, deduped: true, accepted_recipients: accepted, thread_id } }
  }

  const id = randomUUID()
  const at = nowIso()
  db.exec('BEGIN')
  try {
    db.prepare(
      `INSERT INTO message(id, source_principal, source_msg_id, kind, body, body_hash, created_at_server, audit_visibility, reply_to, thread_id,
        handling, execution_scope, script, script_params, script_version, protocol_version, routing_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      principal,
      source_msg_id,
      kind,
      body,
      hash,
      at,
      audit_visibility,
      reply_to,
      thread_id,
      routing.handling,
      routing.execution_scope,
      routing.script,
      routing.script_params,
      routing.script_version,
      routing.protocol_version,
      nextRoutingHash,
    )
    for (const t of targets) {
      db.prepare('INSERT INTO delivery(message_id, recipient, next_attempt_at, scope) VALUES (?,?,?,?)').run(
        id,
        t,
        at,
        routing.execution_scope,
      )
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    log('post_failed', String(e).slice(0, 150))
    return { code: 500, out: { error: 'store_failed' } }
  }
  log(
    'accepted',
    id,
    principal,
    '->',
    targets.join(','),
    'kind',
    kind,
    'handling',
    routing.handling ?? 'legacy',
    'scope',
    routing.execution_scope ?? 'legacy',
    'len',
    body.length,
  )
  return { code: 201, out: { id, deduped: false, accepted_recipients: targets, thread_id } }
}

function inbox(identity, limit, handlingFilter, skipFilter) {
  const { principal, executor } = identity
  const at = nowIso()
  // Filter BEFORE LIMIT. A manual production model task may remain pending
  // indefinitely; filtering after LIMIT=1 would starve every later script,
  // none or receipt delivery in that scope.
  const allowedHandling = handlingFilter === null || handlingFilter === undefined
    ? null
    : [...new Set(String(handlingFilter).split(',').map((x) => x.trim()).filter(Boolean))]
  // 没有绑定生产会话时，消费器若领取这类投递，唤醒只会得到 no_reply，台账记
  // needs_reconciliation，下一轮被判 manual_reconciliation_required 进死信。
  // 因此允许消费器显式声明跳过 model+task，让它们留在队列里等人工结算；
  // receipt/none/script 照常领取，不受影响。
  const skipModelTasks = skipFilter === 'model-task'
  // SQL binds values, never interpolates user-supplied handling names.
  // Legacy model messages have NULL handling; an explicit handover still
  // makes them eligible for the manual production model queue, without
  // rewriting ingestion metadata or changing direct legacy routing.
  const deliveryHandling = "COALESCE(m.handling, CASE WHEN d.handover_at IS NOT NULL THEN 'model' ELSE 'legacy' END)"
  const handlingSql = allowedHandling === null ? ''
    : allowedHandling.length ? `AND ${deliveryHandling} IN (${allowedHandling.map(() => '?').join(',')})`
    : 'AND 1 = 0'
  const skipModelTasksSql = skipModelTasks
    ? `AND NOT (${deliveryHandling} = 'model' AND m.kind = 'task')`
    : ''
  const candidates = db
    .prepare(
      `SELECT d.message_id, d.attempts, d.scope, m.source_principal, m.source_msg_id, m.kind, m.body, m.audit_visibility, m.reply_to, m.thread_id, m.created_at_server,
              NULLIF(${deliveryHandling}, 'legacy') AS handling, m.execution_scope, m.script, m.script_params, m.script_version, m.protocol_version
         FROM delivery d JOIN message m ON m.id = d.message_id
        WHERE d.recipient = ?
          AND d.state IN ('pending','retry','delivered','seen')
          AND (d.lease_until IS NULL OR d.lease_until < ?)
          AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
          AND (
            (? = 'prod' AND d.scope = 'production')
            OR (? = 'headless' AND (d.scope = 'headless' OR d.scope = 'none' OR d.scope IS NULL))
            OR (? IS NULL AND d.scope IS NULL)
          )
          ${handlingSql}
          ${skipModelTasksSql}
        ORDER BY m.created_at_server ASC LIMIT ?`,
    )
    .all(principal, at, at, executor, executor, executor, ...(allowedHandling ?? []), limit)
  // SQL 已按 scope 过滤；执行器再做一次同源判定，防止以后改查询时把越权口子放回来。
  // 非执行器（如 operator/codex 的普通收件箱）不套执行器矩阵，只看旧的无 scope 投递。
  const rows =
    executor === 'headless' || executor === 'prod'
      ? candidates.filter((r) => scopeAllows(executor, r.scope ?? null))
      : candidates
  if (rows.length !== candidates.length) log('inbox_scope_guard', principal, executor, candidates.length - rows.length)
  // Handling filtering already happened inside SQL before LIMIT.
  // Keep the independent executor scope guard above as defense-in-depth.
  const scopedRows = rows
  const leaseId = randomUUID()
  const until = new Date(Date.now() + LEASE_MS).toISOString()
  db.exec('BEGIN')
  try {
    for (const r of scopedRows) {
      db.prepare(
        "UPDATE delivery SET lease_id = ?, lease_until = ?, executor = ?, state = CASE state WHEN 'pending' THEN 'delivered' ELSE state END, delivered_at = COALESCE(delivered_at, ?) WHERE message_id = ? AND recipient = ?",
      ).run(leaseId, until, executor ?? null, at, r.message_id, principal)
    }
    db.exec('COMMIT')
  } catch {
    db.exec('ROLLBACK')
  }
  return {
    messages: scopedRows.map((r) => ({
      id: r.message_id,
      source_principal: r.source_principal,
      source_msg_id: r.source_msg_id,
      kind: r.kind,
      body: r.body,
      reply_to: r.reply_to ?? null,
      audit_visibility: r.audit_visibility ?? null,
      thread_id: r.thread_id ?? null,
      created_at: r.created_at_server,
      attempts: r.attempts,
      handling: r.handling ?? null,
      execution_scope: r.execution_scope ?? null,
      script: r.script ?? null,
      script_params: r.script_params ?? null,
      script_version: r.script_version ?? null,
      protocol_version: r.protocol_version ?? 1,
      lease_id: scopedRows.length === 1 ? leaseId : undefined,
    })),
    lease_id: leaseId,
    lease_seconds: Math.round(LEASE_MS / 1000),
    server_time: at,
  }
}


/**
 * Read-only outstanding delivery view for the authenticated recipient.
 * Unlike /inbox it does not lease, refresh, ACK, or skip rows held by an
 * active lease. The dashboard backlog and this result use the same states.
 * Keep executor isolation even though this operation has no side effects.
 */
function outstanding(identity, limit, offset, state = null) {
  const { principal, executor } = identity
  const scopeWhere = executor === 'prod' ? "d.scope = 'production'"
    : executor === 'headless' ? "(d.scope IS NULL OR d.scope = 'headless')"
    : 'd.scope IS NULL'
  const where = `d.recipient = ? AND d.state IN ('pending','retry','delivered','seen')
    AND ${scopeWhere}${state ? ' AND d.state = ?' : ''}`
  const params = state ? [principal, state] : [principal]
  const total = db.prepare(`SELECT COUNT(*) AS n FROM delivery d WHERE ${where}`).get(...params).n
  const rows = db.prepare(`SELECT d.message_id AS id, d.recipient, d.state, d.attempts,
      d.scope, d.executor, d.lease_until, d.next_attempt_at, d.last_error,
      m.source_principal, m.source_msg_id, m.kind, m.body, m.thread_id,
      m.reply_to, m.created_at_server AS created_at, m.handling, m.execution_scope,
      m.script, m.script_version, m.protocol_version
    FROM delivery d JOIN message m ON m.id = d.message_id
    WHERE ${where}
    ORDER BY m.created_at_server ASC, d.message_id ASC
    LIMIT ? OFFSET ?`).all(...params, limit, offset)
  // 被 scope 隔离的待认领投递仅显示数量与 ID，不授予执行权限或正文访问。
  let hidden_by_scope = []
  if (executor !== 'prod') {
    const specs = executor === 'headless'
      ? [{ name: 'production', cond: "d.scope = 'production'" }]
      : [{ name: 'production', cond: "d.scope = 'production'" },
         { name: 'headless', cond: "d.scope = 'headless'" }]
    hidden_by_scope = specs.map(({name,cond}) => {
      const hit = db.prepare(`SELECT d.message_id AS id FROM delivery d WHERE d.recipient = ? AND d.state IN ('pending','retry') AND ${cond} ORDER BY d.message_id`).all(principal)
      return {scope:name,count:hit.length,ids:hit.map(r=>r.id)}
    }).filter(g=>g.count>0)
  }
  return { messages: rows, total, limit, offset, server_time: nowIso(), readonly: true,
           hidden_by_scope, hidden_total: hidden_by_scope.reduce((n,g)=>n+g.count,0) }
}

// 2026-11-21：形态白名单只保证「长得能回查」。这里补引用完整性（GPT 16:33 回执第 3 点）：
// relay:<uuid> 必须在 message 表真实存在；不能拿被 ack 的消息自己自证
// （self-origin skip 是唯一例外，且必须由 source_principal=recipient 证明）；
// receipt 作为证据时，来源须是当前 actor，reply_to 若存在须指向被确认的消息（批量 receipt 以 body 映射为准）。
const REF_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function lookupMessageRef(id) {
  return db.prepare('SELECT id, source_principal, kind, reply_to, body FROM message WHERE id = ?').get(id)
}

function verifyRefIntegrity(msgId, recipient, ref) {
  const parts = String(ref).split(';').map((s) => s.trim()).filter(Boolean)
  const self = lookupMessageRef(msgId)
  for (const part of parts) {
    const m = /^relay:([0-9a-f-]{36})(?:#(.+))?$/i.exec(part)
    if (!m) continue // git/file/session/export/url 只做格式校验，标为 declared
    const targetId = m[1]
    const frag = m[2]
    const target = lookupMessageRef(targetId)
    if (!target) return { reason: 'relay_target_missing', detail: targetId }
    if (targetId === msgId) {
      // 自引用：只允许 self-origin skip（host 可证 source_principal=recipient）
      if (!(self && self.source_principal === recipient)) {
        return { reason: 'relay_self_reference', detail: targetId }
      }
    }
    if (frag && REF_UUID_RE.test(frag) && !lookupMessageRef(frag)) {
      return { reason: 'relay_fragment_missing', detail: frag }
    }
    if (target.kind === 'receipt') {
      if (target.source_principal !== recipient) {
        return { reason: 'receipt_not_from_actor', detail: target.source_principal }
      }
      if (target.reply_to && target.reply_to !== msgId && !String(target.body ?? '').includes(msgId)) {
        return { reason: 'receipt_reply_to_mismatch', detail: target.reply_to }
      }
    }
  }
  return null
}

// A handed-over delivery can only be settled by its new production lease.
// Keep legacy ACK/fail behavior unchanged for unrelated deliveries.
function handoverSettlementError(row, executor, leaseId) {
  if (!row.handover_at) return null
  if (executor !== 'prod') return { code: 403, out: { error: 'executor_mismatch' } }
  if (!row.lease_id || row.lease_id !== leaseId || !row.lease_until || row.lease_until < nowIso()) {
    return { code: 409, out: { error: 'stale_lease' } }
  }
  return null
}

function ack(identity, payload) {
  const { id, recipient, lease_id, level, response_ref } = payload ?? {}
  const { principal, executor } = identity
  if (principal !== recipient) return { code: 403, out: { error: 'recipient_mismatch' } }
  if (!['delivered', 'seen', 'handled'].includes(level)) return { code: 400, out: { error: 'bad_level' } }
  const row = db.prepare('SELECT * FROM delivery WHERE message_id = ? AND recipient = ?').get(id, recipient)
  if (!row) return { code: 404, out: { error: 'not_found' } }
  // An authenticated prod caller can retry the exact already-committed ACK
  // after a lost response. This is read-only; a different ref cannot overwrite it.
  if (row.handover_at && row.state === 'handled' && row.executor === 'prod' && executor === 'prod' &&
      level === 'handled' && response_ref && row.response_ref === response_ref) {
    return { code: 204, out: undefined }
  }
  const handoverError = handoverSettlementError(row, executor, lease_id)
  if (handoverError) return handoverError
  if (!canSettle(identity, row.executor)) {
    log('ack-executor-mismatch', id, principal, executor ?? 'none', row.executor ?? 'legacy')
    return {
      code: 403,
      out: { error: 'executor_mismatch', executor: executor ?? null, delivery_executor: row.executor ?? null },
    }
  }
  if (row.lease_id && lease_id && row.lease_id !== lease_id) return { code: 409, out: { error: 'stale_lease' } }
  // handled 必须有真实回执引用
  if (level === 'handled' && !response_ref) return { code: 400, out: { error: 'handled_requires_response_ref' } }
  // 2026-11-21：只校验非空时，裸 UUID 和 dedupe:done 也能过关；收紧为可回查形态白名单。
  // 与空值错误码分开，避免调用方把「没带」和「带错」混成同一件事。
  if (level === 'handled' && !isResolvableResponseRef(response_ref)) {
    const pr = parseResponseRef(response_ref)
    const detail = pr.ok ? 'unknown' : pr.reason === 'bad_part' ? `unresolvable_part:${pr.part}` : pr.reason
    log('ack-bad-ref', id, recipient, String(response_ref).slice(0, 120), detail)
    return {
      code: 400,
      out: { error: 'bad_response_ref', detail, allowed: RESPONSE_REF_ALLOWED_FORMS },
    }
  }
  // 2026-11-21：形态过了之后还要能对上实物。坏引用同样返回 bad_response_ref，
  // detail 用独立原因码，便于调用方区分「形态坏」与「指向不实」。
  if (level === 'handled') {
    const bad = verifyRefIntegrity(id, recipient, response_ref)
    if (bad) {
      log('ack-bad-ref-integrity', id, recipient, bad.reason, String(bad.detail).slice(0, 80))
      return {
        code: 400,
        out: { error: 'bad_response_ref', detail: bad.reason, allowed: RESPONSE_REF_ALLOWED_FORMS },
      }
    }
  }
  const at = nowIso()
  const setHandled = level === 'handled' ? 1 : 0
  db.prepare(
    `UPDATE delivery SET
       state = CASE
         WHEN ? = 1 THEN 'handled'
         WHEN state = 'handled' THEN 'handled'
         WHEN ? = 'seen' THEN 'seen'
         ELSE 'delivered' END,
       seen_at = CASE WHEN ? = 'seen' THEN COALESCE(seen_at, ?) ELSE seen_at END,
       handled_at = CASE WHEN ? = 1 THEN COALESCE(handled_at, ?) ELSE handled_at END,
       response_ref = COALESCE(?, response_ref),
       lease_id = CASE WHEN ? = 1 THEN NULL ELSE lease_id END,
       lease_until = CASE WHEN ? = 1 THEN NULL ELSE lease_until END
     WHERE message_id = ? AND recipient = ?`,
  ).run(setHandled, level, level, at, setHandled, at, response_ref ?? null, setHandled, setHandled, id, recipient)
  log('ack', id, recipient, executor ?? 'legacy', level, response_ref ? 'ref' : '')
  return { code: 204, out: undefined }
}

function extendLease(identity, payload) {
  const { id, recipient, lease_id } = payload ?? {}
  const { principal, executor } = identity
  if (principal !== recipient) return { code: 403, out: { error: 'recipient_mismatch' } }
  const row = db.prepare('SELECT lease_id, lease_until, executor, handover_at FROM delivery WHERE message_id = ? AND recipient = ?').get(id, recipient)
  if (!row || row.lease_id !== lease_id) return { code: 409, out: { error: 'stale_lease' } }
  const handoverError = handoverSettlementError(row, executor, lease_id)
  if (handoverError) return handoverError
  if (!canSettle(identity, row.executor)) {
    log('extend-executor-mismatch', id, principal, executor ?? 'none', row.executor ?? 'legacy')
    return {
      code: 403,
      out: { error: 'executor_mismatch', executor: executor ?? null, delivery_executor: row.executor ?? null },
    }
  }
  const until = new Date(Date.now() + LEASE_MS).toISOString()
  db.prepare('UPDATE delivery SET lease_until = ? WHERE message_id = ? AND recipient = ?').run(until, id, recipient)
  return { code: 200, out: { lease_until: until } }
}

function fail(identity, payload) {
  const { id, recipient, lease_id, error_code } = payload ?? {}
  const { principal, executor } = identity
  if (principal !== recipient) return { code: 403, out: { error: 'recipient_mismatch' } }
  if (String(error_code ?? '') === 'needs_production') {
    // 结构化转交走 /handover；走 fail 只会被当成可重试错误，Headless 会反复领回。
    return { code: 400, out: { error: 'use_handover_endpoint' } }
  }
  const row = db.prepare('SELECT * FROM delivery WHERE message_id = ? AND recipient = ?').get(id, recipient)
  if (!row) return { code: 404, out: { error: 'not_found' } }
  const handoverError = handoverSettlementError(row, executor, lease_id)
  if (handoverError) return handoverError
  if (row.lease_id && lease_id && row.lease_id !== lease_id) return { code: 409, out: { error: 'stale_lease' } }
  if (!canSettle(identity, row.executor)) {
    log('fail-executor-mismatch', id, principal, executor ?? 'none', row.executor ?? 'legacy')
    return {
      code: 403,
      out: { error: 'executor_mismatch', executor: executor ?? null, delivery_executor: row.executor ?? null },
    }
  }
  const permanent = PERMANENT_FAIL_CODES.has(String(error_code ?? ''))
  const attempts = row.attempts + 1
  const dead = permanent || attempts >= MAX_ATTEMPTS
  const next = dead ? null : new Date(Date.now() + BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)]).toISOString()
  db.prepare(
    "UPDATE delivery SET attempts = ?, state = ?, next_attempt_at = ?, lease_id = NULL, lease_until = NULL, last_error = ? WHERE message_id = ? AND recipient = ?",
  ).run(attempts, dead ? 'dead' : 'retry', next, String(error_code ?? 'unknown').slice(0, 120), id, recipient)
  log('fail', id, recipient, executor ?? 'legacy', 'attempts', attempts, dead ? 'DEAD' : 'retry', permanent ? `permanent:${error_code}` : '')
  if (dead) {
    try {
      const meta = db.prepare('SELECT kind FROM message WHERE id = ?').get(id)
      notifyDead(id, recipient, meta?.kind, error_code)
    } catch {}
  }
  return { code: 204, out: undefined }
}

function replay(principal, payload) {
  const { id, recipient } = payload ?? {}
  if (!id || !recipient) return { code: 400, out: { error: 'id_and_recipient_required' } }
  if (principal !== 'operator' && principal !== recipient) return { code: 403, out: { error: 'forbidden' } }
  const row = db.prepare('SELECT state FROM delivery WHERE message_id = ? AND recipient = ?').get(id, recipient)
  if (!row) return { code: 404, out: { error: 'not_found' } }
  if (row.state !== 'dead') return { code: 409, out: { error: 'not_dead', state: row.state } }
  db.prepare(
    "UPDATE delivery SET state = 'pending', attempts = 0, next_attempt_at = ?, lease_id = NULL, lease_until = NULL, last_error = NULL WHERE message_id = ? AND recipient = ?",
  ).run(nowIso(), id, recipient)
  log('replay', id, recipient)
  return { code: 200, out: { replayed: true, id, recipient } }
}

// 2026-11-17：投递的「丢弃」。原来只有 replay（重投），死信要么重投要么永远挂着；
// UI 的「删除」只软删消息正文，不碰 delivery，所以计数清不掉。这里把投递结束掉：
// state=discarded，不再计入积压/死信，也不删除消息正文（正文仍可按 id 回查）。
function discard(actor, payload) {
  const identity = typeof actor === 'string' ? { principal: actor, executor: null, legacy: false } : actor
  const { principal, executor } = identity
  const { id, recipient } = payload ?? {}
  if (!id || !recipient) return { code: 400, out: { error: 'id_and_recipient_required' } }
  if (principal !== 'operator' && principal !== recipient) return { code: 403, out: { error: 'forbidden' } }
  const row = db.prepare('SELECT state, executor, handover_at FROM delivery WHERE message_id = ? AND recipient = ?').get(id, recipient)
  if (!row) return { code: 404, out: { error: 'not_found' } }
  if (row.handover_at && principal !== 'operator' && executor !== 'prod') {
    return { code: 403, out: { error: 'executor_mismatch' } }
  }
  if (principal !== 'operator' && !canSettle(identity, row.executor)) {
    log('discard-executor-mismatch', id, principal, executor ?? 'none', row.executor ?? 'legacy')
    return {
      code: 403,
      out: { error: 'executor_mismatch', executor: executor ?? null, delivery_executor: row.executor ?? null },
    }
  }
  if (!['pending', 'retry', 'delivered', 'seen', 'dead'].includes(row.state)) {
    return { code: 409, out: { error: 'bad_state', state: row.state } }
  }
  db.prepare(
    "UPDATE delivery SET state = 'discarded', lease_id = NULL, lease_until = NULL, next_attempt_at = NULL WHERE message_id = ? AND recipient = ?",
  ).run(id, recipient)
  log('discard', id, recipient, executor ?? 'legacy', row.state)
  return { code: 200, out: { discarded: true, id, recipient, was: row.state } }
}

// P1-51：Headless 在实际执行中发现必须生产权限/上下文时，不自己转发、不重复发任务；
// 由宿主把同一条投递原地改成 production，Headless 下次查询就看不到它。
function handover(identity, payload) {
  const { id, recipient, lease_id, reason } = payload ?? {}
  const { principal, executor } = identity
  if (!id || !recipient) return { code: 400, out: { error: 'id_and_recipient_required' } }
  if (principal !== recipient) return { code: 403, out: { error: 'recipient_mismatch' } }
  const row = db
    .prepare(
      `SELECT d.*, m.execution_scope AS message_scope, m.handling
         FROM delivery d JOIN message m ON m.id = d.message_id
        WHERE d.message_id = ? AND d.recipient = ?`,
    )
    .get(id, recipient)
  if (!row) return { code: 404, out: { error: 'not_found' } }
  if (row.scope === 'production' || row.message_scope === 'production') {
    return { code: 409, out: { error: 'already_production' } }
  }
  if (!lease_id || row.lease_id !== lease_id || !row.lease_until || row.lease_until < nowIso()) {
    return { code: 409, out: { error: 'stale_lease' } }
  }
  const scope = row.scope ?? row.message_scope ?? null
  if (row.executor !== executor || (row.handling != null && row.handling !== 'model') ||
      !canHandover(identity, { scope, state: row.state })) {
    log('handover-rejected', id, principal, executor ?? 'none', scope ?? 'legacy', row.state)
    return {
      code: 403,
      out: { error: 'handover_not_allowed', executor: executor ?? null, scope, state: row.state },
    }
  }
  const at = nowIso()
  const why = String(reason ?? 'needs_production').trim().slice(0, 200) || 'needs_production'
  db.exec('BEGIN')
  try {
    db.prepare("UPDATE message SET execution_scope = 'production' WHERE id = ?").run(id)
    db.prepare(
      `UPDATE delivery SET scope = 'production', state = 'pending', attempts = 0, lease_id = NULL, lease_until = NULL,
         executor = NULL, next_attempt_at = ?, last_error = ?, handover_from = ?, handover_at = ?, handover_reason = ?
       WHERE message_id = ? AND recipient = ?`,
    ).run(at, `needs_production:${why}`.slice(0, 120), executor ?? 'headless', at, why, id, recipient)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    log('handover_failed', id, String(e).slice(0, 120))
    return { code: 500, out: { error: 'handover_failed' } }
  }
  log('handover', id, recipient, 'headless->production', why.slice(0, 80))
  return { code: 200, out: { handed_over: true, id, recipient, scope: 'production' } }
}

function health() {
  const pending = {}
  for (const r of RECIPIENTS) {
    pending[r] = db
      .prepare("SELECT COUNT(*) n FROM delivery WHERE recipient = ? AND state IN ('pending','retry','delivered','seen')")
      .get(r).n
  }
  const failed = db.prepare("SELECT COUNT(*) n FROM delivery WHERE state = 'dead'").get().n
  const routing = {}
  for (const row of db
    .prepare("SELECT COALESCE(scope,'legacy') AS scope, COUNT(*) AS n FROM delivery WHERE state IN ('pending','retry','delivered','seen') GROUP BY 1")
    .all()) {
    routing[row.scope] = row.n
  }
  const oldest = db
    .prepare("SELECT MIN(m.created_at_server) t FROM delivery d JOIN message m ON m.id=d.message_id WHERE d.state IN ('pending','retry')")
    .get().t
  return {
    ok: true,
    pending,
    routing,
    failed_counts: { dead: failed },
    oldest_pending_age_seconds: oldest ? Math.max(0, Math.round((Date.now() - Date.parse(oldest)) / 1000)) : 0,
    service_version: 'relay-host/1.0.0',
    protocol_version: 2,
  }
}

function statusOf(principal, id) {
  const msg = db
    .prepare('SELECT source_principal, thread_id, handling, execution_scope, protocol_version FROM message WHERE id = ?')
    .get(id)
  if (!msg) return { code: 404, out: { error: 'not_found' } }
  if (principal !== 'operator' && principal !== msg.source_principal) {
    const mine = db.prepare('SELECT 1 x FROM delivery WHERE message_id = ? AND recipient = ?').get(id, principal)
    if (!mine) return { code: 403, out: { error: 'forbidden' } }
  }
  const rows = db
    .prepare(
      `SELECT recipient, state, attempts, executor, scope, delivered_at, seen_at, handled_at, response_ref, last_error,
              handover_from, handover_at, handover_reason
         FROM delivery WHERE message_id = ?`,
    )
    .all(id)
  return {
    code: 200,
    out: {
      id,
      thread_id: msg.thread_id ?? null,
      handling: msg.handling ?? null,
      execution_scope: msg.execution_scope ?? null,
      protocol_version: msg.protocol_version ?? 1,
      deliveries: rows,
    },
  }
}

// ── Relay Todo 管理面（MCP 专用，Bearer 身份）─────────────────────────
// 只给白名单里的运行端，按 principal 分别控制读/写；没有任意 SQL，也没有物理删除。
// 写操作一律记 todo_audit，actor 用真实 principal，不冒充其他端。
function envPrincipals(name, fallback) {
  const raw = process.env[name]
  const list = (raw == null || raw.trim() === '' ? fallback : raw).split(',').map((s) => s.trim()).filter(Boolean)
  return list.length ? list : fallback.split(',')
}
const TODO_READ = new Set(envPrincipals('RELAY_TODO_READ_PRINCIPALS', 'gpt-work,codex,dsh,operator'))
const TODO_WRITE = new Set(envPrincipals('RELAY_TODO_WRITE_PRINCIPALS', 'gpt-work'))
const TODO_VIEWS = new Set(['active', 'done', 'trash', 'all'])

function clampInt(value, fallback, lo, hi) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

function todoCounts() {
  const byStatus = {}
  for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM todo WHERE archived_at IS NULL GROUP BY status').all()) {
    byStatus[row.status] = row.n
  }
  const archived = db.prepare('SELECT COUNT(*) AS n FROM todo WHERE archived_at IS NOT NULL').get().n
  const all = db.prepare('SELECT COUNT(*) AS n FROM todo').get().n
  return { all, archived, by_status: byStatus }
}

function todoList(url) {
  const q = url.searchParams
  const view = TODO_VIEWS.has(String(q.get('view') ?? '')) ? String(q.get('view')) : 'all'
  const rows = listTodos(db, {
    view: view === 'all' ? 'active' : view,
    archived: view === 'all' ? 'all' : undefined,
    status: String(q.get('status') ?? ''),
    priority: String(q.get('priority') ?? ''),
    owner: String(q.get('owner') ?? ''),
  })
  const needle = String(q.get('q') ?? '').trim().toLowerCase()
  const matched = needle
    ? rows.filter((r) => `${r.id} ${r.title} ${r.detail ?? ''} ${r.source ?? ''}`.toLowerCase().includes(needle))
    : rows
  const limit = clampInt(q.get('limit'), 200, 1, 500)
  const offset = clampInt(q.get('offset'), 0, 0, 100000)
  const includeDetail = q.get('include_detail') === '1'
  const items = matched.slice(offset, offset + limit).map((r) => {
    const out = {
      id: r.id,
      title: r.title,
      status: r.status,
      priority: r.priority,
      owner: r.owner,
      source: r.source,
      version: r.version,
      pinned: Boolean(r.pinned),
      archived: Boolean(r.archived_at),
      archived_at: r.archived_at,
      archive_reason: r.archive_reason ?? null,
      merged_into: r.merged_into ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      depends_on: r.depends_on,
      blocked_by: blockingDepsOf(db, r.id),
      detail: includeDetail ? r.detail : String(r.detail ?? '').slice(0, 200),
    }
    if (r.done_evidence) {
      out.done_evidence = r.done_evidence
      out.done_by = r.done_by
      out.done_at = r.done_at
    }
    return out
  })
  return {
    code: 200,
    out: { ok: true, view, total: matched.length, limit, offset, counts: todoCounts(), items },
  }
}

/** 销账护栏：标 done 必须带可核验证据；只改状态不写证据一律拒绝。 */
function completionGuard(input) {
  if (String(input?.status ?? '') !== 'done') return null
  const evidence = String(input?.evidence ?? input?.done_evidence ?? '').trim()
  if (!evidence) {
    return {
      code: 400,
      out: {
        ok: false,
        error: 'completion_evidence_required',
        detail: '标记完成必须给出可核验证据（提交、测试输出、回执ID等）；没有证据的卡不要销账。',
      },
    }
  }
  if (evidence.length > 2000) return { code: 400, out: { ok: false, error: 'evidence_too_long' } }
  return null
}

function todoWrite(principal, action, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { code: 400, out: { ok: false, error: 'bad_request' } }
  }
  const key = String(input.idempotency_key ?? '').trim()
  if (key) {
    const hit = idempotencyLookup(db, principal, key)
    if (hit) return { code: 200, out: { ...hit, idempotent_replay: true } }
  }

  let result
  // 只有「这个房间把这个任务接过来」才算焦点确认：推进到 in_progress 或换负责人。
  // 改标题、补字段、批量同步都不算——否则后台动作会抢走人的注意力。
  const takeOver = input.status === 'in_progress' || input.owner !== undefined
  if (action === 'create') {
    // ID 由 createTodo 统一分配（P<n>-<seq>）；调用方不能带 id，也不接受 body 自报 actor。
    // 幂等键由下面的 idempotencyLookup/Store 按 (principal, key) 复用，不另建表。
    const invalid = []
    for (const [field, allowed] of [['priority', PRIORITIES], ['status', STATUSES], ['owner', OWNERS]]) {
      const value = input[field]
      if (value !== undefined && value !== null && String(value) !== '' && !allowed.includes(String(value))) {
        invalid.push(field)
      }
    }
    if (invalid.length) {
      result = { ok: false, code: 400, error: 'invalid_field', detail: invalid.join(',') }
    } else {
      const { id: _clientId, ...createInput } = input
      result = createTodo(db, createInput, principal)
    }
  } else if (action === 'update') {
    if (input.archived !== undefined) {
      return { code: 400, out: { ok: false, error: 'use_archive_endpoint', detail: '归档请走 /relay/v1/todo/archive。' } }
    }
    const guard = completionGuard(input)
    if (guard) return guard
    result = updateTodo(db, input, principal)
    if (result.ok && !result.unchanged) {
      const detail = getTodoDetail(db, result.id)
      if (detail.ok) result.todo = detail.todo
    }
  } else if (action === 'merge') {
    result = mergeTodos(db, input, principal)
  } else if (action === 'archive') {
    result = archiveTodos(db, input, principal)
  } else if (action === 'batch') {
    result = batchTodos(db, input, principal)
  } else {
    return { code: 404, out: { ok: false, error: 'not_found' } }
  }

  if ((result.code === 200 || result.code === 201) && key) idempotencyStore(db, principal, key, result)
  log('todo_api', principal, action, result.ok ? 'ok' : String(result.error ?? 'fail'))
  // Host-specific task/session binding is deliberately external.
  return { code: result.code, out: result }
}

// ── 路由 ─────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  const p = url.pathname
  try {
    if (req.method === 'GET' && (p === '/' || p === '/ui')) return publicUi(res)
    const identity = identityOf(req)
    const principal = identity?.principal
    if (!identity) return send(res, 401, { error: 'unauthorized' })
    if (p === '/relay/v1/health') return send(res, 200, health())

    if (req.method === 'POST' && p === '/relay/v1/messages') {
      const r = postMessage(principal, await readBody(req))
      return send(res, r.code, r.out)
    }
    if (req.method === 'GET' && p === '/relay/v1/inbox') {
      const forR = url.searchParams.get('for')
      if (forR !== principal) return send(res, 403, { error: 'recipient_mismatch' })
      const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit') ?? 20)))
      return send(res, 200, inbox(identity, limit, url.searchParams.get('handling'), url.searchParams.get('skip')))
    }
    if (req.method === 'GET' && p === '/relay/v1/outstanding') {
      const forR = url.searchParams.get('for')
      if (forR !== principal) return send(res, 403, { error: 'recipient_mismatch' })
      const state = url.searchParams.get('state') || null
      if (state && !['pending', 'retry', 'delivered', 'seen'].includes(state)) {
        return send(res, 400, { error: 'invalid_state' })
      }
      const requestedLimit = Number(url.searchParams.get('limit') ?? 20)
      const requestedOffset = Number(url.searchParams.get('offset') ?? 0)
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 50 ||
          !Number.isInteger(requestedOffset) || requestedOffset < 0 || requestedOffset > 100000) {
        return send(res, 400, { error: 'invalid_pagination' })
      }
      return send(res, 200, outstanding(identity, requestedLimit, requestedOffset, state))
    }
    if (req.method === 'POST' && p === '/relay/v1/ack') {
      const r = ack(identity, await readBody(req))
      return send(res, r.code, r.out)
    }
    if (req.method === 'POST' && p === '/relay/v1/replay') {
      const r = replay(principal, await readBody(req))
      return send(res, r.code, r.out)
    }
    if (req.method === 'POST' && p === '/relay/v1/lease/extend') {
      const r = extendLease(identity, await readBody(req))
      return send(res, r.code, r.out)
    }
    if (req.method === 'POST' && p === '/relay/v1/fail') {
      const r = fail(identity, await readBody(req))
      return send(res, r.code, r.out)
    }
    // P1-51：Headless 真实需要生产权限/上下文时，由宿主原地转交；不允许自己重发。
    if (req.method === 'POST' && p === '/relay/v1/handover') {
      const r = handover(identity, await readBody(req))
      return send(res, r.code, r.out)
    }
    // 2026-11-21：回执/自投递/去重这类「无需产出物」的投递，用 discard 结束，
    // 不再伪造 receipt-only 之类的 response_ref。
    if (req.method === 'POST' && p === '/relay/v1/discard') {
      const r = discard(identity, await readBody(req))
      return send(res, r.code, r.out)
    }
    if (p === '/relay/v1/todo' || p.startsWith('/relay/v1/todo/')) {
      const action = p.slice('/relay/v1/todo'.length).replace(/^\/+/, '') || 'list'
      if (!TODO_READ.has(principal)) {
        return send(res, 403, { error: 'todo_permission_denied', principal, need: 'todo:read' })
      }
      if (req.method === 'GET' && action === 'list') {
        const r = todoList(url)
        return send(res, r.code, r.out)
      }
      if (req.method === 'GET' && action === 'get') {
        const r = getTodoDetail(db, url.searchParams.get('id') ?? '')
        return send(res, r.code, r)
      }
      if (req.method === 'POST') {
        if (!TODO_WRITE.has(principal)) {
          return send(res, 403, { error: 'todo_permission_denied', principal, need: 'todo:write' })
        }
        const r = todoWrite(principal, action, await readBody(req))
        return send(res, r.code, r.out)
      }
      return send(res, 404, { error: 'not_found' })
    }
    if (req.method === 'GET' && p.startsWith('/relay/v1/status/')) {
      const r = statusOf(principal, p.split('/').pop())
      return send(res, r.code, r.out)
    }
    return send(res, 404, { error: 'not_found' })
  } catch (e) {
    const code = Number.isInteger(e.code) ? e.code : 500
    log('request_error', req.method, code)
    return send(res, code, { error: code >= 500 ? 'internal_error' : 'invalid_request' })
  }
})

// Manual snapshot: no scheduled exports, remote writes or notifications.
server.listen(PORT, HOST, () => {
  log('listen', `${HOST}:${PORT}`, 'lease_ms', LEASE_MS)
  console.log(`relay host 监听 ${HOST}:${PORT}（db: ${DB_PATH}）`)
})
