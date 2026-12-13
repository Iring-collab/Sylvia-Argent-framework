/**
 * Relay V1 · 同正文短窗去重（2026-12-06）
 *
 * 背景：AGY 那边一条工程任务发出去后，如果 3 分钟内没等到回执，会换一个新的
 * source_msg_id 把同一份正文重发一次。服务端原本只按 (principal, source_msg_id)
 * 做幂等，正文相同也照收，于是同一个模型唤醒被跑 4–7 遍；更糟的是第一次若
 * 失败（no_reply→死信），重发只是把同一个失败复制一遍。
 *
 * 这里只做一件事：同 principal、同 kind、同 routing、同收件人集合、正文哈希相同，
 * 且窗口内已有投递还活着时，把新来的那条并回已有消息 id，不再建新消息、不再唤醒。
 *
 * 边界：
 *  - 已判死（dead）或已丢弃（discarded）的旧投递不吸收——死信之后的重发是唯一
 *    的重试路径，必须放行成一条新任务。
 *  - 不同收件人集合不吸收：同一份正文发给 dsh 和发给 gemini 是两件事。
 *  - 窗口由调用方给（RELAY_BODY_DEDUPE_MS），0 表示关闭。
 */

export const BODY_DEDUPE_ALIVE_STATES = Object.freeze(['pending', 'retry', 'delivered', 'seen', 'handled'])

const ALIVE = new Set(BODY_DEDUPE_ALIVE_STATES)

/**
 * @returns {{id:string, ageMs:number, accepted:string[]}|null}
 */
export function findBodyDuplicate(db, { principal, bodyHash, kind, routingHash = null, targets = [], windowMs = 0, now = Date.now() } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) return null
  if (!principal || !bodyHash || !kind) return null
  if (!Array.isArray(targets) || targets.length === 0) return null
  const wanted = [...targets].sort().join(',')
  const since = new Date(now - windowMs).toISOString()
  const routingSql = routingHash === null || routingHash === undefined ? 'routing_hash IS NULL' : 'routing_hash = ?'
  const params = routingHash === null || routingHash === undefined
    ? [principal, bodyHash, kind, since]
    : [principal, bodyHash, kind, routingHash, since]
  const rows = db.prepare(
    `SELECT id, created_at_server FROM message
      WHERE source_principal = ? AND body_hash = ? AND kind = ? AND ${routingSql}
        AND deleted_at IS NULL AND created_at_server >= ?
      ORDER BY created_at_server DESC LIMIT 5`,
  ).all(...params)
  for (const row of rows) {
    const deliveries = db.prepare('SELECT recipient, state FROM delivery WHERE message_id = ?').all(row.id)
    if (!deliveries.length) continue
    const accepted = deliveries.map((d) => d.recipient).sort()
    if (accepted.join(',') !== wanted) continue
    // 任一投递已经死掉，就不吸收：那是一次需要重新起的任务。
    if (!deliveries.every((d) => ALIVE.has(d.state))) continue
    const ageMs = Math.max(0, now - Date.parse(row.created_at_server))
    return { id: row.id, ageMs, accepted }
  }
  return null
}
