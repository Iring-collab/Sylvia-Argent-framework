import { fail, CODES } from './errors.mjs';
const CJK_RANGES = [[0x2e80,0x2eff],[0x3005,0x3007],[0x3040,0x30ff],[0x31f0,0x31ff],[0x3400,0x4dbf],[0x4e00,0x9fff],[0xf900,0xfaff],[0xac00,0xd7af],[0x1100,0x11ff],[0x20000,0x2fa1f]];
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
function isCjkChar(ch) {
  const cp = ch.codePointAt(0);
  return cp !== undefined && CJK_RANGES.some(([a, b]) => cp >= a && cp <= b);
}
export function buildSearchText(text) {
  const src = text == null ? '' : String(text);
  const tokens = [];
  let run = '', runCjk = false;
  const flush = () => {
    if (!run) return;
    if (runCjk) {
      const chars = Array.from(run);
      for (let i = 0; i + 1 < chars.length; i++) tokens.push({ t: chars[i] + chars[i + 1], kind: 'bigram' });
    } else {
      tokens.push({ t: run.toLowerCase(), kind: 'word' });
    }
    run = '';
  };
  for (const ch of src) {
    if (WORD_CHAR_RE.test(ch)) {
      const cjk = isCjkChar(ch);
      if (run && cjk !== runCjk) flush();
      runCjk = cjk;
      run += ch;
    } else flush();
  }
  flush();
  return { searchText: tokens.map((x) => x.t).join(' '), tokens };
}
export function buildQueryPlan(query) {
  if (typeof query !== 'string') fail(CODES.INVALID_INPUT, 'search query must be a string');
  const needle = query.trim();
  if (!needle) return { query, needle, matchMode: 'empty', tokens: [], expression: null };
  const built = buildSearchText(needle);
  const hasBigram = built.tokens.some((x) => x.kind === 'bigram');
  const hasWord = built.tokens.some((x) => x.kind === 'word');
  const matchMode = !hasBigram && !hasWord ? 'substring' : hasBigram && hasWord ? 'mixed' : hasBigram ? 'bigram' : 'token';
  const expression = built.tokens.length ? built.tokens.map((x) => '"' + x.t.replace(/"/g, '""') + '"').join(' ') : null;
  return { query, needle, matchMode, tokens: built.tokens, expression };
}
