import path from 'node:path'
export function tokenize(text) {
  const lowered = String(text ?? '').toLowerCase()
  if (!lowered) return []
  const out = []
  for (const match of lowered.matchAll(/[a-z0-9_]+/g)) {
    if (match[0].length > 1) out.push(match[0])
  }
  for (const match of lowered.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g)) {
    const run = match[0]
    if (run.length === 1) {
      out.push(run)
      continue
    }
    for (let i = 0; i + 2 <= run.length; i += 1) out.push(run.slice(i, i + 2))
  }
  return out
}

/** Term-frequency map for one document. */
export function termFreq(text) {
  const freq = new Map()
  for (const token of tokenize(text)) freq.set(token, (freq.get(token) ?? 0) + 1)
  return freq
}

export function resolveFrom(base, candidate) {
  return path.isAbsolute(candidate) ? candidate : path.join(base, candidate)
}
