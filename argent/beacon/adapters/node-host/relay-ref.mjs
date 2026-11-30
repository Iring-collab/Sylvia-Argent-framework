/**
 * Relay handled 的 response_ref 形态校验（2026-11-21）
 *
 * 背景：ack 入口原先只校验 response_ref 非空，
 *   if (level === 'handled' && !response_ref) return 400 handled_requires_response_ref
 * 于是「带了个字符串」就算过关。实库里同时躺着：
 *   relay:76df3770-c697-496c-bb9b-538d62764bb9   （能回查到 relay 消息）
 *   878d681b-e4af-4ea8-b177-ed9ff84e286c         （裸 UUID，不知指向哪里）
 *   dedupe:done / receipt:ack-only / skip:self-origin  （语义为空，回查不到实物）
 *
 * 这里把闸门从「带没带」收紧到「带的是不是能独立回查的实物」。
 * 只做形态校验，不追改历史行；历史分布由 relay-ref-audit.mjs 只读统计。
 *
 * 允许的形态（每条都能被第三方回查到实物）：
 *   relay:<message-id>[#<fragment>]  回执本身是一条 relay 消息；fragment 注明「为什么没有产出」
 *   git:<7-40 位 hex>                落地提交
 *   file:<路径>#<sha256>             落盘文件与校验
 *   session:<会话id>#<证据标识>       实测输出所在会话（证据标识须能在会话里回查）
 *   export:gh-comment:<数字>          GitHub 评论（github-bridge 的既有写法，可回查）
 *   https://github.com/<owner>/<repo>/(commit|pull|issues|discussions)/...  可回查的 GitHub 链接
 *
 * 复合写法用「;」分隔，每段都必须合规（实库里已有 relay:…;git:… 的写法）。
 */

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const HEX = '[0-9a-f]{7,40}'
const SHA256 = '[0-9a-f]{64}'

/** 单段形态白名单。顺序只为报错时好读，不影响匹配。 */
export const RESPONSE_REF_FORMS = Object.freeze([
  { name: 'relay', re: new RegExp(`^relay:${UUID}(#[A-Za-z0-9._:-]+)?$`, 'i') },
  { name: 'git', re: new RegExp(`^git:${HEX}$`, 'i') },
  { name: 'file', re: new RegExp(`^file:\\S+#${SHA256}$`, 'i') },
  { name: 'session', re: /^session:[A-Za-z0-9._:-]+#\S+$/i },
  { name: 'export:gh-comment', re: /^export:gh-comment:\d+$/i },
  { name: 'github-url', re: /^https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/(commit|pull|issues|discussions)\/[^\s]+$/i },
])

const LEGACY_LABELS = [
  { label: 'dedupe', re: /^dedupe:/i },
  { label: 'receipt', re: /^receipt:/i },
  { label: 'skip', re: /^skip:/i },
  { label: 'superseded', re: /^superseded/i },
  { label: 'mirror', re: /^mirror:/i },
  { label: 'export-legacy', re: /^export:/i },
  { label: 'exported-legacy', re: /^exported:/i },
]

/** 单段是否合规，返回命中的形态名或 null。 */
export function matchResponseRefPart(part) {
  const s = String(part ?? '').trim()
  if (!s) return null
  for (const f of RESPONSE_REF_FORMS) if (f.re.test(s)) return f.name
  return null
}

/**
 * 校验整条 response_ref。
 * @returns {{ok: true, parts: string[]} | {ok: false, reason: string, part?: string}}
 */
export function parseResponseRef(value) {
  if (value == null) return { ok: false, reason: 'empty' }
  const raw = String(value).trim()
  if (!raw) return { ok: false, reason: 'empty' }
  const parts = raw.split(';').map((s) => s.trim())
  if (parts.some((p) => !p)) return { ok: false, reason: 'empty_part' }
  for (const p of parts) {
    if (!matchResponseRefPart(p)) return { ok: false, reason: 'bad_part', part: p }
  }
  return { ok: true, parts }
}

/** 供 ack 入口直接调用。 */
export function isResolvableResponseRef(value) {
  return parseResponseRef(value).ok
}

/**
 * 历史数据只读分类：给 relay-ref-audit.mjs 用。
 * 只做归类统计，不改任何行。
 */
export function classifyResponseRef(value) {
  if (value == null || String(value).trim() === '') return 'empty'
  const raw = String(value).trim()
  const parts = raw.split(';').map((s) => s.trim()).filter(Boolean)
  if (parts.length > 1) {
    const kinds = parts.map((p) => matchResponseRefPart(p))
    const bad = parts.filter((_, i) => !kinds[i])
    if (!bad.length) return 'compound-ok'
    return 'compound-bad'
  }
  const one = parts[0]
  const kind = matchResponseRefPart(one)
  if (kind) return kind
  if (new RegExp(`^${UUID}$`, 'i').test(one)) return 'bare-uuid'
  for (const l of LEGACY_LABELS) if (l.re.test(one)) return l.label
  if (/^[0-9a-f]{6,40}$/i.test(one)) return 'bare-hex'
  if (!/^[a-z][a-z0-9+.-]*:/i.test(one)) return 'no-prefix-other'
  return 'prefixed-other:' + one.split(':')[0]
}

export const RESPONSE_REF_ALLOWED_FORMS = Object.freeze(RESPONSE_REF_FORMS.map((f) => f.name))
