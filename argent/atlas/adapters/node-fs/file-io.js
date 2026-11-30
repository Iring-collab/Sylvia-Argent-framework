import fs from 'node:fs'

// ATLAS file helper; keeps the original ensureDir semantics without host imports.
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}
