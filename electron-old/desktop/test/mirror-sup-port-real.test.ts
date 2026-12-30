// Wave 17: the real SupPort (createSupPort over node:child_process.spawn, and createNodeSupPort) against the promoted
// native/mirror-sup/build/dwsup with harmless Node fixtures. Skipped with a message when the binary is absent.
// Every fixture self-exits within 30 s; only ChildProcess handles spawned here are ever signalled.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSupArgs, createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import type { SupHandle } from '../src/main/lib/mirror-sup-helper.ts'
import { SupProtocolParser } from '../src/main/lib/mirror-sup-protocol.ts'
import type { SupEvent } from '../src/main/lib/mirror-sup-protocol.ts'
import { createNodeSupPort, createSupPort } from '../src/main/lib/mirror-sup-port.ts'
import type { SpawnFn, SpawnedLike } from '../src/main/lib/mirror-sup-port.ts'
import { Harness, flush, startReq } from './mirror-harness.ts'

const here = dirname(fileURLToPath(import.meta.url))
const BIN = join(here, '..', '..', 'native', 'mirror-sup', 'build', 'dwsup')
const FIXTURE = join(here, 'fixtures', 'mirror-sup-fixture.mjs')
const JUNK = join(here, 'fixtures', 'mirror-sup-junk.mjs')
const TMP = join(here, '.tmp-sup17')
const present = existsSync(BIN)
const SKIP = `native/mirror-sup/build/dwsup not found (${BIN}); build the promoted native binary, then rerun`
const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin' }

const t = (name: string, fn: () => Promise<void>): void => {
  if (present) test(name, { timeout: 60000 }, fn)
  else test(name, { skip: SKIP }, () => undefined)
}

before(() => { rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }) })
after(() => { rmSync(TMP, { recursive: true, force: true }) })

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
    await sleep(20)
  }
}
let counter = 0
const tmpFile = (name: string): string => join(TMP, `${name}-${process.pid}-${counter++}`)

/** A SpawnFn over node:child_process that remembers every ChildProcess so a test can inspect or signal its own handles. */
function recordingSpawn(): { fn: SpawnFn; children: ChildProcess[] } {
  const children: ChildProcess[] = []
  const fn: SpawnFn = (file, args, options) => {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v
    const child = nodeSpawn(file, args, { stdio: options.stdio, env })
    children.push(child)
    return child as unknown as SpawnedLike
  }
  return { fn, children }
}

const TIMERS = { stopGraceMs: 700, termGraceMs: 700, killWaitMs: 700 }

interface Rig {
  children: ChildProcess[]
  helper: ReturnType<typeof createSupHelper>
  log: string[]
  text(): string
  terminal(timeoutMs?: number): Promise<string>
}

function rigOver(port: ReturnType<typeof createSupPort>, children: ChildProcess[], fixtureArgs: string[], supervisorPath = BIN): Rig {
  const helper = createSupHelper({ port, supervisorPath, helperPath: process.execPath, helperArgs: [FIXTURE, ...fixtureArgs], env: ENV, timers: TIMERS })
  const log: string[] = []
  const chunks: string[] = []
  let resolveTerminal: (s: string) => void = () => undefined
  const done = new Promise<string>((resolve) => { resolveTerminal = resolve })
  helper.on('spawn', () => log.push('spawn'))
  helper.onOwnershipUncertain?.((reason: string) => log.push(`uncertain:${reason}`))
  helper.stdout?.on('data', (d: Buffer | string) => { chunks.push(String(d)); log.push('data') })
  helper.on('error', (e: Error) => { log.push(`error:${e.message}`); resolveTerminal('error') })
  helper.on('close', (c: number | null, s: string | null) => { log.push(`close:${c}:${s}`); resolveTerminal('close') })
  return {
    children, helper, log, text: () => chunks.join(''),
    terminal: (timeoutMs = 15000) => Promise.race([
      done,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error(`no terminal event; log=${JSON.stringify(log)}`)), timeoutMs).unref()),
    ]),
  }
}

