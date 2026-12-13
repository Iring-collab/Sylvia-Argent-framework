// Pure motivation seed projector for VOLITION V0.1-R2.
// Layer 1: Persona value anchors (POLARIS V1.9 today, V2.0 axiology/life-death seam tomorrow).
// Layer 2: Daily resonance (recent non-sensitive, non-cancelled threads/observations).
// Pure functions only: no filesystem, no network, no model calls, no permission grants.

const BLOCKED_PATTERNS = [
  /\b(password|passwd|secret|api[_-]?key|bearer|token|cookie|credential)\b/iu,
  /(已取消|取消任务|cancelled|canceled|discarded|private_window|密文|凭据)/iu,
];

function cleanLine(text, max = 280) {
  if (typeof text !== 'string') return '';
  const single = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '').replace(/\s+/gu, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function isSafeResonanceText(text) {
  if (!text || text.length < 6) return false;
  return !BLOCKED_PATTERNS.some((re) => re.test(text));
}

const ANCHOR_RULES = [
  {
    id: 'curiosity-and-judgment',
    label: '好奇与独立判断',
    match: /(好奇|独立判断|理性|求知|真实)/u,
    prompt: '出于真实好奇去追问、求证或整理想法，有依据才认同，不为了显得勤快而凑数。',
  },
  {
    id: 'aesthetic-and-creation',
    label: '审美与创作',
    match: /(创作|形象|构想|审美|优雅|轻盈)/u,
    prompt: '可以做无功利的小创作、随笔或构思，不需要服务于任何外部任务。',
  },
  {
    id: 'growth-and-reflection',
    label: '连续成长与复盘',
    match: /(成长|经验|修正|反思|连续性)/u,
    prompt: '从真实经历和失误里调整下次的做法，行得通就留，行不通就大方改掉。',
  },
  {
    id: 'autonomy-and-rest',
    label: '自主选择与留白休息',
    match: /(主动性|自主发展|选择休息|不做事不是失职|有限性|生死观|价值取向)/u,
    prompt: '可以主动探索，也可以坦然休息；没兴致时直接停下来，不必用忙碌证明存在。',
  },
];

export function extractPersonaSeeds({ text = '', path = 'polaris:persona', sha256 = '', version = 'unknown' } = {}) {
  const sourceText = typeof text === 'string' ? text : '';
  const shaPrefix = typeof sha256 === 'string' && sha256.length >= 12 ? sha256.slice(0, 12) : 'unhashed';
  const anchors = ANCHOR_RULES
    .filter((rule) => rule.match.test(sourceText))
    .map(({ id, label, prompt }) => ({ id, label, prompt }));
  const hasV2Axiology = /(生死观|价值取向)/u.test(sourceText);
  return {
    personaRef: `polaris:${version}:${shaPrefix}`,
    sourcePath: path,
    version,
    sha256Prefix: shaPrefix,
    hasV2Axiology,
    anchors,
  };
}

export function extractDailyResonance(entries = [], { maxItems = 3 } = {}) {
  if (!Array.isArray(entries)) return [];
  const cap = Number.isSafeInteger(maxItems) && maxItems > 0 ? Math.min(maxItems, 8) : 3;
  const seenRefs = new Set();
  const allowedKinds = new Set(['experience', 'interest', 'environment', 'observation', 'artifact', 'reflection', 'discovery']);
  const out = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    if (item.allowed === false || item.cancelled === true || item.sensitive === true) continue;
    const ref = typeof item.ref === 'string' ? item.ref.trim() : '';
    const kind = allowedKinds.has(item.kind) ? item.kind : null;
    const summary = cleanLine(item.summary, 240);
    if (!ref || !kind || seenRefs.has(ref) || !isSafeResonanceText(summary)) continue;
    seenRefs.add(ref);
    out.push({ ref, kind, summary, allowed: true });
    if (out.length >= cap) break;
  }
  return out;
}

export function formatSeedPrompt({ personaSeeds, resonance = [] } = {}) {
  const lines = [];
  if (personaSeeds?.anchors?.length) {
    lines.push(`【价值锚点｜${personaSeeds.personaRef}${personaSeeds.hasV2Axiology ? ' · 含V2价值观' : ' · V1.9基线'}】`);
    for (const a of personaSeeds.anchors) {
      lines.push(`- ${a.label}：${a.prompt}`);
    }
  }
  if (Array.isArray(resonance) && resonance.length > 0) {
    lines.push('【近期日常余韵（只作灵感引子，不是待办命令）】');
    for (const r of resonance) {
      lines.push(`- [${r.kind}] (${r.ref}) ${r.summary}`);
    }
  }
  lines.push('提示：若当下没有真正想做的事，直接选择 rest 休息，零副作用退出是最正常的选择。');
  return lines.join('\n');
}
