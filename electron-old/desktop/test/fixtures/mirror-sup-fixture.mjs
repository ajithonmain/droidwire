// Harmless helper fixture for the dwsup real-binary tests. Every mode self-exits within 30 s at the latest.
// Usage: node mirror-sup-fixture.mjs <mode> [arg...]
import { appendFileSync, writeFileSync } from 'node:fs'

const [mode, a1, a2] = process.argv.slice(2)
const HARD_LIMIT_MS = 25000
const hardTimer = setTimeout(() => process.exit(0), HARD_LIMIT_MS)

function limit(ms) {
  const n = Number(ms)
  return Number.isFinite(n) && n > 0 ? Math.min(n, HARD_LIMIT_MS) : HARD_LIMIT_MS
}

function startHeartbeat(file) {
  if (!file) return
  setInterval(() => { try { appendFileSync(file, '.') } catch { /* ignore */ } }, 100)
}

switch (mode) {
  case 'print-exit': {
    // print-exit <code>: a readiness line wrapped in ANSI, an unfinished tail, then exit with the code
    process.stdout.write('\x1b[32mINFO: 30 fps\x1b[0m\r\n')
    process.stdout.write('tail-without-newline')
    setTimeout(() => process.exit(Number(a1 ?? 0)), 100)
    break
  }
  case 'quiet': {
    // quiet [lifetimeMs] [heartbeatFile]: no output, ends cleanly on SIGINT
    process.on('SIGINT', () => process.exit(0))
    startHeartbeat(a2)
    setTimeout(() => process.exit(0), limit(a1))
    break
  }
  case 'ignore-all': {
    // ignore-all [lifetimeMs]: ignores INT, TERM and HUP; only SIGKILL ends it early
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { /* ignored */ })
    process.stdout.write('INFO: 30 fps\n')
    setTimeout(() => process.exit(0), limit(a1))
    break
  }
  case 'ignore-int': {
    // ignore-int [lifetimeMs]: ignores INT only; TERM ends it
    process.on('SIGINT', () => { /* ignored */ })
    process.stdout.write('INFO: 30 fps\n')
    setTimeout(() => process.exit(0), limit(a1))
    break
  }
  case 'marker': {
    // marker <file> [lifetimeMs]: proves a start by writing a file; never reached when cancelled before GO
    writeFileSync(a1, 'started')
    process.on('SIGINT', () => process.exit(0))
    setTimeout(() => process.exit(0), limit(a2))
    break
  }
  case 'flood': {
    // flood <MiB>: writes that many MiB of 79-char lines, then exits 0
    const total = Math.min(Number(a1 ?? 12), 64) * 1024 * 1024
    const line = 'x'.repeat(79) + '\n'
    let written = 0
    const pump = () => {
      while (written < total) {
        const ok = process.stdout.write(line.repeat(512))
        written += line.length * 512
        if (!ok) { process.stdout.once('drain', pump); return }
      }
      process.exit(0)
    }
    pump()
    break
  }
  default:
    process.stderr.write(`unknown mode ${mode}\n`)
    clearTimeout(hardTimer)
    process.exit(2)
}
