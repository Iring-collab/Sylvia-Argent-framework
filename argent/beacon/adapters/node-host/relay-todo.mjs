/**
 * Relay Todo 插件 V1 — 独立任务管理，挂在现有 Relay 管理界面（127.0.0.1:3100）。
 *
 * 边界（按 GPT 端 2026-11-08 09:50Z 施工指令）：
 *   - 独立 todo / todo_dependency / todo_audit 三张表，绝不写进 message / delivery。
 *   - 不改变 Relay ACK、lease、receipt 语义；Todo 状态与投递状态完全独立。
 *   - 不新增常驻服务，复用 relay-host 的 existing 进程与 SQLite 句柄。
 *   - 复用现有登录与 session cookie（relay_sid）；浏览器永远拿不到 Relay 凭据。
 *
 * 2026-11-08：现有 relay-ui.mjs 没有 CSRF token，只有 SameSite=Lax。这里不另造
 * 一套会话，改为对全部写接口强制同源校验（Origin/Referer 必须落在本服务）。
 * 这是服务端强制，不依赖前端。既有 message 路由不动，避免回归。
 */

export const STATUSES = ['todo', 'in_progress', 'blocked', 'done', 'cancelled']
export const PRIORITIES = ['P0', 'P1', 'P2']
export const OWNERS = ['operator', 'host', 'codex', 'gpt']

const MAX_TITLE = 200
const MAX_DETAIL = 8000
const MAX_ACCEPTANCE = 4000
const MAX_BLOCKED = 2000
const MAX_SOURCE = 500

/* ------------------------------------------------------------------ paging */

/**
 * Todo 面部的分页算术。0 表示不翻页（「全部」）。
 * 抽成纯函数并 export：页面脚本里通过注入拿到同一份实现，单测 import 这里，
 * 测的和跑的一定是同一段代码，不是两段长得像的。
 */
export function pageCount(total, size) {
  if (!(size > 0)) return 1
  return Math.max(1, Math.ceil(total / size))
}

export function clampPage(page, pages) {
  const n = Number(page)
  const p = Number.isFinite(n) ? Math.trunc(n) : 1
  return Math.min(Math.max(1, p), Math.max(1, pages))
}

export function pageSlice(rows, page, size) {
  if (!(size > 0)) return rows.slice()
  const p = clampPage(page, pageCount(rows.length, size))
  return rows.slice((p - 1) * size, p * size)
}

/** 页面与测试共用同一份转义；所有拼进 innerHTML 的值都要过一遍。 */
export function tdEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

/** 状态 → 颜色 class。页面与测试共用同一张映射。 */
export function tdStatusCls(s) {
  return s === 'in_progress' ? 'st-prog' : s === 'blocked' ? 'st-blk' : s === 'done' ? 'st-done' : s === 'cancelled' ? 'st-cancel' : 'st-todo'
}

/**
 * 单张格子卡片的 HTML。抽出来是为了两件事：
 *   1) 格子必须等高——标题两行、摘要两行，缺摘要也用空行占位，不能一张高一张矮；
 *   2) 优先级要落在格子本身（p-p0/p-p1/p-p2 + 左色条 + 实心角标），不是只在脚标里的小字。
 * 依赖页面里的 tdEsc/tdStatusCls，所以只有在 fillPanel 之后才可调用。
 */
