// Real-binary tests: the TypeScript adapter driving native/mirror-sup/build/dwsup with harmless Node fixtures.
// The whole file is skipped (with a message) when the binary has not been built.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSupArgs, createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import type { SupHandle, SupPort } from '../src/main/lib/mirror-sup-helper.ts'
import { SupProtocolParser } from '../src/main/lib/mirror-sup-protocol.ts'
import type { SupEvent } from '../src/main/lib/mirror-sup-protocol.ts'

const here = dirname(fileURLToPath(import.meta.url))
const BIN = join(here, '..', '..', 'native', 'mirror-sup', 'build', 'dwsup')
const FIXTURE = join(here, 'fixtures', 'mirror-sup-fixture.mjs')
const TMP = join(here, '.tmp-sup')
const present = existsSync(BIN)
const SKIP = `native/mirror-sup/build/dwsup not found (${BIN}); build it with native/mirror-sup/build.sh, then rerun`

const t = (name: string, fn: () => Promise<void>): void => {
  if (present) test(name, { timeout: 60000 }, fn)
  else test(name, { skip: SKIP }, () => undefined)
}

before(() => { if (present) { rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }) } })
after(() => { rmSync(TMP, { recursive: true, force: true }) })

// ---- a real SupPort over node:child_process ----

interface RealPort extends SupPort {
  readonly children: ChildProcess[]
  tap: ((chunk: Uint8Array) => void) | null
}

function realPort(abortSignal?: AbortSignal): RealPort {
  const children: ChildProcess[] = []
  const port: RealPort = {
    children,
    tap: null,
    spawn(spec): SupHandle {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(spec.env)) if (v !== undefined) env[k] = v
      const child = nodeSpawn(spec.executable, spec.args, { stdio: ['pipe', 'pipe', 'ignore'], env, ...(abortSignal ? { signal: abortSignal } : {}) })
      children.push(child)
      // wave 16: an 'error' before 'spawn' is typed evidence that the OS never started the supervisor; anything later is io
      let spawned = false
      child.on('spawn', () => { spawned = true })
      child.stdin?.on('error', () => undefined)
      return {
        writeCommand(line) {
          const stdin = child.stdin
          if (!stdin || stdin.destroyed || stdin.writableEnded) return false
          stdin.write(line)
          return true
        },
        endLifeline() { child.stdin?.end() },
        signalSupervisor(sig) { return child.kill(sig) },
        onStdout(cb) { child.stdout?.on('data', (c: Buffer) => { cb(new Uint8Array(c)); port.tap?.(new Uint8Array(c)) }) },
        onClose(cb) { child.on('close', (code, signal) => cb(code, signal)) },
        onError(cb) { child.on('error', (err: Error) => cb(err, spawned ? 'io' : 'supervisor-not-started')) },
      }
    },
  }
  return port
}

const TIMERS = { stopGraceMs: 700, termGraceMs: 700, killWaitMs: 700 } // supervisor ladder: 200 ms per step

interface Rig {
  port: RealPort
  helper: ReturnType<typeof createSupHelper>
  log: string[]
  text(): string
  /** resolves with the terminal event name when close or error arrives (rejects after timeoutMs) */
  terminal(timeoutMs?: number): Promise<string>
  raw(): ChildProcess
}

function rig(fixtureArgs: string[], extra: { groupBeforeReap?: boolean; supervisorPath?: string } = {}): Rig {
  const port = realPort()
  const helper = createSupHelper({
    port, supervisorPath: extra.supervisorPath ?? BIN, helperPath: process.execPath, helperArgs: [FIXTURE, ...fixtureArgs],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timers: TIMERS, groupBeforeReap: extra.groupBeforeReap,
  })
  const log: string[] = []
  const chunks: string[] = []
  let resolveTerminal: (s: string) => void = () => undefined
  const done = new Promise<string>((resolve) => { resolveTerminal = resolve })
  helper.on('spawn', () => log.push('spawn'))
  helper.stdout?.on('data', (d: Buffer | string) => { chunks.push(String(d)); log.push('data') })
  helper.on('error', (e: Error) => { log.push(`error:${e.message}`); resolveTerminal('error') })
  helper.on('close', (c: number | null, s: string | null) => { log.push(`close:${c}:${s}`); resolveTerminal('close') })
  return {
    port, helper, log,
    text: () => chunks.join(''),
    terminal: (timeoutMs = 15000) => Promise.race([
      done,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error(`no terminal event; log=${JSON.stringify(log)}`)), timeoutMs).unref()),
    ]),
    raw: () => port.children[0]!,
  }
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 20))
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const closes = (r: Rig): string[] => r.log.filter((l) => l.startsWith('close'))
const errors = (r: Rig): string[] => r.log.filter((l) => l.startsWith('error'))