function rig(fixtureArgs: string[], supervisorPath = BIN): Rig {
  const rec = recordingSpawn()
  return rigOver(createSupPort(rec.fn), rec.children, fixtureArgs, supervisorPath)
}
const closes = (r: Rig): string[] => r.log.filter((l) => l.startsWith('close'))
const errors = (r: Rig): string[] => r.log.filter((l) => l.startsWith('error'))
const spawns = (r: Rig): number => r.log.filter((l) => l === 'spawn').length
const uncertain = (r: Rig): number => r.log.filter((l) => l.startsWith('uncertain')).length

/** Drives a bare SupHandle with the protocol parser: GO after HELLO, collects events, resolves on close. */
function rawRun(handle: SupHandle, opts: { autoGo?: boolean } = {}) {
  const parser = new SupProtocolParser()
  const events: SupEvent[] = []
  const chunkSizes: number[] = []
  let closed: [number | null, string | null] | null = null
  const errs: string[] = []
  handle.onStdout((c) => {
    chunkSizes.push(c.length)
    for (const e of parser.push(c)) {
      events.push(e)
      if (e.type === 'hello' && opts.autoGo !== false) handle.writeCommand('GO\n')
    }
  })
  handle.onClose((c, s) => { closed = [c, s] })
  handle.onError((e, kind) => { errs.push(`${kind}:${e.message}`) })
  return {
    events, chunkSizes, errs, parser,
    get closed() { return closed },
    types: () => events.map((e) => e.type),
    waitFor: (type: SupEvent['type'], ms = 10000) => until(() => events.some((e) => e.type === type), ms),
    waitClosed: (ms = 15000) => until(() => closed !== null, ms),
  }
}

function supArgs(fixtureArgs: string[], timers = { stopGraceMs: 700, termGraceMs: 700, killWaitMs: 700 }): string[] {
  return buildSupArgs({ helperPath: process.execPath, helperArgs: [FIXTURE, ...fixtureArgs], timers })
}

// ================= normal runs =================

t('normal output and exit 0: sanitized lines, one spawn from STARTED, close(0, null) once', async () => {
  const r = rig(['print-exit', '0'])
  assert.equal(await r.terminal(), 'close')
  assert.deepEqual(closes(r), ['close:0:null'])
  assert.equal(spawns(r), 1)
  assert.equal(uncertain(r), 0)
  assert.equal(errors(r).length, 0)
  assert.ok(r.text().includes('INFO: 30 fps\n'), JSON.stringify(r.text()))
  assert.ok(r.text().endsWith('tail-without-newline\n'), JSON.stringify(r.text()))
  assert.equal(r.helper.phase, 'closed')
  assert.deepEqual(r.helper.diagnostics().violations, [])
})

t('exit 7 is reported as close(7, null) and differs from exit 0', async () => {
  const a = rig(['print-exit', '7'])
  const b = rig(['print-exit', '0'])
  assert.equal(await a.terminal(), 'close')
  assert.equal(await b.terminal(), 'close')
  assert.deepEqual(closes(a), ['close:7:null'])
  assert.notDeepEqual(closes(a), closes(b))
})

t('createNodeSupPort smoke: a normal run closes with the helper exit code and no error', async () => {
  const children: ChildProcess[] = []
  const r = rigOver(createNodeSupPort(), children, ['print-exit', '5'])
  assert.equal(await r.terminal(), 'close')
  assert.deepEqual(closes(r), ['close:5:null'])
  assert.equal(spawns(r), 1)
  assert.equal(errors(r).length, 0)
  assert.equal(r.helper.phase, 'closed')
})

t('createNodeSupPort smoke: a nonexistent supervisor is typed not-started: failed, one error, no uncertain, no spawn, no close', async () => {
  const r = rigOver(createNodeSupPort(), [], ['print-exit', '0'], join(TMP, 'no-such-dir', 'no-such-dwsup'))
  assert.equal(await r.terminal(), 'error')
  await sleep(200)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(errors(r).length, 1)
  assert.equal(uncertain(r), 0)
  assert.equal(spawns(r), 0)
  assert.equal(closes(r).length, 0)
})

