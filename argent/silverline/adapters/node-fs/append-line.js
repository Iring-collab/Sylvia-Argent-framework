// SILVERLINE 追加写入辅助函数。
import fs from 'node:fs'

export function appendLineSafely(file, line) {
  if (!file || typeof line !== 'string') return false
  let prefix = ''
  try {
    const stat = fs.statSync(file)
    if (stat.size > 0) {
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(1)
        fs.readSync(fd, buf, 0, 1, stat.size - 1)
        if (buf[0] !== 0x0a) prefix = '\n'
      } finally {
        fs.closeSync(fd)
      }
    }
  } catch {
    // 文件还不存在：直接新建。
  }
  try {
    fs.appendFileSync(file, `${prefix}${line}\n`)
    return true
  } catch {
    return false
  }
}
