/**
 * BEACON/PULSE Execution Budget & Structured Hand-back (P1-78 · AG1/AG5/AS4).
 *
 * Portable pure state machine (zero IO, zero network, zero model calls).
 * Complements existing PULSE StallGuardObserver and Host stallguard-stream
 * without duplicating stream detectors or inventing a second execution loop:
 *  - Calibrates silent-reasoning thresholds & retry budgets per model route.
 *  - Distinguishes external waiting (not a stall) from repeated failure.
 *  - Resets/cancels auto-continuation immediately on user interruption.
 *  - Produces a structured hand-back summary when retry budget is exhausted.
 *  - Bounds attempt history (MAX_ATTEMPTS=64) and supports explicit resetForNewTurn().
 */

export const EXECUTION_BUDGET_VERSION = '0.2.0'
export const MAX_ATTEMPTS = 64

export const TEXT_BLEED_REASONS = Object.freeze(new Set([
  'identical-chunks',
  'text-lines',
  'repeating-cycle',
]))

// Match whole route tokens, never substrings: "gemini-4-argon" contains "mini"
// but is not a fast route; "elite" contains "lite" but is not a lite route.
const REASONING_ROUTE_TOKENS = new Set(['reasoner', 'thinking', 'r1', 'o1', 'o3'])
const FAST_ROUTE_TOKENS = new Set(['flash', 'mini', 'haiku', 'chat', 'lite'])
const routeTokens = (id) => id.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

export function calibrateRoutePolicy(modelId = '') {
  const id = String(modelId ?? '').trim()
  const tokens = routeTokens(id)
  if (tokens.some((token) => REASONING_ROUTE_TOKENS.has(token))) {
    return Object.freeze({
      profile: 'reasoning',
      silentReasoningChars: 32000,
      maxContinuations: 2,
      perCategoryBudget: Object.freeze({
        'silent-reasoning': 2,
        'reasoning-loop': 1,
        'reasoning-only': 2,
        'tool-repeat': 1,
      }),
    })
  }
  if (tokens.some((token) => FAST_ROUTE_TOKENS.has(token))) {
    return Object.freeze({
      profile: 'fast',
      silentReasoningChars: 16000,
      maxContinuations: 2,
      perCategoryBudget: Object.freeze({
        'silent-reasoning': 1,
        'reasoning-loop': 1,
        'reasoning-only': 2,
        'tool-repeat': 1,
      }),
    })
  }
  return Object.freeze({
    profile: 'default',
    silentReasoningChars: 32000,
    maxContinuations: 2,
    perCategoryBudget: Object.freeze({
      'silent-reasoning': 2,
      'reasoning-loop': 1,
      'reasoning-only': 2,
      'tool-repeat': 1,
    }),
  })
}

export function buildHandbackReport(state, { reason, stage = 'stream' } = {}) {
  const counts = {}
  for (const item of state.attempts) {
    if (item.kind === 'progress' || item.kind === 'interrupt' || item.kind === 'reset') continue
    counts[item.reason] = (counts[item.reason] || 0) + 1
  }
  const repeatedFailures = Object.entries(counts).map(([k, count]) => ({ reason: k, count }))
  const failureDesc = repeatedFailures.map((f) => `${f.reason}×${f.count}`).join('、') || reason
  const summary =
    `BEACON 执行预算已耗尽（route=${state.policy.profile}，触发=${reason}，阶段=${stage}）：` +
    `已完成有效推进 ${state.verifiedProgressCount} 步；重复异常：${failureDesc}。` +
    `已停止自动续跑，并交回判断——请直接向对方汇报已完成进展、卡点与下一步建议，不要盲目重推。`

  return Object.freeze({
    status: 'handback',
    route: state.modelId || 'unknown',
    profile: state.policy.profile,
    triggerReason: reason,
    stage,
    completedProgressCount: state.verifiedProgressCount,
    totalContinuations: state.totalContinuations,
    repeatedFailures,
    attempts: state.attempts.slice(-10),
    remainingBudget: 0,
    summary,
  })
}