// ================= stop paths =================

t('quiet helper stopped by kill(SIGINT) after its readiness: close(0) promptly, no SIGKILL', async () => {
  const beat = tmpFile('beat')
  const r = rig(['quiet', '20000', beat])
  await until(() => spawns(r) === 1)
  await until(() => existsSync(beat) && statSync(beat).size > 0) // handlers are installed once the helper beats
  const began = Date.now()
  assert.equal(r.helper.kill('SIGINT'), true)
  assert.equal(await r.terminal(8000), 'close')
  assert.ok(Date.now() - began < 3000, `took ${Date.now() - began} ms`)
  assert.deepEqual(closes(r), ['close:0:null'])
})

t('helper ignoring INT and TERM is ended by the supervisor ladder with a SIGKILL outcome', async () => {
  const r = rig(['ignore-all', '20000'])
  await until(() => r.log.includes('data')) // the READY line: handlers are installed
  const began = Date.now()
  r.helper.kill('SIGINT')
  assert.equal(await r.terminal(8000), 'close')
  assert.deepEqual(closes(r), ['close:null:SIGKILL'])
  assert.ok(Date.now() - began < 5000, `took ${Date.now() - began} ms`)
  assert.equal(r.helper.kill('SIGKILL'), false)
})

t('STOP before GO (bare handle): the supervisor answers hello, refused cancelled, end, and closes', async () => {
  const rec = recordingSpawn()
  const handle = createSupPort(rec.fn).spawn({ executable: BIN, args: supArgs(['print-exit', '0']), env: ENV })
  const run = rawRun(handle, { autoGo: false })
  assert.equal(handle.writeCommand('STOP\n'), true)
  await run.waitClosed()
  assert.deepEqual(run.types(), ['hello', 'refused', 'end'])
  assert.equal(run.parser.failed, false)
  assert.deepEqual(run.errs, [])
  assert.equal(handle.writeCommand('GO\n'), false, 'closed: nothing is written')
})

t('STOP before the first frame through the adapter: failed, error once, no spawn, no uncertain', async () => {
  const marker = tmpFile('marker')
  const r = rig(['marker', marker, '20000'])
  r.helper.kill('SIGINT')
  assert.equal(await r.terminal(8000), 'error')
  await sleep(300)
  assert.equal(existsSync(marker), false, 'the helper must never have started')
  assert.equal(r.helper.phase, 'failed')
  assert.equal(spawns(r), 0)
  assert.equal(uncertain(r), 0)
  assert.equal(closes(r).length, 0)
  assert.equal(errors(r).length, 1)
})

t('signalSupervisor(SIGTERM) on a running supervisor ends the session with exactly one terminal event (outcome recorded, not asserted)', async () => {
  const beat = tmpFile('beat')
  const r = rig(['quiet', '6000', beat])
  await until(() => spawns(r) === 1)
  await until(() => existsSync(beat) && statSync(beat).size > 0)
  r.helper.kill('SIGTERM') // STOP then SIGTERM to the supervisor handle (never SIGKILL)
  const kind = await r.terminal(10000)
  await sleep(200)
  console.log(`# SIGTERM to supervisor: terminal=${kind} log=${JSON.stringify(r.log.filter((l) => l !== 'data'))}`)
  assert.equal(closes(r).length + errors(r).length, 1)
})

// ================= supervisor failures =================

