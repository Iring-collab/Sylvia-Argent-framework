import fs from 'node:fs'
import path from 'node:path'

const polaris = 'argent/polaris/assets/persona/'
const aegis = 'argent/aegis/rules/'
const fixed = new Set(['Boot_Card.md', 'Privacy_Fence.md', 'Interim_Directives.md'])
export function governancePair(relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative)) return null
  const value = relative.replaceAll('\\', '/')
  const prefix = ['persona/', polaris, aegis].find(p => value.startsWith(p))
  if (!prefix) return null
  const name = value.slice(prefix.length)
  if (!/^Persona_v\d+(?:\.\d+)*\.md$/.test(name) && !fixed.has(name)) return null
  const pair = ['persona/' + name, (name === 'Privacy_Fence.md' || name === 'Interim_Directives.md' ? aegis : polaris) + name]
  return pair.includes(value) ? pair : null
}
export function resolveGovernancePath(root, relative, resolveFrom) {
  const pair = governancePair(relative)
  if (!pair) return resolveFrom(root, relative)
  const found = []
  for (const candidate of pair) {
    let item = root
    let missing = false
    for (const part of candidate.split('/')) {
      item = path.join(item, part)
      try {
        const s = fs.lstatSync(item)
        if (s.isSymbolicLink()) throw new Error('unsafe_governance_symlink')
      } catch (e) {
        if (e.code === 'ENOENT') { missing = true; break }
        throw e
      }
    }
    if (!missing) {
      if (!fs.lstatSync(item).isFile()) throw new Error('unsafe_governance_type')
      found.push(item)
    }
  }
  if (found.length > 1) throw new Error('governance_layout_conflict')
  return found[0] ?? resolveFrom(root, relative)
}
