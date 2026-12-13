// argent-host/src/db/lantern-pulse-denoise.mjs
// LANTERN P0.5 图脉冲 / HMM 4 层止噪纯算法模块（零 DB 副作用，可独立单测）
//
// 四层防线：
//   Layer 1 · 切词净化：按长度降序剥除多字功能短语与高频泛词，入口预过滤短寒暄与系统注入块；
//   Layer 2 · 动态 DF 截断 + 跨会话同文克隆去重（N >= 200 下 df/N > 3% 或 df > 4000 熔断）；
//   Layer 3 · 逆度惩罚 1/sqrt(max(1, deg/4)) + 噪音枢纽熔断（deg > 40 非墨节点）+ 严禁 2-hop 回跳种子自激；
//   Layer 4 · 宁缺毋滥终审（matchedTerms >= 2 或强实体命中）+ 话题切换阈值 subgraphOverlap < 0.08。

import crypto from 'node:crypto';

export const FUNCTION_PHRASES_DESC = Object.freeze([
  '顺便帮我看一下', '麻烦帮我看一下', '帮忙检查一下', '帮我排查一下', '帮我看一下',
  '有没有可能', '为什么会出现', '是什么原因', '怎么回事啊', '能不能帮我',
  '看一下这个', '检查一下', '排查一下', '确认一下', '核对一下', '测试一下',
  '我觉得应该', '感觉有点', '好像有点', '应该是的', '不太确定', '先这样吧',
  '好的收到', '明白了谢谢', '没问题继续', '直接去做吧', '帮我看看', '看一下',
  '为什么会', '怎么解决', '什么情况', '继续吧', '去做吧', '好的吧',
]);

const GREETING_ONLY_RE = /^(?:(?:你好|嗨|在吗|早安|晚安|嗯+|哦+|好[的呀啦]|ok|okay|hi|hello|thanks?|谢谢|收到|明白[了啦]?|继续|去做吧)[，,、\s]*)+[！!。.~～\s]*$/i;
const INJECTION_PREFIX_RE = /^(?:<system-reminder>|Current runtime context\.|Instructions from:|\[MNEMON|⛬ 压缩索引)/i;

/** Layer 1: 预过滤纯寒暄与系统注入文本。 */
export function isChitChatOrInjection(text) {
  const s = String(text || '').trim();
  if (!s || s.length < 4) return true;
  if (INJECTION_PREFIX_RE.test(s)) return true;
  if (GREETING_ONLY_RE.test(s)) return true;
  return false;
}

/** Layer 1: 按长度降序剥离多字功能短语，消灭错位 bigram 噪音碎片。 */
export function stripFunctionPhrases(text) {
  let out = String(text || '');
  for (const phrase of FUNCTION_PHRASES_DESC) {
    if (out.includes(phrase)) {
      out = out.split(phrase).join(' ');
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Layer 2: 大库动态 DF 硬熔断（N >= 200 时 df/N > 3% 或 df > 4000 视为泛词）。 */
export function shouldCutOffByDf(df, totalDocs, opts = {}) {
  const minDocs = Number(opts.minDocsForDfCutoff) || 200;
  const maxRatio = Number(opts.maxDfRatio) || 0.03;
  const maxAbs = Number(opts.maxDfAbsolute) || 4000;
  const n = Number(totalDocs) || 0;
  const d = Number(df) || 0;
  if (n < minDocs || d <= 0) return false;
  return (d / n) > maxRatio || d > maxAbs;
}

/** Layer 2: 跨会话同文克隆去重（保留最高分一条，过滤重复广播/模板帧）。 */
export function dedupCrossSessionClones(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return rows || [];
  const seenHashes = new Set();
  const out = [];
  for (const r of rows) {
    const body = String((r && (r.text || r.snippet)) || '').trim();
    if (!body) {
      out.push(r);
      continue;
    }
    const norm = body.replace(/\s+/g, ' ').slice(0, 240);
    const h = crypto.createHash('sha1').update(norm).digest('hex');
    if (seenHashes.has(h)) continue;
    seenHashes.add(h);
    out.push(r);
  }
  return out;
}

/** Layer 3: 逆度惩罚 1 / sqrt(max(1, deg / 4))。 */
export function inverseDegreePenalty(degree) {
  const deg = Math.max(0, Number(degree) || 0);
  return Number((1 / Math.sqrt(Math.max(1, deg / 4))).toFixed(6));
}

/** Layer 3: 熔断出度 > 40 的非《墨》噪音枢纽节点。 */
export function isNoiseHubNode(nodeId, degree, limit = 40) {
  if (String(nodeId || '').startsWith('mo:')) return false;
  return (Number(degree) || 0) > limit;
}

/** Layer 3: 严禁 2-hop 扩散回跳到本轮任意种子节点造成回声自激。 */
export function isSecondHopBounceBack(dstKey, seedKeySet) {
  if (!seedKeySet || typeof seedKeySet.has !== 'function') return false;
  return seedKeySet.has(dstKey);
}

/** Layer 4: 宁缺毋滥终审（至少 2 个有效词项命中或命中强专有实体）。 */
export function passesPulseFinalGate({ matchedTerms = 0, hasStrongEntity = false, textOverlap = 0 } = {}) {
  if (hasStrongEntity) return true;
  return Number(matchedTerms) >= 2 && Number(textOverlap) > 0;
}

/** Layer 4: 话题切换判定（subgraphOverlap < 0.08 视作子图失联）。 */
export function isTopicShiftedV2({ hadActiveTopic, termsCount, similarity, shiftThreshold, subgraphOverlap }) {
  return Boolean(
    hadActiveTopic
    && termsCount > 0
    && similarity < shiftThreshold
    && Number(subgraphOverlap) < 0.08
  );
}