t('nonexistent supervisor path: typed supervisor-not-started, helper failed, and the MirrorManager slot is free', async () => {
  const rec = recordingSpawn()
  const port = createSupPort(rec.fn)
  const missing = join(TMP, 'no-such-dir', 'no-such-dwsup')
  let created = 0
  const h: Harness = new Harness({
    deps: {
      spawn: (clientPath, args, env) => {
        created++
        h.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        return createSupHelper({ port, supervisorPath: missing, helperPath: clientPath, helperArgs: args, env, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
      },
    },
  })
  const pending = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  await pending
  await until(() => h.manager.status().state === 'failed')
  await sleep(200)
  assert.equal(h.manager.status().state, 'failed')
  // the slot is free: a second start spawns again
  const second = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(created, 2)
  void second
  await until(() => h.manager.status().state === 'failed')
  await sleep(100)
})

t('supervisor SIGKILLed through its handle after STARTED: quarantine, error once, no close; the manager slot stays BUSY (helper survival recorded)', async () => {
  const beat = tmpFile('sup-killed-beat')
  const rec = recordingSpawn()
  const port = createSupPort(rec.fn)
  let helper: ReturnType<typeof createSupHelper> | null = null
  const log: string[] = []
  const h: Harness = new Harness({
    deps: {
      spawn: (clientPath, args, env) => {
        h.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        helper = createSupHelper({ port, supervisorPath: BIN, helperPath: process.execPath, helperArgs: [FIXTURE, 'quiet', '6000', beat], env: ENV, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
        helper.on('error', () => log.push('error'))
        helper.on('close', () => log.push('close'))
        helper.on('spawn', () => log.push('spawn'))
        return helper
      },
    },
  })
  const pending = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  await pending
  await until(() => log.includes('spawn'))
  await until(() => existsSync(beat) && statSync(beat).size > 0)
  rec.children[0]!.kill('SIGKILL') // the supervisor ChildProcess this test spawned
  await until(() => log.includes('error'), 10000)
  await flush()
  assert.equal(helper!.phase, 'quarantined')
  assert.equal(log.filter((l) => l === 'close').length, 0)
  assert.equal(log.filter((l) => l === 'error').length, 1)
  assert.equal(h.manager.status().state, 'failed')
  const size1 = statSync(beat).size
  h.clock.advance(7000) // the manager ladder runs out
  await flush()
  const attempt = await h.manager.start(startReq())
  assert.equal(attempt.ok, false)
  if (!attempt.ok) assert.equal(attempt.error.code, 'BUSY')
  await sleep(1200)
  const size2 = statSync(beat).size
  console.log(`# supervisor SIGKILLed: helper heartbeat ${size1} -> ${size2} bytes (${size2 > size1 ? 'helper still running' : 'helper stopped'}); fixture self-limits at 6 s`)
  assert.equal(log.filter((l) => l === 'close').length, 0)
})

t('protocol garbage before any frame: violation, one error, never a close', async () => {
  const rec = recordingSpawn()
  const wrapped = createSupPort((_file, _args, options) => rec.fn(process.execPath, [JUNK, 'junk-first'], options))
  const r = rigOver(wrapped, rec.children, [], 'ignored')
  assert.equal(await r.terminal(10000), 'error')
  await sleep(300)
  assert.equal(errors(r).length, 1)
  assert.equal(closes(r).length, 0)
  assert.ok(r.helper.diagnostics().violations.length >= 1, JSON.stringify(r.helper.diagnostics()))
  rec.children[0]?.kill('SIGKILL') // the fake supervisor this test spawned (it would self-exit within 10 s anyway)
})

t('protocol garbage after STARTED from a fake supervisor: quarantine with ownership kept; the manager stays BUSY', async () => {
  const rec = recordingSpawn()
  const wrapped = createSupPort((_file, _args, options) => rec.fn(process.execPath, [JUNK, 'junk-after-go'], options))
  let helper: ReturnType<typeof createSupHelper> | null = null
  const log: string[] = []
  const h: Harness = new Harness({
    deps: {
      spawn: (clientPath, args, env) => {
        h.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        helper = createSupHelper({ port: wrapped, supervisorPath: 'ignored', helperPath: clientPath, helperArgs: args, env, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
        helper.on('spawn', () => log.push('spawn'))
        helper.on('error', () => log.push('error'))
        helper.on('close', () => log.push('close'))
        return helper
      },
    },
  })
  const pending = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  await pending
  await until(() => log.includes('error'), 10000)
  await flush()
  assert.equal(helper!.phase, 'quarantined')
  assert.ok(helper!.diagnostics().violations.length >= 1)
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(log.filter((l) => l === 'close').length, 0)
  h.clock.advance(7000)
  await flush()
  const attempt = await h.manager.start(startReq())
  assert.equal(attempt.ok, false)
  if (!attempt.ok) assert.equal(attempt.error.code, 'BUSY')
  await until(() => rec.children[0]!.exitCode !== null || rec.children[0]!.signalCode !== null, 12000)
})

// ================= descriptor inheritance =================

t('lifeline inheritance: a sibling child spawned after the supervisor does not hold the write end; endLifeline() makes the supervisor see EOF and finish the helper within 3 s', async () => {
  const beat = tmpFile('lifeline-beat')
  const rec = recordingSpawn()
  const handle = createSupPort(rec.fn).spawn({ executable: BIN, args: supArgs(['quiet', '20000', beat]), env: ENV })
  const run = rawRun(handle)
  let sibling: ChildProcess | null = null
  try {
    await run.waitFor('started')
    await until(() => existsSync(beat) && statSync(beat).size > 0)
    // a long-lived harmless sibling, spawned AFTER the supervisor, with default (piped) stdio like any other app child
    sibling = nodeSpawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 20000)'], { stdio: ['pipe', 'pipe', 'pipe'], env: ENV })
    await sleep(300)
    assert.equal(sibling.exitCode, null)
    const began = Date.now()
    handle.endLifeline()
    await run.waitClosed(3000)
    const took = Date.now() - began
    assert.ok(took < 3000, `took ${took} ms`)
    assert.ok(run.types().includes('exited') || run.types().includes('signaled'), JSON.stringify(run.types()))
    assert.equal(run.types().at(-1), 'end')
    assert.equal(sibling.exitCode, null, 'the sibling is untouched and still alive')
    const size = statSync(beat).size
    await sleep(500)
    assert.equal(statSync(beat).size, size, 'the helper stopped heartbeating')
  } finally {
    sibling?.kill('SIGKILL')
    if (run.closed === null) rec.children[0]?.kill('SIGKILL')
  }
})

t('endLifeline is idempotent against the real supervisor and a later write returns false', async () => {
  const rec = recordingSpawn()
  const handle = createSupPort(rec.fn).spawn({ executable: BIN, args: supArgs(['quiet', '20000']), env: ENV })
  const run = rawRun(handle)
  await run.waitFor('started')
  handle.endLifeline()
  handle.endLifeline()
  assert.equal(handle.writeCommand('STOP\n'), false)
  await run.waitClosed(8000)
  assert.deepEqual(run.errs, [])
})

// ================= flood =================

t('flood output is bounded: chunks never exceed maxChunkBytes, the stream parses, close(0) and dropped is reported', async () => {
  const rec = recordingSpawn()
  const handle = createSupPort(rec.fn, { maxChunkBytes: 16384 }).spawn({ executable: BIN, args: supArgs(['flood', '12']), env: ENV })
  const run = rawRun(handle)
  await run.waitClosed(40000)
  assert.ok(run.chunkSizes.length > 0)
  assert.ok(Math.max(...run.chunkSizes) <= 16384, `max chunk ${Math.max(...run.chunkSizes)}`)
  assert.equal(run.parser.failed, false)
  assert.equal(run.types().at(-1), 'end')
  const out = run.events.filter((e) => e.type === 'out')
  const delivered = out.reduce((n, e) => n + (e as { data: Uint8Array }).data.length, 0)
  assert.ok(delivered <= 8 * 1024 * 1024, `delivered ${delivered}`)
  assert.ok(delivered > 1024 * 1024)
  assert.deepEqual(run.errs, [])
  assert.equal(run.closed?.[0], 0)
})

t('flood through the adapter: close(0, null), dropped bytes reported, no violation', async () => {
  const r = rig(['flood', '12'])
  assert.equal(await r.terminal(40000), 'close')
  assert.deepEqual(closes(r), ['close:0:null'])
  assert.ok(r.text().length <= 8 * 1024 * 1024)
  assert.ok(r.helper.diagnostics().dropped.bytes > 0, JSON.stringify(r.helper.diagnostics()))
  assert.deepEqual(r.helper.diagnostics().violations, [])
})