// ---- tests ----

t('normal output and exit 0: sanitized lines, flushed tail, close(0, null) once', async () => {
  const r = rig(['print-exit', '0'])
  assert.equal(await r.terminal(), 'close')
  assert.deepEqual(closes(r), ['close:0:null'])
  assert.equal(r.log.filter((l) => l === 'spawn').length, 1)
  assert.equal(errors(r).length, 0)
  assert.ok(r.text().includes('INFO: 30 fps\n'), JSON.stringify(r.text()))
  assert.ok(r.text().endsWith('tail-without-newline\n'), JSON.stringify(r.text()))
  assert.equal(r.helper.phase, 'closed')
  assert.deepEqual(r.helper.diagnostics().violations, [])
})

t('exit 7 is reported as close(7, null)', async () => {
  const r = rig(['print-exit', '7'])
  assert.equal(await r.terminal(), 'close')
  assert.deepEqual(closes(r), ['close:7:null'])
})

t('negative control: exit 0 and exit 7 are distinguishable', async () => {
  const a = rig(['print-exit', '0'])
  const b = rig(['print-exit', '7'])
  await Promise.all([a.terminal(), b.terminal()])
  assert.notDeepEqual(closes(a), closes(b))
})

t('quiet helper stopped by kill(SIGINT): ends promptly, close after the supervisor ladder INT step, no SIGKILL', async () => {
  const beat = join(TMP, `beat-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
  const r = rig(['quiet', '20000', beat])
  await until(() => r.log.includes('spawn'))
  await until(() => existsSync(beat) && statSync(beat).size > 0) // handlers are installed once the helper beats
  const began = Date.now()
  assert.equal(r.helper.kill('SIGINT'), true)
  assert.equal(await r.terminal(8000), 'close')
  assert.ok(Date.now() - began < 3000, `took ${Date.now() - began} ms`)
  assert.deepEqual(closes(r), ['close:0:null'])
})

t('helper ignoring INT is ended by the supervisor ladder at TERM', async () => {
  const r = rig(['ignore-int', '20000'])
  await until(() => r.log.includes('data')) // READY line: the helper's signal handlers are installed
  r.helper.kill('SIGINT')
  assert.equal(await r.terminal(8000), 'close')
  assert.deepEqual(closes(r), ['close:null:SIGTERM'])
})

t('helper ignoring INT and TERM is ended by the supervisor ladder with SIGKILL outcome', async () => {
  const r = rig(['ignore-all', '20000'])
  await until(() => r.log.includes('data')) // READY line: the helper's signal handlers are installed
  const began = Date.now()
  r.helper.kill('SIGINT')
  assert.equal(await r.terminal(8000), 'close')
  assert.deepEqual(closes(r), ['close:null:SIGKILL'])
  assert.ok(Date.now() - began < 5000, `took ${Date.now() - began} ms`)
  // the adapter itself never sent anything but STOP on the lifeline and never a signal to the supervisor
  assert.equal(r.helper.kill('SIGKILL'), false)
})

t('lifeline loss (stdin EOF on the supervisor) stops a running helper', async () => {
  const beat = join(TMP, `beat-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
  const r = rig(['quiet', '20000', beat])
  await until(() => r.log.includes('spawn'))
  await until(() => existsSync(beat) && statSync(beat).size > 0) // handlers are installed once the helper beats
  r.raw().stdin?.end()
  assert.equal(await r.terminal(8000), 'close')
  assert.deepEqual(closes(r), ['close:0:null'])
})

t('--group-before-reap smoke: a normal run still closes cleanly', async () => {
  const r = rig(['print-exit', '0'], { groupBeforeReap: true })
  assert.equal(await r.terminal(), 'close')
  assert.deepEqual(closes(r), ['close:0:null'])
  assert.deepEqual(r.helper.diagnostics().violations, [])
})

t('cancel before hello: refused, no helper ever started (marker absent), error once, no spawn, no close', async () => {
  const marker = join(TMP, 'cancel-before-hello.marker')
  const r = rig(['marker', marker, '20000'])
  r.helper.kill('SIGINT') // synchronously, before any supervisor output could have been read
  assert.equal(await r.terminal(8000), 'error')
  await sleep(300)
  assert.equal(existsSync(marker), false, 'helper must never have started')
  assert.equal(r.log.filter((l) => l === 'spawn').length, 0)
  assert.equal(closes(r).length, 0)
  assert.equal(errors(r).length, 1)
  assert.equal(r.helper.phase, 'failed')
})

t('cancel right after hello (GO and STOP back to back): exactly one terminal event and the helper does not survive', async () => {
  const marker = join(TMP, 'cancel-before-started.marker')
  const r = rig(['marker', marker, '20000'])
  let cancelled = false
  r.port.tap = (chunk) => {
    if (!cancelled && Buffer.from(chunk).toString().includes('HELLO')) { cancelled = true; r.helper.kill('SIGINT') }
  }
  const kind = await r.terminal(10000)
  await sleep(300)
  const started = existsSync(marker)
  console.log(`# cancel-before-started: terminal=${kind} helperStarted=${started} log=${JSON.stringify(r.log)}`)
  assert.equal(closes(r).length + errors(r).length, 1)
  if (kind === 'close') assert.equal(started, true)
  else assert.equal(r.log.filter((l) => l === 'spawn').length === 0 || started, true)
})

t('supervisor killed through its handle: quarantine, error once, never close (survival of the helper is only recorded)', async () => {
  const beat = join(TMP, 'sup-killed.beat')
  const r = rig(['quiet', '6000', beat])
  await until(() => r.log.includes('spawn'))
  await until(() => existsSync(beat) && statSync(beat).size > 0)
  r.raw().kill('SIGKILL') // the child handle this test spawned
  assert.equal(await r.terminal(8000), 'error')
  assert.equal(r.helper.phase, 'quarantined')
  assert.equal(closes(r).length, 0)
  assert.equal(r.helper.kill('SIGINT'), false)
  assert.equal(r.helper.kill('SIGTERM'), false)
  const size1 = statSync(beat).size
  await sleep(1200)
  const size2 = statSync(beat).size
  console.log(`# supervisor SIGKILLed: helper heartbeat ${size1} -> ${size2} bytes (${size2 > size1 ? 'helper still running' : 'helper stopped'}); fixture self-limits at 6 s`)
  assert.equal(closes(r).length, 0)
  assert.equal(errors(r).length, 1)
})

t('flood output is bounded: close(0), dropped reported, delivered text within the supervisor cap', async () => {
  const r = rig(['flood', '12'])
  assert.equal(await r.terminal(40000), 'close')
  assert.deepEqual(closes(r), ['close:0:null'])
  assert.ok(r.text().length <= 8 * 1024 * 1024, `delivered ${r.text().length}`)
  assert.ok(r.text().length > 1024 * 1024, 'a substantial part of the output arrives')
  assert.ok(r.helper.diagnostics().dropped.bytes > 0, JSON.stringify(r.helper.diagnostics()))
  assert.deepEqual(r.helper.diagnostics().violations, [])
})

t('the binary refuses --tty-int as usage (removed from the supported surface)', async () => {
  const child = nodeSpawn(BIN, ['--tty-int', '--', process.execPath], { stdio: ['pipe', 'pipe', 'ignore'] })
  const chunks: Buffer[] = []
  child.stdout?.on('data', (c: Buffer) => chunks.push(c))
  child.stdin?.on('error', () => undefined)
  const code = await new Promise<number | null>((resolve) => {
    child.on('close', (c) => resolve(c))
    setTimeout(() => { child.kill('SIGTERM') }, 8000).unref()
  })
  const out = Buffer.concat(chunks).toString()
  assert.equal(code, 64)
  assert.match(out, /REFUSED reason=usage/)
})

t('golden: the real binary stream parses without violation (normal run)', async () => {
  const child = nodeSpawn(BIN, ['--int-ms', '200', '--term-ms', '200', '--kill-ms', '200', '--', process.execPath, FIXTURE, 'print-exit', '3'], { stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin?.on('error', () => undefined)
  child.stdin?.write('GO\n')
  const parser = new SupProtocolParser()
  const events: SupEvent[] = []
  child.stdout?.on('data', (c: Buffer) => events.push(...parser.push(new Uint8Array(c))))
  await new Promise<void>((resolve) => { child.on('close', () => resolve()); setTimeout(() => child.kill('SIGTERM'), 10000).unref() })
  assert.equal(parser.failed, false, JSON.stringify(events.filter((e) => e.type === 'violation')))
  const types = events.map((e) => e.type)
  assert.equal(types[0], 'hello')
  assert.equal(types[1], 'started')
  assert.equal(types[types.length - 1], 'end')
  const outcome = events.find((e) => e.type === 'exited') as { code: number } | undefined
  assert.equal(outcome?.code, 3)
})

t('golden: cancel before GO parses as hello, refused cancelled, end', async () => {
  const child = nodeSpawn(BIN, ['--', process.execPath, FIXTURE, 'print-exit', '0'], { stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin?.on('error', () => undefined)
  child.stdin?.write('STOP\n')
  const parser = new SupProtocolParser()
  const events: SupEvent[] = []
  child.stdout?.on('data', (c: Buffer) => events.push(...parser.push(new Uint8Array(c))))
  await new Promise<void>((resolve) => { child.on('close', () => resolve()); setTimeout(() => child.kill('SIGTERM'), 10000).unref() })
  assert.equal(parser.failed, false)
  assert.deepEqual(events.map((e) => e.type), ['hello', 'refused', 'end'])
  assert.equal((events[1] as { reason: string }).reason, 'cancelled')
})

t('buildSupArgs output is accepted by the binary (no usage refusal for min timers)', async () => {
  const args = buildSupArgs({ helperPath: process.execPath, helperArgs: [FIXTURE, 'print-exit', '0'], timers: { stopGraceMs: 0, termGraceMs: 0, killWaitMs: 0 } })
  const child = nodeSpawn(BIN, args, { stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin?.on('error', () => undefined)
  child.stdin?.write('GO\n')
  const chunks: Buffer[] = []
  child.stdout?.on('data', (c: Buffer) => chunks.push(c))
  await new Promise<void>((resolve) => { child.on('close', () => resolve()); setTimeout(() => child.kill('SIGTERM'), 10000).unref() })
  const out = Buffer.concat(chunks).toString('latin1')
  assert.ok(out.startsWith('HELLO v1\n'))
  assert.equal(out.includes('REFUSED'), false)
})

t('fixture sanity: the fixture file exists and is readable (guards against a silently skipped path)', async () => {
  assert.ok(readFileSync(FIXTURE, 'utf8').includes('HARD_LIMIT_MS'))
})

// ---- wave 16: typed supervisor-not-started errors through the real node child_process port (no binary needed) ----

test('wave16 real port: a nonexistent supervisor path errors before spawn and is tagged supervisor-not-started', async () => {
  const port = realPort()
  const handle = port.spawn({ executable: join(TMP, 'no-such-dir', 'no-such-dwsup'), args: [], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })
  const seen = await new Promise<{ kind: string | undefined; code: unknown }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no error event')), 10000)
    timer.unref()
    handle.onError((err, kind) => { clearTimeout(timer); resolve({ kind, code: (err as NodeJS.ErrnoException).code }) })
    handle.onClose(() => undefined)
  })
  assert.equal(seen.kind, 'supervisor-not-started')
  assert.equal(seen.code, 'ENOENT')
})

test('wave16 real port: an error after the process spawned is tagged io', async () => {
  const ac = new AbortController()
  const port = realPort(ac.signal)
  const handle = port.spawn({ executable: process.execPath, args: ['-e', 'setTimeout(()=>{},3000)'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })
  const child = port.children[0]!
  const seen = await new Promise<string | undefined>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no error event')), 10000)
    timer.unref()
    handle.onError((_err, kind) => { clearTimeout(timer); resolve(kind) })
    handle.onClose(() => undefined)
    child.once('spawn', () => ac.abort())
  })
  assert.equal(seen, 'io')
})

test('wave16 adapter over the real port: nonexistent supervisor is proven not started: failed, error once, no spawn, no close', async () => {
  const r = rig(['print-exit', '0'], { supervisorPath: join(TMP, 'no-such-dir', 'no-such-dwsup') })
  assert.equal(await r.terminal(), 'error')
  await sleep(200) // node still emits a close after the error; it must be ignored
  assert.equal(r.helper.phase, 'failed')
  assert.equal(errors(r).length, 1)
  assert.equal(closes(r).length, 0)
  assert.equal(r.log.filter((l) => l === 'spawn').length, 0)
})
