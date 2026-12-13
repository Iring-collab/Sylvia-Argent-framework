/**
 * Relay 执行分流核心。
 *
 * 这里只放「不碰 IO、不碰数据库」的判定：
 *   - 消息的 handling / execution_scope / script 组合校验
 *   - 完整执行契约哈希（幂等冲突用，不再只比正文）
 *   - 凭据 -> 执行器身份（headless / prod / legacy）
 *   - 某执行器能否领取、结算某条投递
 *
 * 生产 Host、协议替身 mock 与测试共用这一份，避免三处各写一套判定后漂移。
 */

import { createHash } from 'node:crypto'

export const HANDLINGS = Object.freeze(['none', 'script', 'model'])
export const SCOPES = Object.freeze(['none', 'headless', 'production'])
export const EXECUTORS = Object.freeze(['headless', 'prod'])
export const KINDS = Object.freeze(['note', 'task', 'receipt', 'system'])
export const ROUTING_PROTOCOL = 2
export const LEGACY_PROTOCOL = 1
export const MAX_SCRIPT_PARAMS_BYTES = 4096

const SCRIPT_ID_RE = /^[a-z][a-z0-9._-]{2,63}$/

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 稳定序列化：对象键排序，数组保序；用于哈希与比较。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

/**
 * 凭据表里的一项 -> 执行器身份。
 * 兼容旧格式（key -> token 字符串）与新格式（key -> {token, principal, executor}）。
 * 逻辑收件人始终是 dsh；executor 只描述「谁在领」。
 */
export function normalizeTokenEntry(key, entry) {
  let token
  let principal
  let executor
  if (typeof entry === 'string') {
    token = entry
    principal = key.startsWith('host') ? 'host' : key
    executor = key === 'dsh-prod' ? 'prod' : key === 'host' || key === 'dsh-headless' ? 'headless' : null
  } else if (isPlainObject(entry) && typeof entry.token === 'string') {
    token = entry.token
    principal = typeof entry.principal === 'string' && entry.principal ? entry.principal : key.startsWith('host') ? 'host' : key
    executor = entry.executor ?? (key === 'dsh-prod' ? 'prod' : key === 'host' || key === 'dsh-headless' ? 'headless' : null)
  } else {
    return null
  }
  if (executor !== null && !EXECUTORS.includes(executor)) return null
  return {
    key,
    token,
    principal,
    executor,
    // 旧 dsh 凭据保留迁移期兼容；它是执行器身份，不是第二个收件人。
    legacy: key === 'host' && executor === 'headless',
  }
}

/**
 * 解析消息里的执行分流字段。
 * 缺省（三个字段全无）= 旧消息，兼容现状；只要出现一个，就必须是完整的新契约。
 */
export function parseRouting(payload, opts = {}) {
  const p = payload ?? {}
  const scriptEnabled = opts.scriptEnabled === true
  const has = (k) => Object.prototype.hasOwnProperty.call(p, k) && p[k] !== undefined && p[k] !== null
  const hasHandling = has('handling')
  const hasScope = has('execution_scope')
  const hasScriptField = has('script') || has('script_params') || has('script_version')

  if (!hasHandling && !hasScope && !hasScriptField) {
    return {
      ok: true,
      routing: {
        protocol_version: LEGACY_PROTOCOL,
        legacy: true,
        handling: null,
        execution_scope: null,
        script: null,
        script_params: null,
        script_version: null,
      },
    }
  }

  if (!hasHandling) return fail('incomplete_routing', 'handling_required')
  const handling = p.handling
  if (!HANDLINGS.includes(handling)) return fail('invalid_handling', `allowed:${HANDLINGS.join(',')}`)

  const scope = hasScope ? p.execution_scope : null
  if (scope !== null && !SCOPES.includes(scope)) return fail('invalid_execution_scope', `allowed:${SCOPES.join(',')}`)
  if (handling === 'model' && !scope) return fail('execution_scope_required', 'model_requires_scope')
  // 2026-11-28：scope=none 落地＝「没有执行器、纯告知」。收件方领到即结束投递，不跑模型。
  // 因此不能配 task（没有执行器就等于永远没人做）或 script（本来就是要执行的东西）。
  if (scope === 'none' && p.kind === 'task') {
    return fail('task_requires_action', 'kind=task cannot use execution_scope=none')
  }
  if (scope === 'none' && handling === 'script') {
    return fail('script_requires_executor', 'handling=script cannot use execution_scope=none')
  }

  if (hasScriptField && handling !== 'script') return fail('script_fields_forbidden', 'script_fields_only_with_handling_script')

  let script = null
  let scriptParams = null
  let scriptVersion = null
  if (handling === 'script') {
    if (!scriptEnabled) return fail('script_disabled', 'script registry is not enabled on this host')
    if (!has('script') || typeof p.script !== 'string' || !SCRIPT_ID_RE.test(p.script)) {
      return fail('script_required', 'script must match [a-z][a-z0-9._-]{2,63}')
    }
    if (!has('script_version') || typeof p.script_version !== 'string' || p.script_version.length > 128) {
      return fail('script_version_required', 'script_version is required for handling=script')
    }
    if (has('script_params') && !isPlainObject(p.script_params)) return fail('script_params_invalid', 'script_params must be an object')
    script = p.script
    scriptVersion = p.script_version
    scriptParams = has('script_params') ? stableStringify(p.script_params) : null
    if (scriptParams !== null && Buffer.byteLength(scriptParams) > MAX_SCRIPT_PARAMS_BYTES) {
      return fail('script_params_too_large', `max ${MAX_SCRIPT_PARAMS_BYTES} bytes`)
    }
  }

  // 纯告知不是动作。task + none 必须当场拒绝，不能入队后让消费者猜。
  if (p.kind === 'task' && handling === 'none') {
    return fail('task_requires_action', 'kind=task cannot use handling=none')
  }

  return {
    ok: true,
    routing: {
      protocol_version: ROUTING_PROTOCOL,
      legacy: false,
      handling,
      execution_scope: scope,
      script,
      script_params: scriptParams,
      script_version: scriptVersion,
    },
  }
}

