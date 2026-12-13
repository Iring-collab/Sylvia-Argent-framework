/**
 * M3 V2 provenance of the model that ACTUALLY generated an assistant message.
 *
 * Pure, host-independent per-session/turn/step tracker.
 * Does not hook Cordis, send network requests, write files or infer models
 * from a timestamp/session title/user message.
 *
 * Host must call startTurn/startStep/header/assistantMetadata/endStep/endTurn
 * from the SAME ordered session-event stream. Missing/mixed requests fail closed.
 * Captured provider/model are only metadata; M3 still requires source review.
 */
const CHANNELS = new Set(['web', 'tg', 'qq', 'codex', 'chatgpt'])
const MODELS = new Map([
  ['deepseek-official/deepseek-flash', 'dsv4f'],
  ['unlid/deepseek-v4.1-flash-abliterated', 'dsv4fa'],
  // 2026-11-16：TG 私聊早改用 custom-provider 端点，这张表只认 unlid，于是当天 409 条
  // raw 全落成 unknown、证据链断掉。两个 provider 名归同一档，别再从名字猜型号。
  ['custom-provider/deepseek-v4.1-flash-abliterated', 'dsv4fa'],
  ['openai/gpt-6', 'gpt6'],
])

function cleanIdentifier(value, max = 120) {
  if (typeof value !== 'string' || value.length > max || value.length < 1) return null
  // No URLs, credentials or arbitrary request-header data.
  return /^[A-Za-z0-9_.+-]+$/.test(value) ? value : null
}

function channelOf(value) {
  return CHANNELS.has(value) ? value : 'unknown'
}

function positiveIntOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export class RawRouteProvenance {
  constructor({ maxSessions = 1024 } = {}) {
    this.pending = new Map()
    /** Last header actually emitted by the host for a session (survives steps). */
    this.lastHeader = new Map()
    this.maxSessions = Math.max(1, positiveIntOrNull(maxSessions) ?? 1024)
  }

  startTurn(sessionId, turn) {
    if (typeof sessionId !== 'string' || !sessionId ||
        positiveIntOrNull(turn) === null) return false
    if (!this.pending.has(sessionId) && this.pending.size >= this.maxSessions) {
      // Refuse to evict another active session and reuse its route.
      return false
    }
    this.pending.set(sessionId, { turn, step: null, header: null, ambiguous: false })
    return true
  }

  startStep(sessionId, turn, step) {
    const current = this.pending.get(sessionId)
    if (!current || current.turn !== turn ||
        positiveIntOrNull(step) === null) return false
    current.step = step
    current.header = null
    current.ambiguous = false
    return true
  }

  onRequestHeader(sessionId, turn, config) {
    const current = this.pending.get(sessionId)
    if (!current || current.turn !== turn || current.step === null) return false
    if (current.header !== null) {
      // Retries/multiple providers in one step need a request ID; absent that,
      // this turn cannot be given a reliable single model.
      current.ambiguous = true
      return false
    }
    const provider = cleanIdentifier(config?.provider)
    const modelId = cleanIdentifier(config?.model)
    if (!provider || !modelId) {
      current.ambiguous = true
      return false
    }
    current.header = { provider, modelId }
    current.headerEventSeq = null
    // Host appends request/header only on initial/change/series, so the last
    // emitted header IS the route for following steps until it changes.
    this.lastHeader.set(sessionId, { provider, modelId })
    return true
  }

  /**
   * Route witness for M3 live shadow.
   *
   * Differences from assistantMetadata: this one also reports the route the
   * host last emitted for the session, because 0.2.1 appends request/header
   * only on initial/change/series — an absent event means "unchanged", not
   * "unknown". `eventBound` says which of the two it was; both are host truth,
   * never the raw row's own claim.
   */
  carriedRoute(sessionId, turn, step) {
    const current = this.pending.get(sessionId)
    if (!current || current.turn !== turn || current.step !== step ||
        current.ambiguous) return null
    const header = current.header ?? this.lastHeader.get(sessionId) ?? null
    if (!header) return null
    const bucket = MODELS.get(header.provider + '/' + header.modelId)
    if (!bucket) return null
    return {
      provider: header.provider,
      modelId: header.modelId,
      model: bucket,
      eventBound: current.header !== null,
      source_ref: 'turn:' + turn + '/step:' + step,
    }
  }

  assistantMetadata(sessionId, turn, step, trustedChannel) {
    const channel = channelOf(trustedChannel)
    const blank = { channel, model: 'unknown' }
    const current = this.pending.get(sessionId)
    if (!current || current.turn !== turn || current.step !== step ||
        current.header === null || current.ambiguous) return blank
    const { provider, modelId } = current.header
    return {
      channel,
      provider,
      modelId,
      model: MODELS.get(provider + '/' + modelId) ?? 'unknown',
      modelEvidence: {
        basis: 'request_header',
        // Source ref identifies the step, not a private prompt or token.
        source_ref: 'turn:' + turn + '/step:' + step,
      },
    }
  }

  userMetadata(trustedChannel) {
    return { channel: channelOf(trustedChannel), model: 'unknown' }
  }

  endStep(sessionId, turn, step) {
    const current = this.pending.get(sessionId)
    if (!current || current.turn !== turn || current.step !== step) return false
    current.step = null
    current.header = null
    current.ambiguous = false
    return true
  }

  endTurn(sessionId, turn) {
    if (this.pending.get(sessionId)?.turn !== turn) return false
    this.pending.delete(sessionId)
    return true
  }

  clearSession(sessionId) {
    this.lastHeader.delete(sessionId)
    return this.pending.delete(sessionId)
  }

  get activeSessions() {
    return this.pending.size
  }
}
