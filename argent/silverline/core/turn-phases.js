/** Host-neutral in-memory continuation helpers extracted from SILVERLINE v1.52 turnstate. */

/**
 * 这一条 (sessionId, messageId) 是否已经处理过。
 * messageId 缺失时返回 false：没有身份键就没法去重，宁可多判一次也不能错杀。
 */
export function alreadySeen(chain, sessionId, messageId) {
  if (!messageId) return false
  const sid = String(sessionId ?? '')
  return chain.some((row) => String(row.sessionId) === sid && String(row.messageId ?? '') === String(messageId))
}


/**
 * 进程内「这个会话现在处于什么阶段」。
 *
 * 仅同一进程可确定真实回合状态，跨进程状态须标注为推断或未知。
 */
export function createTurnPhases() {
  const map = new Map()
  return {
    start(sessionId, turn) {
      if (!sessionId) return
      map.set(String(sessionId), { phase: 'running', turn: turn ?? null, at: Date.now() })
    },
    end(sessionId, turn) {
      if (!sessionId) return
      map.set(String(sessionId), { phase: 'idle', turn: turn ?? null, at: Date.now() })
    },
    of(sessionId) {
      return map.get(String(sessionId ?? '')) ?? null
    },
    size() {
      return map.size
    },
  }
}


/**
 * 从会话档案的尾部推断该会话是否还悬着一个没闭合的 turn。
 * 只扫最后若干行 —— turn 边界在尾部就够用。
 * @returns {'running'|'idle'|'unknown'}
 */
export function inferPhaseFromLines(lines, scan = 400) {
  const tail = Array.isArray(lines) ? lines.slice(-scan) : []
  let depth = 0
  let seen = 0
  for (const line of tail) {
    if (!line) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type === 'turn/start') {
      depth += 1
      seen += 1
    } else if (record?.type === 'turn/end') {
      depth -= 1
      seen += 1
    }
  }
  if (seen === 0) return 'unknown'
  return depth > 0 ? 'running' : 'idle'
}
