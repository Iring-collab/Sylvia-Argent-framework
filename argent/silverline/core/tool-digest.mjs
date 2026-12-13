// repo/argent/silverline/core/tool-digest.mjs
// SILVERLINE 原生工具输出与冷会话思考链无损折叠协议（纯 JS，零外部依赖）
//
// 原则：
//   1. 短输出（<= minFoldChars）与报错/失败帧默认不折叠，保留完整排错现场；
//   2. 超阈值工具输出/入参与冷会话历史思考链抽离至 ATLAS tool-vault 后，主帧替换为极短结构化摘要 + `atlas:tool:` 门牌；
//   3. 绝不丢失工具名、状态、字节数与 SHA-256 指纹，随时可按门牌无损回读。

import crypto from 'node:crypto';

export const DEFAULT_MIN_FOLD_CHARS = 4096;
export const DEFAULT_MIN_REASONING_FOLD_CHARS = 1024;
export const DEFAULT_PREVIEW_HEAD = 280;
export const DEFAULT_PREVIEW_TAIL = 140;

const ERROR_SIGNAL_RE = /(?:^|\b)(?:error|exception|traceback|fatal|failed|enoent|eperm|eacces|syntaxerror|typeerror|referenceerror|assertionerror)\b|失败|报错|异常/i;

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function isToolOutputError(toolName, rawText, meta = {}) {
  if (meta.ok === false || meta.isError === true || meta.exitCode > 0) return true;
  const s = String(rawText ?? '');
  if (!s) return false;
  if (s.length <= 2048 && ERROR_SIGNAL_RE.test(s)) return true;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && (parsed.ok === false || parsed.error)) return true;
  } catch { /* non-JSON */ }
  return false;
}

export function isAlreadyFolded(text) {
  const s = String(text ?? '').trimStart();
  if (
    s.startsWith('[SILVERLINE:TOOL_REF ') ||
    s.startsWith('[TOOL_REF ') ||
    s.startsWith('[TOOL_SUPERSEDED ')
  ) {
    return true;
  }
  if (s.startsWith('{"_folded":"[SILVERLINE:TOOL_REF ')) {
    return true;
  }
  return false;
}

export function isAlreadyFoldedReasoning(text) {
  const s = String(text ?? '').trimStart();
  return (
    s.startsWith('[SILVERLINE:REASONING_REF ') ||
    s.startsWith('[REASONING_REF ')
  );
}

export function shouldFoldToolPayload(toolName, rawText, opts = {}) {
  const minChars = Number.isFinite(Number(opts.minFoldChars)) ? Number(opts.minFoldChars) : DEFAULT_MIN_FOLD_CHARS;
  const s = String(rawText ?? '');
  if (s.length <= minChars) return { fold: false, reason: 'below_threshold' };
  if (isAlreadyFolded(s)) return { fold: false, reason: 'already_folded' };
  if (!opts.allowErrorFold && isToolOutputError(toolName, s, opts.meta)) {
    return { fold: false, reason: 'preserve_error_context' };
  }
  return { fold: true, reason: 'oversized_payload' };
}

export function shouldFoldReasoningPayload(rawText, opts = {}) {
  const minChars = Number.isFinite(Number(opts.minReasoningChars))
    ? Number(opts.minReasoningChars)
    : DEFAULT_MIN_REASONING_FOLD_CHARS;
  const s = String(rawText ?? '');
  if (s.length <= minChars) return { fold: false, reason: 'below_threshold' };
  if (isAlreadyFoldedReasoning(s)) return { fold: false, reason: 'already_folded' };
  return { fold: true, reason: 'oversized_reasoning' };
}

function summarizeJsonPayload(parsed) {
  if (Array.isArray(parsed)) return `JSON 数组(${parsed.length}项)`;
  if (parsed && typeof parsed === 'object') {
    const keys = Object.keys(parsed);
    const previewKeys = keys.slice(0, 6).join(', ');
    const countHints = [];
    for (const k of ['results', 'items', 'hits', 'entries', 'messages', 'files']) {
      if (Array.isArray(parsed[k])) countHints.push(`${k}=${parsed[k].length}`);
    }
    const hintStr = countHints.length ? ` (${countHints.join(', ')})` : '';
    return `JSON 对象{${previewKeys}${keys.length > 6 ? ', ...' : ''}}${hintStr}`;
  }
  return 'JSON 标量';
}

export function extractStructuredDigest(toolName, rawText, opts = {}) {
  const s = String(rawText ?? '');
  const headLen = Number.isFinite(Number(opts.previewHead)) ? Number(opts.previewHead) : DEFAULT_PREVIEW_HEAD;
  const tailLen = Number.isFinite(Number(opts.previewTail)) ? Number(opts.previewTail) : DEFAULT_PREVIEW_TAIL;
  const bytes = Buffer.byteLength(s, 'utf8');
  const lines = s ? s.split(/\r?\n/).length : 0;
  const sha = sha256Text(s);

  let kindSummary = `${lines}行`;
  const trimmed = s.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      kindSummary = summarizeJsonPayload(JSON.parse(trimmed));
    } catch { /* fallback to line count */ }
  }

  const clean = (v) => v.replace(/\s+/g, ' ').trim();
  const head = clean(s.slice(0, headLen));
  const tail = s.length > headLen + tailLen ? clean(s.slice(-tailLen)) : '';

  return {
    tool: String(toolName || 'tool'),
    chars: s.length,
    bytes,
    lines,
    sha256: sha,
    summary: kindSummary,
    head,
    tail,
  };
}

export function extractReasoningDigest(rawText, opts = {}) {
  const s = String(rawText ?? '');
  const headLen = Number.isFinite(Number(opts.previewHead)) ? Number(opts.previewHead) : 200;
  const tailLen = Number.isFinite(Number(opts.previewTail)) ? Number(opts.previewTail) : 90;
  const bytes = Buffer.byteLength(s, 'utf8');
  const lines = s ? s.split(/\r?\n/).length : 0;
  const sha = sha256Text(s);
  const clean = (v) => v.replace(/\s+/g, ' ').trim();
  const head = clean(s.slice(0, headLen));
  const tail = s.length > headLen + tailLen ? clean(s.slice(-tailLen)) : '';

  return {
    chars: s.length,
    bytes,
    lines,
    sha256: sha,
    head,
    tail,
  };
}

export function renderSilverlineToolRef(ptr, digest) {
  const kb = (digest.bytes / 1024).toFixed(1);
  const tailPart = digest.tail ? ` … ${digest.tail}` : '';
  return (
    `[SILVERLINE:TOOL_REF ${ptr} | tool=${digest.tool} | ${digest.summary} | ${kb}KB | sha256=${digest.sha256.slice(0, 12)}]\n` +
    `预览: ${digest.head}${tailPart}\n` +
    `（原文完整保留于 ATLAS tool-vault，按门牌 ${ptr} 随时无损回读）`
  );
}

export function renderSilverlineReasoningRef(ptr, digest) {
  const kb = (digest.bytes / 1024).toFixed(1);
  const tailPart = digest.tail ? ` … ${digest.tail}` : '';
  return (
    `[SILVERLINE:REASONING_REF ${ptr} | ${digest.lines}行 | ${kb}KB | sha256=${digest.sha256.slice(0, 12)}]\n` +
    `预览: ${digest.head}${tailPart}\n` +
    `（完整思考过程保留于 ATLAS vault，按门牌 ${ptr} 随时无损回读）`
  );
}
