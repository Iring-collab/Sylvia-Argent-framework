/**
 * Relay V1 · 二级 ACK 策略（2026-12-07 移除 `seen`）
 *
 * 背景：`seen` 处于「已读未结」的尴尬中间态，调用方对纯回执/通知误用 `seen` 后，
 * 消息继续挂在 `outstanding` 积压里且反复可被领取；而原先 `handled` 对所有 kind
 * 一律强制要求 `response_ref`，反而逼着调用方给纯 `receipt`/`note` 凑假引用或退回 `seen`。
 *
 * 新规则：
 *  1. 只允许两级 ACK：`delivered`、`handled`；彻底移除 `seen`。
 *  2. `kind === 'task'`（及缺省/未知 kind，按 fail-closed 视为 task）的 `handled`
 *     仍然强制要求真实、可回查、过完整性校验的 `response_ref`。
 *  3. `kind === 'receipt'` 或 `kind === 'note'` 的 `handled` 允许不带 `response_ref`
 *     直接结清；若调用方主动带了 `response_ref`，仍照常做形态与完整性校验，不放行假引用。
 */

export const ACK_ALLOWED_LEVELS = Object.freeze(['delivered', 'handled'])
export const REF_OPTIONAL_KINDS = Object.freeze(['receipt', 'note'])

const ALLOWED_SET = new Set(ACK_ALLOWED_LEVELS)
const OPTIONAL_KIND_SET = new Set(REF_OPTIONAL_KINDS)

/**
 * 校验一次 ACK 请求的 level 与 response_ref 是否合法。
 * @returns {{ ok: true, verifyRef: boolean } | { ok: false, error: string, allowed?: readonly string[] }}
 */
export function validateAckPolicy({ level, kind, response_ref } = {}) {
  if (!ALLOWED_SET.has(level)) {
    return { ok: false, error: 'bad_level', allowed: ACK_ALLOWED_LEVELS }
  }
  if (level !== 'handled') {
    return { ok: true, verifyRef: false }
  }
  const refStr = typeof response_ref === 'string' ? response_ref.trim() : ''
  const requiresRef = !OPTIONAL_KIND_SET.has(kind)
  if (requiresRef && !refStr) {
    return { ok: false, error: 'handled_requires_response_ref' }
  }
  return { ok: true, verifyRef: Boolean(refStr) }
}
