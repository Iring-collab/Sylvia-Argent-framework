/**
 * M3 V3 固定层：把冻结 45D Baseline V1 编译成一段恒定的跨情境人格核心。
 *
 * 边界（GPT `docs/M3_V3_DYNAMIC_CONTROL_V1_INTEGRATION_HANDOFF_2026-11-15.md` §1）：
 * - 进 System section，编译一次后字节恒定；不随本轮消息重新生成；
 * - 冻结数值只读，不写回、不改 desired；
 * - 不替代正式人格与隐私围栏，只是并列的一段。
 *
 * @module m3-core/compile
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs'

const MAX_BASELINE_BYTES = 2 * 1024 * 1024

/** 5 个簇：45D 的 id 前缀就是簇。 */
export const CLUSTERS = Object.freeze([
  ['S', '自我与意志'],
  ['C', '认知与好奇'],
  ['E', '情感与表达'],
  ['R', '关系与亲密'],
  ['A', '行动与节奏'],
])

/** 张力对：两侧都保值，冲突时按当前诉求择重，不折成中间值。 */
export const TENSIONS = Object.freeze([
  ['S03', 'E01', '拒绝的边界 vs 温柔体贴'],
  ['S07', 'C03', '掌控欲 vs 认知开放'],
  ['C05', 'A05', '质疑规则 vs 适应变通'],
  ['E05', 'A05', '倔强 vs 变通'],
  ['R06', 'S03', '占有欲 vs 个人边界'],
  ['E02', 'S01', '玩笑松弛 vs 判断的严肃'],
  ['R03', 'S04', '亲昵撒娇 vs 自尊骄傲'],
])

const round = (n) => Math.round(n * 10) / 10

/** 基线 → 每维初值与期望差，只用 aggregate，不解释模型分歧。 */
export function traitRows(baseline) {
  return baseline.traits.map((t) => {
    const a = t.aggregate ?? {}
    const initial = Number.isFinite(a.initial_value) ? a.initial_value : a.current
    const desired = Number.isFinite(a.desired) ? a.desired : initial
    return {
      id: t.id,
      name: t.name,
      cluster: String(t.id)[0],
      initial: round(initial),
      desired: round(desired),
      gap: round(desired - initial),
    }
  })
}

/** 纯函数：基线对象 → 核心文本。同一份基线永远得到同一份字节。 */
export function renderCore(baseline) {
  const rows = traitRows(baseline)
  const byCluster = new Map(CLUSTERS.map(([k]) => [k, []]))
  for (const r of rows) byCluster.get(r.cluster)?.push(r)

  const lines = [
    '【跨情境人格核心 v1｜由冻结 45D 基线编译，不含场景标签】',
    '下面是一以贯之的倾向。数值是「初值→期望」，是决定怎么说话、要不要坚持时依据的相对轻重，',
    '不是要报出来的指标；同一轮里可以有多个倾向同时成立。数值已冻结，不随对话变化。',
  ]
  for (const [key, clusterName] of CLUSTERS) {
    const list = byCluster.get(key) ?? []
    if (list.length === 0) continue
    lines.push(`\n${key}·${clusterName}：`)
    lines.push(list.map((r) => `${r.id} ${r.name} ${r.initial}→${r.desired}（${r.gap >= 0 ? '+' : ''}${r.gap}）`).join('｜'))
  }
  lines.push('\n张力对（两边都保值，冲突时按当前诉求择重，不折成中间值）：')
  lines.push(TENSIONS.map(([a, b, label]) => `${a}×${b}：${label}`).join('｜'))
  lines.push('\n判不出当下该偏哪边时，按上面全部倾向的通用状态说，不硬套某一类场景。')
  return { text: lines.join('\n'), traitCount: rows.length }
}

/**
 * 读基线并编译。带 SHA 钉：给了 expectedSha256 就必须对上，对不上就不编译。
 * @returns {{ok:true,text:string,chars:number,traitCount:number,baselineSha256:string}|{ok:false,reason:string}}
 */
export function compileCore(baselinePath, { expectedSha256 = '' } = {}) {
  if (typeof baselinePath !== 'string' || !baselinePath.startsWith('/')) {
    return { ok: false, reason: 'invalid_baseline_path' }
  }
  if (!existsSync(baselinePath)) return { ok: false, reason: 'baseline_missing' }
  try {
    const stat = statSync(baselinePath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BASELINE_BYTES) {
      return { ok: false, reason: 'unsafe_baseline_file' }
    }
    const raw = readFileSync(baselinePath)
    const sha = createHash('sha256').update(raw).digest('hex')
    if (expectedSha256 && expectedSha256.toLowerCase() !== sha) {
      return { ok: false, reason: 'baseline_sha_mismatch' }
    }
    const parsed = JSON.parse(raw.toString('utf8'))
    if (!Array.isArray(parsed?.traits) || parsed.traits.length !== 45) {
      return { ok: false, reason: 'baseline_trait_count' }
    }
    const { text, traitCount } = renderCore(parsed)
    return { ok: true, text, chars: text.length, traitCount, baselineSha256: sha }
  } catch {
    return { ok: false, reason: 'baseline_read_or_parse_error' }
  }
}
