import fs from 'node:fs'
import path from 'node:path'

// Partial downloads left behind when a crash lost the row that knew about
// them. Only files that look exactly like ours, are old, and are not
// referenced by any job are removed.

const OURS = /^\.droidwire-(?:dl|ul)-[A-Za-z0-9_-]+\.part$|\.part-(?:dl|ul)-[A-Za-z0-9_-]+$/ // current naming, and the earlier `<name>.part-<id>`

export function sweepOrphans(dir: string, referenced: ReadonlySet<string>, olderThanMs: number, now: number = Date.now()): number {
  let removed = 0
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return 0 }
  for (const name of names) {
    if (!OURS.test(name)) continue
    const full = path.join(dir, name)
    if (referenced.has(full)) continue
    try {
      const st = fs.statSync(full)
      if (st.isFile() && now - st.mtimeMs > olderThanMs) { fs.rmSync(full, { force: true }); removed++ }
    } catch { /* raced with something else */ }
  }
  return removed
}