export function cardHtml(t) {
  const cls = t.status === 'blocked' ? ' blkd' : t.status === 'done' ? ' done' : t.status === 'in_progress' ? ' prog' : ''
  const p = ['P0', 'P1', 'P2'].includes(t.priority) ? t.priority : 'P2'
  const sum = String(t.detail || '').trim() || String(t.acceptance || '').trim()
  const summary = sum.replace(/\s+/g, ' ').slice(0, 150)
  const blocked = t.blocked_by && t.blocked_by.length ? '<span class="tag td-blk">受阻 ' + t.blocked_by.map((d) => tdEsc(d.id)).join(' ') + '</span>' : ''
  const dep = t.depends_on && t.depends_on.length ? '<span class="tag td-dep">依赖 ' + t.depends_on.length + '</span>' : ''
  const date = String(t.updated_at || '').slice(5, 10).replace('T', ' ')
  return (
    '<div class="td-item p-' + p.toLowerCase() + (t.archived_at ? ' arch' : '') + cls + '">' +
      '<div class="td-hd"><span class="td-id">' + tdEsc(t.id) + '</span>' +
        '<span class="td-t ' + p + '">' + p + '</span>' +
        (t.archived_at ? '<span>回收站</span>' : '') +
        '<span style="margin-left:auto"><button class="td-pin' + (t.pinned ? ' on' : '') + '" title="' +
          (t.pinned ? '取消置顶' : '置顶常驻') + '">' + (t.pinned ? '★' : '☆') + '</button></span></div>' +
      '<div class="td-name">' + tdEsc(t.title) + '</div>' +
      '<div class="td-desc' + (summary ? '' : ' none') + '">' + (summary ? tdEsc(summary) : '·') + '</div>' +
      '<div class="td-foot">' +
        '<span class="tag td-t ' + tdStatusCls(t.status) + '">' + tdEsc(t.status) + '</span>' +
        dep + blocked +
        '<span class="who2">' + tdEsc(t.owner) + ' · ' + tdEsc(date) + '</span>' +
      '</div>' +
    '</div>'
  )
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const nowIso = () => new Date().toISOString()

/* ------------------------------------------------------------------ schema */

export function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS todo (
      id             TEXT PRIMARY KEY,
      title          TEXT NOT NULL,
      detail         TEXT NOT NULL DEFAULT '',
      status         TEXT NOT NULL DEFAULT 'todo',
      priority       TEXT NOT NULL DEFAULT 'P2',
      owner          TEXT NOT NULL DEFAULT 'host',
      acceptance     TEXT NOT NULL DEFAULT '',
      blocked_reason TEXT,
      source         TEXT NOT NULL DEFAULT '',
      dedupe_key     TEXT UNIQUE,
      sort_key       INTEGER NOT NULL DEFAULT 0,
      version        INTEGER NOT NULL DEFAULT 1,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      archived_at    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_todo_status   ON todo(status);
    CREATE INDEX IF NOT EXISTS idx_todo_priority ON todo(priority);
    CREATE INDEX IF NOT EXISTS idx_todo_owner    ON todo(owner);
    CREATE INDEX IF NOT EXISTS idx_todo_archived ON todo(archived_at);

    CREATE TABLE IF NOT EXISTS todo_dependency (
      todo_id    TEXT NOT NULL,
      depends_on TEXT NOT NULL,
      PRIMARY KEY (todo_id, depends_on)
    );

    CREATE TABLE IF NOT EXISTS todo_audit (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      todo_id     TEXT NOT NULL,
      at          TEXT NOT NULL,
      actor       TEXT NOT NULL,
      action      TEXT NOT NULL,
      field       TEXT,
      old_value   TEXT,
      new_value   TEXT,
      version_from INTEGER,
      version_to   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_audit_todo ON todo_audit(todo_id, seq);
  `)

  // 幂等迁移：老库补 pinned 列（回收站复用既有 archived_at）
  const cols = db.prepare('PRAGMA table_info(todo)').all().map((c) => c.name)
  if (!cols.includes('pinned')) db.exec('ALTER TABLE todo ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
  if (!cols.includes('pinned_at')) db.exec('ALTER TABLE todo ADD COLUMN pinned_at TEXT')
  // 2026-11-20：MCP 端原生 Todo 管理（合并/归档/销账证据）。
  // 合并关系单独成表，被合并任务只做逻辑归档，不物理删除。
  if (!cols.includes('merged_into')) db.exec('ALTER TABLE todo ADD COLUMN merged_into TEXT')
  if (!cols.includes('done_evidence')) db.exec('ALTER TABLE todo ADD COLUMN done_evidence TEXT')
  if (!cols.includes('done_by')) db.exec('ALTER TABLE todo ADD COLUMN done_by TEXT')
  if (!cols.includes('done_at')) db.exec('ALTER TABLE todo ADD COLUMN done_at TEXT')
  if (!cols.includes('archive_reason')) db.exec('ALTER TABLE todo ADD COLUMN archive_reason TEXT')
  const auditCols = db.prepare('PRAGMA table_info(todo_audit)').all().map((c) => c.name)
  if (!auditCols.includes('evidence')) db.exec('ALTER TABLE todo_audit ADD COLUMN evidence TEXT')
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_todo_pinned ON todo(pinned);
    CREATE INDEX IF NOT EXISTS idx_todo_merged ON todo(merged_into);
    CREATE TABLE IF NOT EXISTS todo_merge (
      merged_id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL,
      at        TEXT NOT NULL,
      actor     TEXT NOT NULL,
      note      TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_merge_target ON todo_merge(target_id);
    CREATE TABLE IF NOT EXISTS todo_idempotency (
      actor    TEXT NOT NULL,
      key      TEXT NOT NULL,
      at       TEXT NOT NULL,
      response TEXT NOT NULL,
      PRIMARY KEY (actor, key)
    );
  `)
}

/* -------------------------------------------------------------- validation */

function clip(v, max) {
  const s = typeof v === 'string' ? v : v == null ? '' : String(v)
  return s.length > max ? s.slice(0, max) : s
}

function pickSet(v, allowedSet, fallback) {
  const s = String(v ?? '')
  return allowedSet.includes(s) ? s : fallback
}

/** 依赖图：加边前检查自引用与循环。 */
function wouldCycle(db, todoId, dependsOn) {
  if (todoId === dependsOn) return true
  // dependsOn 是否（直接或间接）依赖 todoId
  const seen = new Set()
  const stack = [dependsOn]
  while (stack.length) {
    const cur = stack.pop()
    if (cur === todoId) return true
    if (seen.has(cur)) continue
    seen.add(cur)
    for (const r of db.prepare('SELECT depends_on FROM todo_dependency WHERE todo_id = ?').all(cur)) {
      stack.push(r.depends_on)
    }
  }
  return false
}

function setDependencies(db, todoId, deps, actor, at, version) {
  const clean = new Set()
  for (const key of (Array.isArray(deps) ? deps : []).map((d) => String(d ?? '').trim()).filter(Boolean)) {
    const id = resolveTodoId(db, key)
    if (!id || !db.prepare('SELECT 1 FROM todo WHERE id = ?').get(id)) return { ok: false, error: `dependency_not_found:${key}` }
    if (wouldCycle(db, todoId, id)) return { ok: false, error: `dependency_cycle:${key}` }
    clean.add(id)
  }
  const before = db.prepare('SELECT depends_on FROM todo_dependency WHERE todo_id = ? ORDER BY depends_on').all(todoId).map((r) => r.depends_on)
  db.prepare('DELETE FROM todo_dependency WHERE todo_id = ?').run(todoId)
  const ins = db.prepare('INSERT INTO todo_dependency (todo_id, depends_on) VALUES (?, ?)')
  for (const d of clean) ins.run(todoId, d)
  const after = [...clean].sort()
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    db.prepare(
      'INSERT INTO todo_audit (todo_id, at, actor, action, field, old_value, new_value, version_from, version_to) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(todoId, at, actor, 'set_dependencies', 'depends_on', before.join(','), after.join(','), version, version)
  }
  return { ok: true, deps: after }
}

function audit(db, todoId, actor, action, field, oldV, newV, vFrom, vTo, at, evidence = null) {
  db.prepare(
    'INSERT INTO todo_audit (todo_id, at, actor, action, field, old_value, new_value, version_from, version_to, evidence) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(todoId, at, actor, action, field, oldV == null ? null : String(oldV), newV == null ? null : String(newV), vFrom, vTo,
    evidence == null || evidence === '' ? null : String(evidence))
}

/* ---------------------------------------------------------------- queries */

/**
 * 视图分区，决定「哪些任务归哪一箱」：
 *   active（默认）未结束且未归档；done 已结束未归档；trash 已归档；all 全部。
 * status/priority/owner 是叠加的筛选项，不改变分区语义。
 */
export const VIEWS = ['active', 'done', 'trash', 'all']

export function listTodos(db, q = {}) {
  const where = []
  const args = []
  const view = VIEWS.includes(String(q.view)) ? String(q.view) : 'active'
  if (view === 'active') {
    where.push("status NOT IN ('done','cancelled')")
    where.push('archived_at IS NULL')
  } else if (view === 'done') {
    where.push("status IN ('done','cancelled')")
    where.push('archived_at IS NULL')
  } else if (view === 'trash') {
    where.push('archived_at IS NOT NULL')
  }
  const status = String(q.status ?? '')
  if (status && STATUSES.includes(status)) {
    where.push('status = ?')
    args.push(status)
  }
  const priority = String(q.priority ?? '')
  if (priority && PRIORITIES.includes(priority)) {
    where.push('priority = ?')
    args.push(priority)
  }
  const owner = String(q.owner ?? '')
  if (owner && OWNERS.includes(owner)) {
    where.push('owner = ?')
    args.push(owner)
  }
  // 兼容旧参数：显式传 archived 时覆盖视图分区里的归档条件
  const visIdx = where.indexOf('archived_at IS NULL')
  if (q.archived === '1') {
    if (visIdx >= 0) where.splice(visIdx, 1)
    where.push('archived_at IS NOT NULL')
  } else if (q.archived === 'all') {
    if (visIdx >= 0) where.splice(visIdx, 1)
  } else if (q.archived === '0' && visIdx < 0) {
    where.push('archived_at IS NULL')
  }

  const sql = `SELECT * FROM todo ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY pinned DESC,
                        CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END,
                        sort_key, created_at`
  const rows = db.prepare(sql).all(...args)
  const depStmt = db.prepare('SELECT depends_on FROM todo_dependency WHERE todo_id = ? ORDER BY depends_on')
  return rows.map((r) => ({
    ...r,
    depends_on: depStmt.all(r.id).map((x) => x.depends_on),
  }))
}

function getTodo(db, id) {
  const r = db.prepare('SELECT * FROM todo WHERE id = ?').get(id)
  if (!r) return null
  r.depends_on = db.prepare('SELECT depends_on FROM todo_dependency WHERE todo_id = ? ORDER BY depends_on').all(id).map((x) => x.depends_on)
  return r
}

/** 被依赖关系阻塞：任意前置未 done/cancelled 即视为 blocked-by-deps。 */
function blockingDeps(db, id) {
  const deps = db.prepare('SELECT depends_on FROM todo_dependency WHERE todo_id = ?').all(id).map((x) => x.depends_on)
  if (!deps.length) return []
  const stmt = db.prepare('SELECT id, title, status FROM todo WHERE id = ?')
  return deps.map((d) => stmt.get(d)).filter((x) => x && x.status !== 'done' && x.status !== 'cancelled')
}

/* ------------------------------------------------------------------ writes */

const TODO_NUMBER = /^P[0-3]-[1-9]\d{0,14}$/
const TITLE_NUMBER = /^(P[0-3]-[1-9]\d{0,14}) · /

function todoNumber(row) {
  if (TODO_NUMBER.test(row.id)) return row.id
  return TITLE_NUMBER.exec(row.title)?.[1] ?? null
}

function findNumber(db, number) {
  return db.prepare("SELECT id FROM todo WHERE id = ? OR substr(title, 1, length(?) + 3) = ? || ' · ' LIMIT 2")
    .all(number, number, number)
}

export function resolveTodoId(db, key) {
  const exact = db.prepare('SELECT id FROM todo WHERE id = ?').get(key)
  if (!TODO_NUMBER.test(key)) return exact?.id ?? key
  const matches = findNumber(db, key)
  return matches.length === 1 ? matches[0].id : null
}

function nextTodoNumber(db, priority) {
  let max = 0
  for (const existing of db.prepare('SELECT id, title FROM todo').iterate()) {
    const number = todoNumber(existing)
    if (number?.startsWith(`${priority}-`)) max = Math.max(max, Number(number.slice(3)))
  }
  const next = `${priority}-${max + 1}`
  if (!TODO_NUMBER.test(next)) throw new Error('todo_number_exhausted')
  return next
}

function numberedTitle(title, number) {
  return clip(`${number ? `${number} · ` : ''}${title.replace(TITLE_NUMBER, '')}`, MAX_TITLE)
}

export function createTodo(db, input, actor) {
  const title = clip(input.title, MAX_TITLE).trim()
  if (!title.replace(TITLE_NUMBER, '').trim()) return { ok: false, code: 400, error: 'title_required' }
  const at = nowIso()
  const explicit = clip(input.id, 64).trim()
  const priority = pickSet(input.priority, PRIORITIES, 'P2')
  const dedupe = input.dedupe_key ? clip(input.dedupe_key, 200) : null
  // Web, Relay command worker and CLI share this database. Serialize the scan and insert.
  db.exec('BEGIN IMMEDIATE')
  try {
    if (dedupe) {
      const dup = db.prepare('SELECT id, title, version FROM todo WHERE dedupe_key = ?').get(dedupe)
      if (dup) {
        db.exec('ROLLBACK')
        return { ok: true, code: 200, id: dup.id, number: todoNumber(dup), version: dup.version, deduplicated: true }
      }
    }
    if (explicit && (db.prepare('SELECT 1 FROM todo WHERE id = ?').get(explicit) ||
        (TODO_NUMBER.test(explicit) && findNumber(db, explicit).length))) {
      db.exec('ROLLBACK')
      return { ok: false, code: 409, error: 'id_exists' }
    }
    const number = TODO_NUMBER.test(explicit) ? explicit : nextTodoNumber(db, priority)
    const id = explicit || number
    const row = {
      id,
      title: numberedTitle(title, id === number ? null : number),
      detail: clip(input.detail, MAX_DETAIL),
      status: pickSet(input.status, STATUSES, 'todo'),
      priority,
      owner: pickSet(input.owner, OWNERS, 'host'),
      acceptance: clip(input.acceptance, MAX_ACCEPTANCE),
      blocked_reason: input.blocked_reason ? clip(input.blocked_reason, MAX_BLOCKED) : null,
      source: clip(input.source, MAX_SOURCE),
      dedupe_key: dedupe,
      sort_key: Number.isFinite(Number(input.sort_key)) ? Number(input.sort_key) : 0,
      version: 1,
      created_at: at,
      updated_at: at,
      archived_at: null,
      pinned: input.pinned === true ? 1 : 0,
      pinned_at: input.pinned === true ? at : null,
    }
    db.prepare(
      `INSERT INTO todo (id,title,detail,status,priority,owner,acceptance,blocked_reason,source,dedupe_key,sort_key,version,created_at,updated_at,archived_at,pinned,pinned_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.id, row.title, row.detail, row.status, row.priority, row.owner,
      row.acceptance, row.blocked_reason, row.source, row.dedupe_key,
      row.sort_key, row.version, row.created_at, row.updated_at, row.archived_at,
      row.pinned, row.pinned_at,
    )
    audit(db, id, actor, 'create', null, null, row.title, null, 1, at)
    if (input.depends_on) {
      const r = setDependencies(db, id, input.depends_on, actor, at, 1)
      if (!r.ok) {
        db.exec('ROLLBACK')
        return { ok: false, code: 400, error: r.error }
      }
    }
    db.exec('COMMIT')
    return { ok: true, code: 201, id, number, version: 1 }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

const FIELD_MAX = {
  title: MAX_TITLE,
  detail: MAX_DETAIL,
  acceptance: MAX_ACCEPTANCE,
  blocked_reason: MAX_BLOCKED,
  source: MAX_SOURCE,
}

export function updateTodo(db, input, actor) {
  const key = clip(input.id, 64).trim()
  if (!key) return { ok: false, code: 400, error: 'id_required' }
  const id = resolveTodoId(db, key)
  const cur = id ? getTodo(db, id) : null
  if (!cur) return { ok: false, code: 404, error: 'not_found' }

  // 乐观锁：客户端必须带上它读到的 version。
  const expected = Number(input.version)
  if (!Number.isFinite(expected)) return { ok: false, code: 400, error: 'version_required' }
  if (expected !== cur.version) {
    return { ok: false, code: 409, error: 'version_conflict', current: cur.version, latest: cur }
  }

  const patch = {}
  if (input.title !== undefined) {
    const title = clip(input.title, MAX_TITLE).trim()
    if (!title.replace(TITLE_NUMBER, '').trim()) return { ok: false, code: 400, error: 'title_required' }
    const number = todoNumber(cur)
    const v = numberedTitle(title, number === id ? null : number)
    if (v !== cur.title) patch.title = v
  }
  for (const f of ['detail', 'acceptance', 'blocked_reason', 'source']) {
    if (input[f] !== undefined) {
      const v = clip(input[f], FIELD_MAX[f])
      const nv = f === 'blocked_reason' && v === '' ? null : v
      if (nv !== cur[f]) patch[f] = nv
    }
  }
  if (input.status !== undefined) {
    const v = pickSet(input.status, STATUSES, cur.status)
    if (v !== cur.status) {
      patch.status = v
      // 销账证据只在「进入 done」时要求；是否强制由 API 层判断，这里只负责落库。
      if (v === 'done') {
        const evidence = clip(input.done_evidence ?? input.evidence, 2000).trim()
        patch.done_evidence = evidence || cur.done_evidence || null
        patch.done_by = String(actor ?? cur.done_by ?? '')
        patch.done_at = nowIso()
      }
    }
  }
  if (input.priority !== undefined) {
    const v = pickSet(input.priority, PRIORITIES, cur.priority)
    if (v !== cur.priority) patch.priority = v
  }
  if (input.owner !== undefined) {
    const v = pickSet(input.owner, OWNERS, cur.owner)
    if (v !== cur.owner) patch.owner = v
  }
  if (input.archived === true && !cur.archived_at) patch.archived_at = nowIso()
  if (input.archived === false && cur.archived_at) patch.archived_at = null
  if (input.pinned === true && !cur.pinned) {
    patch.pinned = 1
    patch.pinned_at = nowIso()
  }
  if (input.pinned === false && cur.pinned) {
    patch.pinned = 0
    patch.pinned_at = null
  }

  const depChange = input.depends_on !== undefined
  if (!Object.keys(patch).length && !depChange) {
    return { ok: true, code: 200, id, version: cur.version, unchanged: true }
  }

  const at = nowIso()
  const vTo = cur.version + 1
  db.exec('BEGIN')
  try {
    const sets = Object.keys(patch)
    if (sets.length) {
      const sql = `UPDATE todo SET ${sets.map((f) => `${f} = ?`).join(', ')}, updated_at = ?, version = ? WHERE id = ? AND version = ?`
      const info = db.prepare(sql).run(...sets.map((f) => patch[f]), at, vTo, id, expected)
      if (!info.changes) {
        db.exec('ROLLBACK')
        const fresh = getTodo(db, id)
        return { ok: false, code: 409, error: 'version_conflict', current: fresh?.version, latest: fresh }
      }
    } else {
      const info = db.prepare('UPDATE todo SET updated_at = ?, version = ? WHERE id = ? AND version = ?').run(at, vTo, id, expected)
      if (!info.changes) {
        db.exec('ROLLBACK')
        const fresh = getTodo(db, id)
        return { ok: false, code: 409, error: 'version_conflict', current: fresh?.version, latest: fresh }
      }
    }
    for (const [f, v] of Object.entries(patch)) {
      const ev = f === 'status' && v === 'done' ? patch.done_evidence : null
      audit(db, id, actor, 'update', f, cur[f], v, cur.version, vTo, at, ev)
    }
    if (depChange) {
      const r = setDependencies(db, id, input.depends_on, actor, at, vTo)
      if (!r.ok) {
        db.exec('ROLLBACK')
        return { ok: false, code: 400, error: r.error }
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return { ok: true, code: 200, id, version: vTo, todo: getTodo(db, id) }
}

/** 从 Relay kind=task / note 导入：以 source_msg_id 为幂等键。 */
export function importFromRelay(db, msg, actor = 'gpt') {
  const dedupe = `relay:${msg.id}`
  const firstLine = String(msg.body ?? '').split('\n').map((s) => s.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '(无标题)'
  return createTodo(
    db,
    {
      title: clip(firstLine, MAX_TITLE),
      detail: clip(msg.body, MAX_DETAIL),
      priority: 'P1',
      owner: 'host',
      source: `relay:${msg.id}`,
      dedupe_key: dedupe,
    },
    actor,
  )
}

/** Relay → Todo 的桥：列出可导入的 Relay 消息，并标出是否已导入。 */
export function relayCandidates(db, limit = 60) {
  const rows = db
    .prepare(
      `SELECT m.id, m.kind, m.source_principal, m.created_at_server, m.tag,
              substr(replace(m.body, char(10), ' '), 1, 160) AS preview,
              (SELECT t.id FROM todo t WHERE t.dedupe_key = 'relay:' || m.id) AS imported_as
         FROM message m
        WHERE m.kind IN ('task', 'note')
        ORDER BY m.created_at_server DESC
        LIMIT ?`,
    )
    .all(limit)
  return rows
}

/* --------------------------------------------------- 管理面（MCP / 服务端） */

/**
 * 2026-11-20：给 GPT（经 MCP）用的管理面。只走白名单操作，没有任意 SQL。
 * 与 /ui 的区别：这里没有 cookie 会话，actor 由调用方 principal 决定，
 * 供 relay-host 的 /relay/v1/todo/* 使用；浏览器那条路仍走 handleTodo。
 */

const MAX_EVIDENCE = 2000
const MAX_MERGE_NOTE = 1000
const MAX_ARCHIVE_REASON = 400
const ARCHIVE_REASONS = new Set(['duplicate', 'expired', 'superseded', 'invalid', 'merged', 'completed_elsewhere', 'other'])
const OPEN_STATUSES = new Set(['todo', 'in_progress', 'blocked'])
const MERGE_REASONS = new Set(['duplicate', 'expired', 'superseded', 'invalid'])
const BATCH_LIMIT = 100

/** 被依赖阻塞的清单（公开版，供 API 返回 blocked_by）。 */
export function blockingDepsOf(db, id) {
  return blockingDeps(db, id)
}

/** 单条详情：任务本体 + 依赖 + 合并关系 + 最近审计。 */
export function getTodoDetail(db, key) {
  const id = resolveTodoId(db, clip(key, 64).trim())
  if (!id) return { ok: false, code: 404, error: 'not_found' }
  const todo = getTodo(db, id)
  if (!todo) return { ok: false, code: 404, error: 'not_found' }
  const auditRows = db
    .prepare(
      `SELECT seq, at, actor, action, field, old_value, new_value, version_from, version_to, evidence
         FROM todo_audit WHERE todo_id = ? ORDER BY seq DESC LIMIT 100`,
    )
    .all(id)
  const mergedFrom = db
    .prepare('SELECT merged_id, at, actor, note FROM todo_merge WHERE target_id = ? ORDER BY at')
    .all(id)
  const mergedInto = db.prepare('SELECT target_id, at, actor, note FROM todo_merge WHERE merged_id = ?').get(id) ?? null
  return {
    ok: true,
    code: 200,
    todo: { ...todo, archived: Boolean(todo.archived_at), blocked_by: blockingDeps(db, id) },
    merged_into: mergedInto,
    merged_from: mergedFrom,
    audit: auditRows,
  }
}

/**
 * 合并重复任务：被合并方只做逻辑归档，ID、标题、来源全部保留。
 * 合并关系进 todo_merge；指向被合并方的依赖改指目标，避免归档后永久阻塞。
 */
export function mergeTodos(db, input, actor) {
  const targetKey = clip(input.target_id, 64).trim()
  const targetId = targetKey ? resolveTodoId(db, targetKey) : null
  const target = targetId ? getTodo(db, targetId) : null
  if (!targetId || !target) return { ok: false, code: 400, error: 'target_not_found' }
  if (target.archived_at) return { ok: false, code: 409, error: 'target_archived', target_id: targetId }
  const rawSources = Array.isArray(input.source_ids)
    ? input.source_ids
    : input.source_id !== undefined
      ? [input.source_id]
      : []
  const keys = [...new Set(rawSources.map((x) => clip(x, 64).trim()).filter(Boolean))]
  if (!keys.length) return { ok: false, code: 400, error: 'source_ids_required' }
  const note = clip(input.note, MAX_MERGE_NOTE)
  const expected = input.expected_versions && typeof input.expected_versions === 'object' ? input.expected_versions : {}
  const at = nowIso()
  const merged = []
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const key of keys) {
      const sid = resolveTodoId(db, key)
      if (!sid) {
        merged.push({ id: key, ok: false, error: 'source_not_found' })
        continue
      }
      if (sid === targetId) {
        merged.push({ id: sid, ok: false, error: 'cannot_merge_into_self' })
        continue
      }
      const src = getTodo(db, sid)
      const exp = Number(expected[sid] ?? expected[key])
      if (Number.isFinite(exp) && exp !== src.version) {
        merged.push({ id: sid, ok: false, error: 'version_conflict', current: src.version })
        continue
      }
      if (src.archived_at && src.merged_into === targetId) {
        merged.push({ id: sid, ok: true, unchanged: true, target_id: targetId })
        continue
      }
      if (src.archived_at) {
        merged.push({ id: sid, ok: false, error: 'source_archived', merged_into: src.merged_into ?? null })
        continue
      }
      // 指向被合并方的依赖改指目标；会成环或已存在的直接去掉，不留下悬空边。
      const inbound = db.prepare('SELECT todo_id FROM todo_dependency WHERE depends_on = ?').all(sid)
      let repointed = 0
      for (const row of inbound) {
        if (row.todo_id === targetId) {
          db.prepare('DELETE FROM todo_dependency WHERE todo_id = ? AND depends_on = ?').run(targetId, sid)
          continue
        }
        const exists = db.prepare('SELECT 1 FROM todo_dependency WHERE todo_id = ? AND depends_on = ?').get(row.todo_id, targetId)
        if (exists || wouldCycle(db, row.todo_id, targetId)) {
          db.prepare('DELETE FROM todo_dependency WHERE todo_id = ? AND depends_on = ?').run(row.todo_id, sid)
          continue
        }
        db.prepare('UPDATE todo_dependency SET depends_on = ? WHERE todo_id = ? AND depends_on = ?').run(targetId, row.todo_id, sid)
        repointed++
      }
      db.prepare('DELETE FROM todo_dependency WHERE todo_id = ?').run(sid)
      const vTo = src.version + 1
      const info = db
        .prepare('UPDATE todo SET archived_at = ?, merged_into = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?')
        .run(at, targetId, vTo, at, sid, src.version)
      if (!info.changes) {
        merged.push({ id: sid, ok: false, error: 'version_conflict', current: getTodo(db, sid)?.version })
        continue
      }
      db.prepare(
        `INSERT INTO todo_merge (merged_id, target_id, at, actor, note) VALUES (?,?,?,?,?)
         ON CONFLICT(merged_id) DO UPDATE SET target_id = excluded.target_id, at = excluded.at,
           actor = excluded.actor, note = excluded.note`,
      ).run(sid, targetId, at, actor, note)
      audit(db, sid, actor, 'merge', 'merged_into', null, targetId, src.version, vTo, at, note || null)
      merged.push({ id: sid, ok: true, target_id: targetId, version: vTo, dependencies_repointed: repointed })
    }
    const fresh = getTodo(db, targetId)
    let targetVersion = fresh.version
    const okIds = merged.filter((m) => m.ok && !m.unchanged).map((m) => m.id)
    if (okIds.length) {
      targetVersion = fresh.version + 1
      db.prepare('UPDATE todo SET version = ?, updated_at = ? WHERE id = ? AND version = ?').run(targetVersion, at, targetId, fresh.version)
      audit(db, targetId, actor, 'merge_absorb', 'merged_ids', null, okIds.join(','), fresh.version, targetVersion, at, note || null)
    }
    db.exec('COMMIT')
    return { ok: true, code: 200, target_id: targetId, target_version: targetVersion, merged }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

/**
 * 归档（软删除）：只写 archived_at / archive_reason，不删行。
 * 未结束的任务不能只凭一句「清看板」归档，必须给出 duplicate/expired/superseded/invalid 之一。
 */
export function archiveTodos(db, input, actor) {
  const rawIds = Array.isArray(input.ids) ? input.ids : input.id !== undefined ? [input.id] : []
  const keys = [...new Set(rawIds.map((x) => clip(x, 64).trim()).filter(Boolean))]
  if (!keys.length) return { ok: false, code: 400, error: 'ids_required' }
  const reason = String(input.reason ?? '').trim().toLowerCase()
  if (!reason) return { ok: false, code: 400, error: 'archive_reason_required', allowed: [...ARCHIVE_REASONS] }
  if (!ARCHIVE_REASONS.has(reason)) {
    return { ok: false, code: 400, error: 'archive_reason_invalid', allowed: [...ARCHIVE_REASONS] }
  }
  const note = clip(input.note, MAX_MERGE_NOTE)
  const expected = input.expected_versions && typeof input.expected_versions === 'object' ? input.expected_versions : {}
  const at = nowIso()
  const archived = []
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const key of keys) {
      const id = resolveTodoId(db, key)
      const cur = id ? getTodo(db, id) : null
      if (!cur) {
        archived.push({ id: key, ok: false, error: 'not_found' })
        continue
      }
      const exp = Number(expected[id] ?? expected[key])
      if (Number.isFinite(exp) && exp !== cur.version) {
        archived.push({ id, ok: false, error: 'version_conflict', current: cur.version })
        continue
      }
      if (cur.archived_at) {
        archived.push({ id, ok: true, unchanged: true })
        continue
      }
      if (OPEN_STATUSES.has(cur.status) && !MERGE_REASONS.has(reason)) {
        archived.push({ id, ok: false, error: 'archive_open_task_requires_reason', current: cur.status })
        continue
      }
      const vTo = cur.version + 1
      const info = db
        .prepare('UPDATE todo SET archived_at = ?, archive_reason = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?')
        .run(at, clip(`${reason}${note ? ' · ' + note : ''}`, MAX_ARCHIVE_REASON), vTo, at, id, cur.version)
      if (!info.changes) {
        archived.push({ id, ok: false, error: 'version_conflict', current: getTodo(db, id)?.version })
        continue
      }
      audit(db, id, actor, 'archive', 'archived_at', null, at, cur.version, vTo, at, note || reason)
      archived.push({ id, ok: true, version: vTo, reason })
    }
    db.exec('COMMIT')
    return { ok: true, code: 200, archived }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

function applyOp(db, op, actor) {
  const kind = String(op?.op ?? '').trim()
  if (kind === 'update') return updateTodo(db, op, actor)
  if (kind === 'merge') return mergeTodos(db, op, actor)
  if (kind === 'archive') return archiveTodos(db, op, actor)
  return { ok: false, code: 400, error: 'unknown_op', allowed: ['update', 'merge', 'archive'] }
}

/** 批量：逐条独立执行、逐条返回，一条失败不拖垮其余。 */
export function batchTodos(db, input, actor) {
  const ops = Array.isArray(input.ops) ? input.ops.slice(0, BATCH_LIMIT) : []
  if (!ops.length) return { ok: false, code: 400, error: 'ops_required' }
  const results = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] && typeof ops[i] === 'object' ? ops[i] : {}
    let out
    try {
      out = applyOp(db, op, actor)
    } catch (e) {
      out = { ok: false, code: 500, error: 'internal', detail: String(e?.message ?? e).slice(0, 200) }
    }
    results.push({ index: i, op: String(op.op ?? ''), ...out })
  }
  const failed = results.filter((r) => !r.ok).length
  return { ok: true, code: 200, results, ok_count: results.length - failed, failed_count: failed }
}

/* 幂等：同一个 actor 用同一个 key 重放，不再执行第二次。 */
export function idempotencyLookup(db, actor, key) {
  const k = clip(key, 200).trim()
  if (!k) return null
  const row = db.prepare('SELECT response FROM todo_idempotency WHERE actor = ? AND key = ?').get(actor, k)
  if (!row) return null
  try {
    return JSON.parse(row.response)
  } catch {
    return null
  }
}

export function idempotencyStore(db, actor, key, response) {
  const k = clip(key, 200).trim()
  if (!k) return
  db.prepare('INSERT INTO todo_idempotency (actor, key, at, response) VALUES (?,?,?,?) ON CONFLICT(actor, key) DO NOTHING')
    .run(actor, k, nowIso(), JSON.stringify(response))
}

/* -------------------------------------------------------------------- CSRF */

/**
 * 写接口同源校验。现有 relay-ui 只有 SameSite=Lax cookie，没有 token，
 * 这里补一层服务端强制：Origin（或 Referer）必须落在本服务，缺失则拒绝。
 * 允许 127.0.0.1 / localhost 及其端口，以及反向代理转发的同 host。
 */
export function sameOrigin(req) {
  const host = String(req.headers.host ?? '')
  const origin = req.headers.origin
  const referer = req.headers.referer
  const src = origin || referer
  if (!src) return false
  try {
    const u = new URL(src)
    return u.host === host
  } catch {
    return false
  }
}

/* --------------------------------------------------------------------- page */

const STATUS_CLS = {
  todo: 'st-todo',
  in_progress: 'st-prog',
  blocked: 'st-blk',
  done: 'st-done',
  cancelled: 'st-cancel',
}

/**
 * Todo 面板样式。刻意只用宿主已有的 CSS 变量（--card/--line/--fg/--dim/--accent…），
 * 这样嵌进 Relay 留言板时跟随同一套浅/深色主题，不需要第二套调色。
 * 所有选择器都以 #sheet-todo 或 .td- 开头，避免污染消息页样式。
 */
export const todoPanelCss = `
#sheet-todo{display:none;padding:10px 12px 90px;--p0:#c62828;--p1:#b06400;--p2:#6b7280}
@media(prefers-color-scheme:dark){#sheet-todo{--p0:#f06a63;--p1:#e0a33a;--p2:#9c93a8}}
#sheet-todo.on{display:block}
.td-views{display:flex;gap:0;margin-bottom:10px;border:1px solid var(--line);border-radius:9px;overflow:hidden;width:fit-content;max-width:100%}
.td-vw{background:var(--card);color:var(--dim);border:0;border-right:1px solid var(--line);padding:5px 14px;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.td-vw:last-child{border-right:0}
.td-vw.on{background:var(--accent);color:#fff;font-weight:600}
.td-vw .n{font-size:11px;opacity:.75;margin-left:4px;font-variant-numeric:tabular-nums}
.td-bar{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:9px}
.td-bar select{border:1px solid var(--line);border-radius:8px;padding:4px 7px;background:var(--card);color:var(--fg);font:inherit;font-size:13px}
.td-bar .sp{margin-left:auto}
.td-btn{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:5px 11px;font:inherit;font-size:13px;cursor:pointer}
.td-btn.p{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.td-wrap{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:10px;align-items:start}
@media(max-width:660px){.td-wrap{grid-template-columns:1fr}}
/* 格子等高：标题、摘要各固定两行高度，缺内容也用空行占位；左栏优先级色条与
   顶栏色线让 P0/P1 在整片看板里一眼能分出来，而不是只在脚标里放个小字。 */
.td-item{position:relative;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:11px 13px 10px 15px;cursor:pointer;transition:border-color .12s,transform .12s;min-height:148px;overflow:hidden}
.td-item::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--line)}
.td-item.p-p0::before{background:var(--p0)}
.td-item.p-p1::before{background:var(--p1)}
.td-item.p-p2::before{background:var(--p2)}
.td-item.p-p0{border-color:color-mix(in srgb,var(--p0) 45%,var(--line))}
.td-item:hover{border-color:var(--accent);transform:translateY(-1px)}
.td-item.arch{opacity:.6}
.td-item.pin{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.td-pin{background:transparent;border:0;color:var(--dim);cursor:pointer;font-size:14px;padding:0 2px;line-height:1;font-family:inherit}
.td-pin.on{color:var(--accent)}
.td-item.blkd{border-left-color:var(--bad)}
.td-item.done{border-left-color:var(--ok)}
.td-item.prog{border-left-color:var(--accent)}
.td-hd{display:flex;gap:7px;align-items:center;flex-wrap:nowrap;font-size:11px;color:var(--dim);overflow:hidden}
.td-id{font-variant-numeric:tabular-nums;font-weight:600;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.td-name{font-size:14px;font-weight:600;margin:5px 0 4px;color:var(--fg);line-height:1.35;height:2.7em;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.td-desc{font-size:12.5px;color:var(--dim);line-height:1.45;height:2.9em;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.td-desc.none{visibility:hidden}
.td-foot{display:flex;gap:5px;align-items:center;margin-top:auto;padding-top:8px;font-size:11px;color:var(--dim);white-space:nowrap;min-width:0}
.td-foot .tag{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.td-foot .tag:first-child{flex:0 0 auto}
.td-foot .who2{margin-left:auto;flex:0 0 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46%}
/* 详情视图 */
.td-view-body{font-size:13.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word;color:var(--fg)}
.td-sec{margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}
.td-sec h4{margin:0 0 5px;font-size:11px;font-weight:600;color:var(--dim);letter-spacing:.06em;text-transform:uppercase}
.td-sec .v{font-size:13px;white-space:pre-wrap;word-break:break-word;color:var(--fg)}
.td-sec .v.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dim)}
.td-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:7px}
.td-t{font-size:11px;padding:1px 7px;border-radius:6px;border:1px solid var(--line);color:var(--dim)}
.td-t.st-todo{color:var(--dim)}
.td-t.st-prog{color:var(--accent);border-color:currentColor}
.td-t.st-blk{color:var(--bad);border-color:currentColor}
.td-t.st-done{color:var(--ok);border-color:currentColor}
.td-t.st-cancel{color:var(--dim);text-decoration:line-through}
/* 优先级：P0 实心红、P1 实心橙，P2 只留细边。格子里的色条和这里读同一组变量。 */
.td-t.P0{color:#fff;background:var(--p0);border-color:var(--p0);font-weight:700}
.td-t.P1{color:#fff;background:var(--p1);border-color:var(--p1);font-weight:700}
.td-t.P2{color:var(--p2);border-color:color-mix(in srgb,var(--p2) 40%,transparent);font-weight:600}
.td-t.st-blk.P0,.td-t.st-blk.P1{margin-right:2px}

/* 分页条 */
.td-pager{display:flex;gap:8px;align-items:center;justify-content:center;flex-wrap:wrap;margin:14px 0 4px;font-size:12px;color:var(--dim)}
.td-pager button{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;min-width:34px}
.td-pager button:disabled{opacity:.4;cursor:default}
.td-pager .cur{color:var(--fg);font-weight:600;font-variant-numeric:tabular-nums}
.td-pager select{border:1px solid var(--line);border-radius:8px;padding:3px 6px;background:var(--card);color:var(--fg);font:inherit;font-size:12px}
.td-pager .jump{width:52px;border:1px solid var(--line);border-radius:8px;padding:3px 6px;background:var(--card);color:var(--fg);font:inherit;font-size:12px;text-align:center}
.td-pager.hide{display:none}
.td-dep{color:var(--warn)}
.td-blk{color:var(--bad)}
.td-edit{border:1px solid var(--line);background:transparent;color:var(--accent);border-radius:8px;padding:3px 9px;font:inherit;font-size:12px;cursor:pointer;margin-left:auto}
.td-mask{position:fixed;inset:0;background:#0007;display:none;align-items:center;justify-content:center;z-index:30;padding:14px}
.td-mask.on{display:flex}
.td-card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;width:min(620px,100%);max-height:86vh;overflow:auto}
.td-card h2{margin:0 0 4px;font-size:15px;color:var(--fg)}
.td-card label{display:block;margin:10px 0 4px;font-size:12px;color:var(--dim)}
.td-card input,.td-card textarea,.td-card select{width:100%;border:1px solid var(--line);border-radius:9px;padding:8px 10px;background:var(--bg);color:var(--fg);font:inherit;font-size:14px}
.td-card textarea{min-height:64px;resize:vertical}
.td-row3{display:flex;gap:8px}.td-row3>*{flex:1}
.td-acts{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
.td-rc{max-height:46vh;overflow:auto;border:1px solid var(--line);border-radius:10px}
.td-ri{display:flex;gap:9px;padding:8px 10px;border-bottom:1px solid var(--line);align-items:flex-start;font-size:13px}
.td-ri:last-child{border-bottom:0}
.td-ri.dim{opacity:.5}
.td-ri .tx{flex:1;min-width:0}
.td-ri .pp{color:var(--dim);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.td-imp{color:var(--ok)}
`

/** 面板骨架（不含脚本）。relay-ui 把它和 todoPanelScript 一起嵌进留言板。 */
export const todoPanelBody = `
<div id="sheet-todo">
  <div class="td-views" id="td-views">
    <button class="td-vw on" data-view="active">进行中<span class="n" id="td-n-active"></span></button>
    <button class="td-vw" data-view="done">已完成<span class="n" id="td-n-done"></span></button>
    <button class="td-vw" data-view="trash">回收站<span class="n" id="td-n-trash"></span></button>
    <button class="td-vw" data-view="all">全部</button>
  </div>
  <div class="td-bar">
    <select id="td-f-status"><option value="">全部状态</option></select>
    <select id="td-f-priority"><option value="">全部优先级</option></select>
    <select id="td-f-owner"><option value="">全部负责人</option></select>
    <span class="sp"></span>
    <button class="td-btn" id="td-btn-relay">从 Relay 导入</button>
    <button class="td-btn p" id="td-btn-new">新建任务</button>
  </div>
  <div class="td-wrap" id="td-list"><div class="empty">加载中…</div></div>
  <div class="td-pager" id="td-pager">
    <button id="td-pg-first" title="第一页">⏮</button>
    <button id="td-pg-prev">上一页</button>
    <span class="cur"><span id="td-pg-cur">1</span> / <span id="td-pg-total">1</span></span>
    <button id="td-pg-next">下一页</button>
    <button id="td-pg-last" title="最后一页">⏭</button>
    <span id="td-pg-info"></span>
    <select id="td-pg-size" title="每页显示多少条">
      <option value="8">8 / 页</option>
      <option value="12" selected>12 / 页</option>
      <option value="24">24 / 页</option>
      <option value="0">全部</option>
    </select>
    <input class="jump" id="td-pg-jump" inputmode="numeric" placeholder="跳页" title="输入页码后回车">
  </div>
</div>

<div class="td-mask" id="td-view"><div class="td-card">
  <div class="td-hd" style="margin-bottom:6px"><span class="td-id" id="td-v-id"></span>
    <span id="td-v-meta"></span></div>
  <h2 id="td-v-title" style="margin:0 0 8px;line-height:1.35"></h2>
  <div class="td-tags" id="td-v-tags" style="margin:0 0 10px"></div>
  <div class="td-view-body" id="td-v-detail"></div>
  <div class="td-sec" id="td-v-acc-wrap"><h4>验收标准</h4><div class="v" id="td-v-acc"></div></div>
  <div class="td-sec" id="td-v-blk-wrap"><h4>阻断原因</h4><div class="v" id="td-v-blk"></div></div>
  <div class="td-sec" id="td-v-dep-wrap"><h4>依赖</h4><div class="v mono" id="td-v-dep"></div></div>
  <div class="td-sec" id="td-v-src-wrap"><h4>来源</h4><div class="v mono" id="td-v-src"></div></div>
  <div class="td-acts">
    <button class="td-btn" id="td-v-bin">收回</button>
    <button class="td-btn" id="td-v-restore" style="display:none">还原</button>
    <button class="td-btn" id="td-v-close">关闭</button>
    <button class="td-btn p" id="td-v-edit">编辑</button></div>
</div></div>

<div class="td-mask" id="td-editor"><div class="td-card">
  <h2 id="td-ed-title">新建任务</h2>
  <div style="font-size:12px;color:var(--dim)" id="td-ed-meta"></div>
  <label>ID（留空自动生成）</label><input id="td-ed-id">
  <label>标题</label><input id="td-ed-name">
  <div class="td-row3">
    <div><label>状态</label><select id="td-ed-status"></select></div>
    <div><label>优先级</label><select id="td-ed-priority"></select></div>
    <div><label>负责人</label><select id="td-ed-owner"></select></div>
  </div>
  <label>详细说明</label><textarea id="td-ed-detail"></textarea>
  <label>验收标准</label><textarea id="td-ed-acceptance"></textarea>
  <label>阻断原因</label><textarea id="td-ed-blocked"></textarea>
  <label>来源（Issue / PR / Commit / Relay message）</label><input id="td-ed-source">
  <label>前置依赖（ID，逗号分隔）</label><input id="td-ed-deps">
  <div class="td-acts"><button class="td-btn" id="td-ed-cancel">取消</button>
    <button class="td-btn p" id="td-ed-save">保存</button></div>
</div></div>

<div class="td-mask" id="td-relay"><div class="td-card">
  <h2>从 Relay 导入</h2>
  <div style="font-size:12px;color:var(--dim)">勾选要转成任务的 Relay 消息。已导入的会标出来，重复点不会产生副本。</div>
  <label style="display:flex;align-items:center;gap:6px;margin:10px 0">
    <input type="checkbox" id="td-rc-only" checked style="width:auto;margin:0">只看未导入</label>
  <div class="td-rc" id="td-rc-list"></div>
  <div class="td-acts"><button class="td-btn" id="td-rc-cancel">取消</button>
    <button class="td-btn p" id="td-rc-go">导入选中</button></div>
</div></div>
`

/** 面板脚本。变量一律带 td 前缀，避免和留言板自己的 filter/data/esc 撞名。 */
export const todoPanelScript = `
const tdS=__STATUSES__,tdP=__PRIORITIES__,tdO=__OWNERS__;
let tdData=[],tdEdit=null,tdLoaded=false,tdView='active',tdCounts={};
let tdPage=1,tdPageSize=12;
const tdEl=s=>document.getElementById(s);
/* 转义、状态映射、分页与单张卡片的 HTML 都由服务端注入同一份实现；
   单测 import 的也是它，测的和跑的不可能漂成两段。 */
__HELPERS__

function tdFlash(t,k){
  let e=document.getElementById('td-flash');
  if(!e){e=document.createElement('div');e.id='td-flash';
    e.style.cssText='position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:40;padding:8px 14px;border-radius:9px;font-size:13px';
    document.body.appendChild(e);}
  e.textContent=t;
  e.style.background=k==='err'?'#c0392b':'#2f8f5b';e.style.color='#fff';e.style.display='block';
  clearTimeout(tdFlash._t);tdFlash._t=setTimeout(()=>{e.style.display='none'},3600);
}

for(const s of tdS){for(const id of ['td-f-status','td-ed-status']){
  const o=document.createElement('option');o.value=s;o.textContent=s;tdEl(id).appendChild(o)}}
for(const p of tdP){for(const id of ['td-f-priority','td-ed-priority']){
  const o=document.createElement('option');o.value=p;o.textContent=p;tdEl(id).appendChild(o)}}
for(const w of tdO){for(const id of ['td-f-owner','td-ed-owner']){
  const o=document.createElement('option');o.value=w;o.textContent=w;tdEl(id).appendChild(o)}}

async function tdApi(path,opt){
  const r=await fetch(path,Object.assign({credentials:'same-origin'},opt||{}));
  const j=await r.json().catch(()=>({error:'bad_json'}));
  if(!r.ok)throw Object.assign(new Error(j.error||('http '+r.status)),{payload:j,status:r.status});
  return j;
}

function tdRender(){
  const box=tdEl('td-list');
  if(!tdData.length){box.innerHTML='<div class="empty">没有符合条件的任务</div>';tdPager();return}
  tdPage=tdClampPage(tdPage,tdPages(tdData.length,tdPageSize));
  const shown=tdSlice(tdData,tdPage,tdPageSize);
  box.innerHTML='';
  for(const t of shown){
    const el=document.createElement('div');
    el.innerHTML=cardHtml(t);
    const card=el.firstElementChild;
    card.onclick=e=>{
      if(e.target.closest('.td-pin')){e.stopPropagation();tdTogglePin(t);return}
      tdOpenView(t.id);
    };
    box.appendChild(card);
  }
  tdPager();
}

/** 分页条状态。只有一页且条目没超出时整条隐藏，省一行高度。 */
function tdPager(){
  const bar=tdEl('td-pager');
  if(!bar)return;
  const total=tdData.length,pages=tdPages(total,tdPageSize),p=tdClampPage(tdPage,pages);
  const need=tdPageSize>0&&pages>1;
  bar.classList.toggle('hide',!need);
  tdEl('td-pg-cur').textContent=p;
  tdEl('td-pg-total').textContent=pages;
  const from=tdPageSize?Math.min((p-1)*tdPageSize+1,total):(total?1:0);
  const to=tdPageSize?Math.min(p*tdPageSize,total):total;
  tdEl('td-pg-info').textContent=total+' 条';
  tdEl('td-pg-info').title='当前显示 '+from+'–'+to+' / '+total;
  tdEl('td-pg-first').disabled=tdEl('td-pg-prev').disabled=p<=1;
  tdEl('td-pg-next').disabled=tdEl('td-pg-last').disabled=p>=pages;
}
function tdGoPage(p){
  const pages=tdPages(tdData.length,tdPageSize);
  tdPage=tdClampPage(p,pages);
  tdRender();
  const bar=tdEl('td-pager');
  if(bar&&bar.scrollIntoView)bar.scrollIntoView({block:'nearest'});
}
tdEl('td-pg-first').onclick=()=>tdGoPage(1);
tdEl('td-pg-prev').onclick=()=>tdGoPage(tdPage-1);
tdEl('td-pg-next').onclick=()=>tdGoPage(tdPage+1);
tdEl('td-pg-last').onclick=()=>tdGoPage(tdPages(tdData.length,tdPageSize));
tdEl('td-pg-size').onchange=e=>{
  tdPageSize=Number(e.target.value)||0;
  tdPage=1;
  tdRender();
};
tdEl('td-pg-jump').onkeydown=e=>{
  if(e.key!=='Enter')return;
  const v=Number(e.target.value);
  if(v>=1){tdGoPage(v);e.target.value=''}
};

function tdFilters(){
  const q=new URLSearchParams();
  for(const [id,k] of [['td-f-status','status'],['td-f-priority','priority'],['td-f-owner','owner']]){
    const v=tdEl(id).value;if(v)q.set(k,v)}
  return q;
}

async function tdLoad(){
  const q=tdFilters();q.set('view',tdView);
  try{
    const j=await tdApi('/ui/todo/list?'+q);
    tdData=j.todos;
    // 刷新后尽量停在原来那页；条数变少时 tdRender 会把页码夹回最后一页。
    tdRender();
  }catch(e){tdEl('td-list').innerHTML='<div class="empty">读取失败：'+tdEsc(e.message)+'</div>'}
  tdRefreshCounts();
}

/** 三个箱子的计数：各自不带状态筛选数一次，只更新标签上的数字。 */
async function tdRefreshCounts(){
  for(const v of ['active','done','trash']){
    try{
      const q=tdFilters();q.delete('status');q.set('view',v);
      const j=await tdApi('/ui/todo/list?'+q);
      const n=tdEl('td-n-'+v);
      if(n)n.textContent=j.todos.length||'';
    }catch(e){/* 计数失败不影响列表 */}
  }
}

let tdViewId=null;

/** 置顶/取消置顶。走 update 接口，带 version 做乐观锁。 */
async function tdTogglePin(t){
  try{
    await tdApi('/ui/todo/update',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:t.id,version:t.version,pinned:!t.pinned})});
    await tdLoad();
  }catch(e){tdFlash(e.status===409?'版本冲突，已刷新':'操作失败：'+e.message,'err');await tdLoad()}
}
function tdSec(id,show,val){
  const w=tdEl(id+'-wrap');
  if(!show){w.style.display='none';return}
  w.style.display='';tdEl(id).textContent=val;
}

/** 点卡片先看详情，不直接进编辑；编辑按钮在详情里。 */
function tdOpenView(id){
  const t=tdData.find(x=>x.id===id);
  if(!t)return;
  tdViewId=id;
  tdEl('td-v-id').textContent=t.id;
  tdEl('td-v-meta').textContent='更新 '+(t.updated_at||'').slice(0,16).replace('T',' ')+
    ' · 版本 '+t.version+(t.archived_at?' · 已归档':'');
  tdEl('td-v-title').textContent=t.title;
  tdEl('td-v-tags').innerHTML=
    '<span class="td-t '+tdStatusCls(t.status)+'">'+tdEsc(t.status)+'</span>'+
    '<span class="td-t '+tdEsc(t.priority)+'">'+tdEsc(t.priority)+'</span>'+
    '<span class="td-t">'+tdEsc(t.owner)+'</span>';

  const d=String(t.detail||'').trim();
  const body=tdEl('td-v-detail');
  if(d){body.textContent=d;body.style.display=''}else{body.style.display='none'}

  tdSec('td-v-acc',!!String(t.acceptance||'').trim(),t.acceptance);
  tdSec('td-v-blk',!!String(t.blocked_reason||'').trim()||!!(t.blocked_by&&t.blocked_by.length),
    String(t.blocked_reason||'').trim()+(t.blocked_by&&t.blocked_by.length?'（前置未完成：'+t.blocked_by.map(x=>x.id).join(', ')+'）':'')||'-');
  const dep=(t.depends_on||[]);
  tdSec('td-v-dep',dep.length>0,dep.join(', '));
  tdSec('td-v-src',!!String(t.source||'').trim(),t.source);

  const inTrash=!!t.archived_at;
  tdEl('td-v-bin').style.display=inTrash?'none':'';
  tdEl('td-v-restore').style.display=inTrash?'':'none';
  tdEl('td-view').classList.add('on');
}
tdEl('td-v-close').onclick=()=>tdEl('td-view').classList.remove('on');
tdEl('td-view').onclick=e=>{if(e.target.id==='td-view')tdEl('td-view').classList.remove('on')};
/** 收回 = 进回收站（archived_at）。已完成箱里的项同样可收回。 */
async function tdSetArchived(t,on){
  try{
    await tdApi('/ui/todo/update',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:t.id,version:t.version,archived:on})});
    tdEl('td-view').classList.remove('on');
    tdFlash(on?'已收回回收站':'已还原','ok');
    await tdLoad();
  }catch(e){tdFlash(e.status===409?'版本冲突，已刷新':'操作失败：'+e.message,'err');await tdLoad()}
}

tdEl('td-v-bin').onclick=()=>{
  const t=tdData.find(x=>x.id===tdViewId);
  if(t)tdSetArchived(t,true);
};
tdEl('td-v-restore').onclick=()=>{
  const t=tdData.find(x=>x.id===tdViewId);
  if(t)tdSetArchived(t,false);
};
tdEl('td-v-edit').onclick=()=>{
  tdEl('td-view').classList.remove('on');
  tdOpenEditor(tdViewId);
};

function tdOpenEditor(id){
  tdEdit=id?tdData.find(x=>x.id===id):null;
  tdEl('td-ed-title').textContent=tdEdit?'编辑任务':'新建任务';
  tdEl('td-ed-meta').textContent=tdEdit?('版本 '+tdEdit.version+' · 创建 '+(tdEdit.created_at||'').slice(0,16).replace('T',' ')):'';
  tdEl('td-ed-id').value=tdEdit?tdEdit.id:'';tdEl('td-ed-id').disabled=!!tdEdit;
  tdEl('td-ed-name').value=tdEdit?tdEdit.title:'';
  tdEl('td-ed-status').value=tdEdit?tdEdit.status:'todo';
  tdEl('td-ed-priority').value=tdEdit?tdEdit.priority:'P2';
  tdEl('td-ed-owner').value=tdEdit?tdEdit.owner:'host';
  tdEl('td-ed-detail').value=tdEdit?(tdEdit.detail||''):'';
  tdEl('td-ed-acceptance').value=tdEdit?(tdEdit.acceptance||''):'';
  tdEl('td-ed-blocked').value=tdEdit?(tdEdit.blocked_reason||''):'';
  tdEl('td-ed-source').value=tdEdit?(tdEdit.source||''):'';
  tdEl('td-ed-deps').value=tdEdit?(tdEdit.depends_on||[]).join(', '):'';
  tdEl('td-editor').classList.add('on');
}

tdEl('td-ed-cancel').onclick=()=>tdEl('td-editor').classList.remove('on');
tdEl('td-editor').onclick=e=>{if(e.target.id==='td-editor')tdEl('td-editor').classList.remove('on')};
tdEl('td-btn-new').onclick=()=>tdOpenEditor(null);
tdEl('td-ed-save').onclick=async()=>{
  const body={
    title:tdEl('td-ed-name').value,status:tdEl('td-ed-status').value,
    priority:tdEl('td-ed-priority').value,owner:tdEl('td-ed-owner').value,
    detail:tdEl('td-ed-detail').value,acceptance:tdEl('td-ed-acceptance').value,
    blocked_reason:tdEl('td-ed-blocked').value,source:tdEl('td-ed-source').value,
    depends_on:tdEl('td-ed-deps').value.split(',').map(x=>x.trim()).filter(Boolean)
  };
  try{
    if(tdEdit){
      body.id=tdEdit.id;body.version=tdEdit.version;
      await tdApi('/ui/todo/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      tdFlash('已保存','ok');
    }else{
      body.id=tdEl('td-ed-id').value.trim();
      await tdApi('/ui/todo/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      tdFlash('已创建','ok');
    }
    tdEl('td-editor').classList.remove('on');await tdLoad();
  }catch(e){
    if(e.status===409){
      tdFlash('版本冲突：别人先改过，已刷新最新内容','err');
      await tdLoad();
      const f=tdData.find(x=>x.id===(tdEdit&&tdEdit.id));
      if(f)tdOpenEditor(f.id);
    }else tdFlash(String(e.message),'err');
  }
};

async function tdOpenRelay(){
  const only=tdEl('td-rc-only').checked?'?filter=pending':'';
  const box=tdEl('td-rc-list');box.textContent='正在读取…';
  tdEl('td-relay').classList.add('on');
  try{
    const j=await tdApi('/ui/todo/relay-candidates'+only);
    if(!j.messages.length){box.innerHTML='<div class="td-ri"><span style="color:var(--dim)">没有可导入的消息</span></div>';return}
    box.innerHTML='';
    for(const m of j.messages){
      const row=document.createElement('label');
      row.className='td-ri'+(m.imported_as?' dim':'');
      const cb=document.createElement('input');
      cb.type='checkbox';cb.value=m.id;cb.disabled=!!m.imported_as;cb.style.margin='3px 0 0';
      const tx=document.createElement('div');tx.className='tx';
      tx.innerHTML='<div style="font-size:12px;color:var(--dim)">'+tdEsc(m.kind)+' · '+tdEsc(m.source_principal)+
        ' · '+tdEsc((m.created_at_server||'').slice(5,16).replace('T',' '))+
        (m.imported_as?' <span class="td-imp">已导入 → '+tdEsc(m.imported_as)+'</span>':'')+'</div>'+
        '<div class="pp">'+tdEsc(m.preview)+'</div>';
      row.appendChild(cb);row.appendChild(tx);box.appendChild(row);
    }
  }catch(e){box.innerHTML='<div class="td-ri"><span style="color:var(--dim)">读取失败：'+tdEsc(e.message)+'</span></div>'}
}
tdEl('td-btn-relay').onclick=tdOpenRelay;
tdEl('td-rc-only').onchange=tdOpenRelay;
tdEl('td-rc-cancel').onclick=()=>tdEl('td-relay').classList.remove('on');
tdEl('td-relay').onclick=e=>{if(e.target.id==='td-relay')tdEl('td-relay').classList.remove('on')};
tdEl('td-rc-go').onclick=async()=>{
  const ids=[...document.querySelectorAll('#td-rc-list input:checked')].map(x=>x.value);
  if(!ids.length){tdFlash('先勾选要导入的消息','err');return}
  try{
    const j=await tdApi('/ui/todo/import-relay',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
    const okj=j.results.filter(r=>r.ok).length;
    tdFlash('已导入 '+okj+' 条'+(j.results.some(r=>r.deduplicated)?'（含重复跳过）':''),'ok');
    tdEl('td-relay').classList.remove('on');await tdLoad();
  }catch(e){tdFlash(String(e.message),'err')}
};

document.querySelectorAll('.td-vw').forEach(b=>{
  b.onclick=()=>{
    tdView=b.dataset.view;
    document.querySelectorAll('.td-vw').forEach(x=>x.classList.toggle('on',x===b));
    tdPage=1;
    tdLoad();
  };
});
for(const id of ['td-f-status','td-f-priority','td-f-owner'])tdEl(id).onchange=()=>{tdPage=1;tdLoad()};

/** 首次切到 TODO 时再拉数据，不拖慢消息页首屏。 */
window.tdShow=function(){
  if(!tdLoaded){tdLoaded=true;tdLoad();return}
  tdLoad();
};
`

/**
 * 把服务端常量与分页实现填进面板脚本。relay-ui 与独立页面都走这里，
 * 免得两处各自 replace、漏一个占位符就整页白屏。
 */
export function fillPanel(script) {
  return script
    .replace('__STATUSES__', JSON.stringify(STATUSES))
    .replace('__PRIORITIES__', JSON.stringify(PRIORITIES))
    .replace('__OWNERS__', JSON.stringify(OWNERS))
    .replace(
      '__HELPERS__',
      [tdEsc, tdStatusCls, pageCount, clampPage, pageSlice, cardHtml].map((f) => f.toString()).join('\n') +
        '\nconst tdPages=pageCount,tdClampPage=clampPage,tdSlice=pageSlice;',
    )
}

/** 独立页面（/ui/todo 直连时用；主入口已改为留言板内的 sheet）。 */
export function todoPage() {
  const script = fillPanel(todoPanelScript)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />

<title>Relay · TODO</title><style>
:root{--bg:#f6f4f1;--card:#fff;--fg:#241f2b;--dim:#7a7284;--line:#e6e0da;--accent:#7d5ba6;--ok:#2f8f5b;--warn:#b8860b;--bad:#c0392b}
@media(prefers-color-scheme:dark){:root{--bg:#17141c;--card:#211d28;--fg:#eee8f3;--dim:#9c93a8;--line:#332d3d;--accent:#b79ae0}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
.empty{text-align:center;color:var(--dim);padding:40px 0}
${todoPanelCss}
#sheet-todo{display:block;padding-top:14px}
</style></head><body>${todoPanelBody}<script>${script}
window.tdShow=function(){};tdLoad();
</script></body></html>`
}

/* ------------------------------------------------------------------- routes */

/**
 * 挂到 relay-ui 的 /ui 前缀下。返回 true 表示已处理。
 * ctx 需要：json(code,obj)、readBody()、session ({ principal })
 */
export function handleTodo(p, req, res, db, session, json, readBody, sendHtml) {
  const write = req.method === 'POST'

  if (p === '/ui/todo' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(todoPage())
    return true
  }

  if (p === '/ui/todo/who' && req.method === 'GET') {
    json(200, { principal: session?.principal ?? null })
    return true
  }

  if (write && !sameOrigin(req)) {
    json(403, { error: 'csrf_origin_rejected' })
    return true
  }

  if (p === '/ui/todo/list' && req.method === 'GET') {
    const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams)
    const todos = listTodos(db, q).map((t) => ({ ...t, blocked_by: blockingDeps(db, t.id) }))
    json(200, { ok: true, todos })
    return true
  }

  if (p === '/ui/todo/relay-candidates' && req.method === 'GET') {
    const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams)
    let rows = relayCandidates(db, 80)
    if (q.filter === 'pending') rows = rows.filter((r) => !r.imported_as)
    json(200, { ok: true, messages: rows })
    return true
  }

  if (p === '/ui/todo/audit' && req.method === 'GET') {
    const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams)
    const id = String(q.id ?? '')
    if (!id) {
      json(400, { error: 'id_required' })
      return true
    }
    const rows = db.prepare('SELECT * FROM todo_audit WHERE todo_id = ? ORDER BY seq DESC LIMIT 200').all(resolveTodoId(db, id))
    json(200, { ok: true, audit: rows })
    return true
  }

  if (write) {
    const actor = session?.principal === 'operator' ? 'operator' : String(session?.principal ?? 'unknown')
    return readBody().then((raw) => {
      let payload
      try {
        payload = JSON.parse(raw || '{}')
      } catch {
        json(400, { error: 'bad_json' })
        return true
      }
      try {
        if (p === '/ui/todo/create') {
          const out = createTodo(db, payload, actor)
          json(out.code === 201 ? 200 : out.code, out.ok ? { ok: true, id: out.id, number: out.number, version: out.version ?? 1, deduplicated: !!out.deduplicated } : { error: out.error })
          return true
        }
        if (p === '/ui/todo/import-relay') {
          const ids = Array.isArray(payload.ids) ? payload.ids.map((x) => String(x)) : []
          if (!ids.length) {
            json(400, { error: 'ids_required' })
            return true
          }
          const results = []
          for (const mid of ids.slice(0, 50)) {
            const msg = db.prepare('SELECT id, kind, body, source_principal FROM message WHERE id = ?').get(mid)
            if (!msg) {
              results.push({ id: mid, ok: false, error: 'message_not_found' })
              continue
            }
            const out = importFromRelay(db, msg, actor)
            results.push({ id: mid, ok: out.ok, todo_id: out.id, deduplicated: !!out.deduplicated, error: out.error })
          }
          json(200, { ok: true, results })
          return true
        }
        if (p === '/ui/todo/update') {
          const out = updateTodo(db, payload, actor)
          if (out.ok) json(200, { ok: true, id: out.id, version: out.version, todo: out.todo })
          else json(out.code, { error: out.error, current: out.current, latest: out.latest })
          return true
        }
        json(404, { error: 'not_found' })
      } catch (e) {
        json(500, { error: 'internal', detail: String(e?.message ?? e).slice(0, 200) })
      }
      return true
    })
  }

  json(404, { error: 'not_found' })
  return true
}
