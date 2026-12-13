/**
 * M3 V3 动态层：每轮人格控制包。
 *
 * Public reference implementation; supply your own persona configuration.
 * - 6 类**非互斥**确定性信号；引用/代码片段不作为本轮指令，不调模型；
 * - V1.2：宿主核实的模型 ID 才可选本地配置的补偿策略；
 * - 命中 0 条 → `no_packet`，不发明空泛动态包；
 * - 模型可见文本 ≤ 400 字符，超了逐级降级，最后 `no_packet`，绝不无声截断；
 * - 文案用「本轮重点：×× +6」，**不写 `40→46`**，免得模型以为冻结值被改；
 * - 不含任何真实记忆引文、路径、SHA、审计标签。
 *
 * @module m3-dynamic/packet
 */
import { SIGNALS, MAX_TRAIT, matchSignalIds, signalText } from './signals.mjs'
import { resolveModelProfile, modelNudges, modelCue } from './model-profile.mjs'

/** 模型可见硬上限。超过就降级，不截断。 */
export const PACKET_LIMITS = Object.freeze({ chars: 400, nudges: 6, actions: 2 })

const HEADER = '【本轮人格调节｜仅适用于当前这次回答】'
const PREAMBLE = '在既有稳定人格下，结合当前问题自主判断与表达；下列只是本轮的轻重，不改变长期倾向，过去轮次的控制包不再约束本轮。'

export function detectSignals(message) {
  const text = typeof message === 'string' ? message : ''
  if (text.trim().length === 0) return []
  return matchSignalIds(text)
}

/** 叠加各信号的调权，限幅 0..MAX_TRAIT；返回按幅度降序的明细。 */
export function weightedNudges(signalIds, extraNudges = []) {
  const acc = new Map()
  for (const id of signalIds) {
    const def = SIGNALS.find((d) => d.id === id)
    if (!def) continue
    for (const [traitId, traitName, delta] of def.nudges) {
      const prev = acc.get(traitId)
      acc.set(traitId, {
        id: traitId,
        name: traitName,
        delta: Math.max(-MAX_TRAIT, Math.min(MAX_TRAIT, (prev?.delta ?? 0) + delta)),
      })
    }
  }
  for (const [traitId, traitName, delta] of extraNudges) {
    if (typeof traitId !== 'string' || !Number.isFinite(delta)) continue
    const prev = acc.get(traitId)
    acc.set(traitId, {
      id: traitId,
      name: prev?.name ?? traitName,
      delta: Math.max(-MAX_TRAIT, Math.min(MAX_TRAIT, (prev?.delta ?? 0) + delta)),
    })
  }
  return [...acc.values()].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
}

const signed = (n) => (n >= 0 ? `+${n}` : `-${Math.abs(n)}`)

function renderNudges(nudges) {
  if (nudges.length === 0) return ''
  return `重点：${nudges.map((n) => `${n.name} ${signed(n.delta)}`).join('；')}。`
}

// Action order must follow task intent, not SIGNALS table order: for a mixed
// work + affectionate greeting, do the work instead of leading with flirting.
// Do not use message text to infer audience authentication or access rights.
const ACTION_PRIORITY = Object.freeze({
  verify: 100, audience: 95, work: 90, urgent: 85, create: 75, intimate: 60,
})

const CORRECTION_CUE = /(写错|记错|弄错|搞错|说错|答错|纠正|更正|误判|事实有误|你写成|你回成|你记成)/
const VERIFY_ACTION = '先核对事实和来源，再给直接结论；没有查明错误时不要编造错点。'

function renderActions(signalIds, limit = PACKET_LIMITS.actions, message = '') {
  const correction = CORRECTION_CUE.test(signalText(message))
  const hints = [...signalIds]
    .sort((a, b) => (ACTION_PRIORITY[b] ?? 0) - (ACTION_PRIORITY[a] ?? 0))
    .map((id) => id === 'verify' && !correction
      ? VERIFY_ACTION
      : SIGNALS.find((d) => d.id === id)?.action)
    .filter((x) => typeof x === 'string' && x.length > 0)
  if (hints.length === 0 || limit <= 0) return ''
  return `行动：${hints.slice(0, limit).join('')}`
}

/**
 * 编译一轮控制包。纯函数：同输入同输出，不读外部状态、不写任何东西。
 * @returns {{ok:true,text:string,chars:number,signals:string[]}|{ok:false,reason:string}}
 */
export function compilePacket({ message, modelKey, modelVerified = false, modelProfiles = [] } = {}) {
  const signalIds = detectSignals(message)
  if (signalIds.length === 0) return { ok: false, reason: 'no_signal' }
  // Only attested current-route model ID may select a profile.
  // Unknown or unverified IDs use exactly the generic 1.1 path.
  const profile = resolveModelProfile(modelKey, { verified: modelVerified, profiles: modelProfiles })
  const nudges = weightedNudges(signalIds, modelNudges(profile, signalIds))
  const cue = modelCue(profile, signalIds)

  // 三级降级：全量 → 只留 2 条行动 → 只留 6 个数值 → no_packet
  const attempts = [
    { actions: PACKET_LIMITS.actions, nudgeCount: PACKET_LIMITS.nudges },
    { actions: 1, nudgeCount: PACKET_LIMITS.nudges },
    { actions: 0, nudgeCount: PACKET_LIMITS.nudges },
    { actions: 0, nudgeCount: 4 },
    { actions: 0, nudgeCount: 0 },
  ]
  for (const attempt of attempts) {
    const parts = [HEADER, PREAMBLE]
    // A present profile MUST remain visible even if length fallback removes
    // secondary actions or minor trait nudges.
    if (cue) parts.push(`底模补偿：${cue}`)
    const nudgesText = renderNudges(nudges.slice(0, attempt.nudgeCount))
    if (nudgesText) parts.push(nudgesText)
    const actionsText = attempt.actions > 0 ? renderActions(signalIds, attempt.actions, message) : ''
    if (actionsText) parts.push(actionsText)
    const text = parts.join('\n')
    if (text.length <= PACKET_LIMITS.chars) {
      return { ok: true, text, chars: text.length, signals: signalIds, profileId: profile?.id ?? null }
    }
  }
  return { ok: false, reason: 'packet_over_limit' }
}

/** 生产入口强制校验：调用方写盘/注入前必须过这一关。 */
export function assertPacketWithinLimits(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('m3 packet empty')
  if (text.length > PACKET_LIMITS.chars) {
    throw new Error(`m3 packet ${text.length} > ${PACKET_LIMITS.chars}`)
  }
  if (text.includes('→')) throw new Error('m3 packet must not render frozen-value arrows')
  return text.length
}