export function createExecutionBudget({ modelId = '', now = () => Date.now() } = {}) {
  const state = {
    modelId: String(modelId ?? ''),
    policy: calibrateRoutePolicy(modelId),
    totalContinuations: 0,
    byCategory: Object.create(null),
    verifiedProgressCount: 0,
    lastProgressRef: '',
    attempts: [],
    interruptedByUser: false,
  }

  function pushAttempt(entry) {
    state.attempts.push(entry)
    if (state.attempts.length > MAX_ATTEMPTS) {
      state.attempts.splice(0, state.attempts.length - MAX_ATTEMPTS)
    }
  }

  function resetForNewTurn({ modelId: nextModelId, at } = {}) {
    if (typeof nextModelId === 'string' && nextModelId.trim()) {
      state.modelId = nextModelId.trim()
      state.policy = calibrateRoutePolicy(state.modelId)
    }
    state.totalContinuations = 0
    state.byCategory = Object.create(null)
    state.interruptedByUser = false
    pushAttempt({
      at: Number.isFinite(at) ? at : now(),
      kind: 'reset',
      reason: 'new_turn',
    })
    return { reset: true, profile: state.policy.profile }
  }

  function recordProgress({ evidenceRef = '', at } = {}) {
    const ref = String(evidenceRef ?? '').trim()
    if (!ref) return { accepted: false, reason: 'missing_evidence_ref' }
    state.verifiedProgressCount += 1
    state.lastProgressRef = ref
    state.byCategory = Object.create(null)
    state.interruptedByUser = false
    pushAttempt({
      at: Number.isFinite(at) ? at : now(),
      kind: 'progress',
      reason: 'verified_progress',
      evidenceRef: ref,
    })
    return { accepted: true, verifiedProgressCount: state.verifiedProgressCount }
  }

  function recordUserInterrupt({ at } = {}) {
    state.interruptedByUser = true
    state.totalContinuations = 0
    state.byCategory = Object.create(null)
    pushAttempt({
      at: Number.isFinite(at) ? at : now(),
      kind: 'interrupt',
      reason: 'user_interrupt',
    })
    return { reset: true }
  }

  function decideRecovery({ reason = 'unknown', stage = 'stream', waitingExternal = false, at } = {}) {
    const ts = Number.isFinite(at) ? at : now()
    if (waitingExternal === true) {
      return {
        action: 'wait',
        reason: 'external_wait_not_stall',
        remainingTotal: Math.max(0, state.policy.maxContinuations - state.totalContinuations),
      }
    }
    if (state.interruptedByUser) {
      return {
        action: 'abort',
        reason: 'user_interrupted',
        remainingTotal: 0,
      }
    }
    if (TEXT_BLEED_REASONS.has(reason)) {
      pushAttempt({ at: ts, kind: 'cut', reason, stage })
      return {
        action: 'cut',
        reason,
        handback: buildHandbackReport(state, { reason, stage }),
      }
    }

    const catLimit = state.policy.perCategoryBudget[reason] ?? state.policy.maxContinuations
    const catUsed = state.byCategory[reason] || 0
    if (state.totalContinuations >= state.policy.maxContinuations || catUsed >= catLimit) {
      pushAttempt({ at: ts, kind: 'handback', reason, stage })
      return {
        action: 'handback',
        reason: 'retry_budget_exhausted',
        triggerReason: reason,
        handback: buildHandbackReport(state, { reason, stage }),
      }
    }

    state.totalContinuations += 1
    state.byCategory[reason] = catUsed + 1
    pushAttempt({ at: ts, kind: 'continue', reason, stage })

    const promptHint =
      reason === 'silent-reasoning'
        ? 'StallGuard：上一轮推理在写到一半时被截断，没有产出正文。接着原任务往下做，从断点继续，不用整段重推。'
        : 'StallGuard：上一轮输出停滞。继续原任务；先做一个明确且安全的下一步，或直接给出已有结果。不要重复上一轮推演。'

    return {
      action: 'continue',
      reason,
      attempt: state.totalContinuations,
      remainingTotal: state.policy.maxContinuations - state.totalContinuations,
      remainingCategory: catLimit - state.byCategory[reason],
      promptHint,
    }
  }

  function snapshot() {
    return {
      version: EXECUTION_BUDGET_VERSION,
      modelId: state.modelId,
      profile: state.policy.profile,
      silentReasoningChars: state.policy.silentReasoningChars,
      totalContinuations: state.totalContinuations,
      maxContinuations: state.policy.maxContinuations,
      byCategory: { ...state.byCategory },
      verifiedProgressCount: state.verifiedProgressCount,
      interruptedByUser: state.interruptedByUser,
      attemptsCount: state.attempts.length,
    }
  }

  return {
    get policy() { return state.policy },
    resetForNewTurn,
    recordProgress,
    recordUserInterrupt,
    decideRecovery,
    snapshot,
  }
}