/**
 * 完整执行契约哈希。正文、kind、handling、scope、script 与参数任一变化都会变。
 * 旧消息没有 routing_hash；不能拿它和带字段的新消息互相复用。
 */
export function routingHash(routing, { kind, bodyHash }) {
  if (!routing || routing.legacy) return null
  return createHash('sha256')
    .update(
      stableStringify({
        protocol_version: routing.protocol_version,
        kind,
        body_hash: bodyHash,
        handling: routing.handling,
        execution_scope: routing.execution_scope,
        script: routing.script,
        script_params: routing.script_params,
        script_version: routing.script_version,
      }),
    )
    .digest('hex')
}

/** 该执行器能否领取这个 scope 的投递。null = 旧消息，只给 headless 兼容路径。 */
export function scopeAllows(executor, scope) {
  if (scope === 'production') return executor === 'prod'
  if (scope === 'headless') return executor === 'headless'
  // scope=none 没有执行器；交给 headless 消费者领走并结束投递（不跑模型）。
  if (scope === 'none') return executor === 'headless'
  if (scope === null || scope === undefined) return executor === 'headless'
  return false
}

/**
 * 结算（ack/extend/fail/discard）的执行器归属检查。
 * 旧投递 executor=NULL：普通非 Host 收件人没有执行器，仍可按自己的
 * principal/lease 结算；旧 dsh 凭据继续兼容。新 dsh-headless/prod
 * 不能借 NULL 投递绕过自己的 executor 隔离。
 * 主体与 recipient、租约的匹配由调用方独立校验。
 */
export function canSettle(identity, deliveryExecutor) {
  if (!identity) return false
  if (deliveryExecutor === null || deliveryExecutor === undefined) {
    return identity.executor === null || identity.legacy === true
  }
  return identity.executor === deliveryExecutor
}

/** 只有 headless 能把 headless/旧消息转交生产；production 不能再转回 headless。 */
export function canHandover(identity, { scope, state }) {
  if (!identity || identity.executor !== 'headless') return false
  if (!['delivered', 'seen', 'retry'].includes(state)) return false
  return scope === null || scope === undefined || scope === 'headless'
}

/** 幂等冲突时给出实际不同的字段，不把整条正文回显。 */
export function diffRouting(existing, incoming) {
  const fields = ['handling', 'execution_scope', 'script', 'script_params', 'script_version', 'protocol_version']
  const differs = []
  for (const f of fields) {
    const a = existing?.[f] ?? null
    const b = incoming?.[f] ?? null
    if (a !== b) differs.push(f)
  }
  return differs
}

export function isLegacyRouting(routing) {
  return routing === null || routing === undefined || routing.legacy === true || routing.protocol_version === LEGACY_PROTOCOL
}

function fail(error, detail) {
  return { ok: false, code: 400, error, detail }
}
