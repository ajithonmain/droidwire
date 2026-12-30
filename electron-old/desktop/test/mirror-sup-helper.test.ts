import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSupArgs, createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import type { SupHelperOptions } from '../src/main/lib/mirror-sup-helper.ts'
import { FakePort, T, cat, enc } from './fixtures/mirror-sup-fakes.ts'

const TIMERS = { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 }

function make(over: Partial<SupHelperOptions> = {}) {
  const port = new FakePort()
  const helper = createSupHelper({
    port, supervisorPath: '/sup/dwsup', helperPath: '/pin/scrcpy', helperArgs: ['--a', 'b c'],
    env: { ADB: '/pin/adb' }, timers: TIMERS, ...over,
  })
  const log: string[] = []
  const lines: unknown[] = []
  helper.on('spawn', () => log.push('spawn'))
  helper.on('error', (e: Error) => log.push(`error:${e.message}`))
  helper.on('close', (c: number | null, s: string | null) => log.push(`close:${c}:${s}`))
  helper.stdout?.on('data', (d: Buffer | string) => { lines.push(d); log.push(`data:${String(d)}`) })
  const sup = port.sup
  const count = (prefix: string): number => log.filter((l) => l === prefix || l.startsWith(`${prefix}:`)).length
  const text = (): string => lines.map((l) => String(l)).join('')
  return { port, helper, sup, log, lines, count, text }
}
type Rig = ReturnType<typeof make>

/** hello + started */
function up(r: Rig, pid = 777): void { r.sup.feed(T.hello(), T.started(pid)) }
/** a normal terminal sequence delivered by the supervisor, then its process close */
function finish(r: Rig, outcome: Uint8Array, code: number | null = 0, signal: string | null = null): void {
  r.sup.feed(outcome, T.end())
  r.sup.closeProcess(code, signal)
}
function terminals(r: Rig): number { return r.count('close') + r.count('error') }

// ---- buildSupArgs ----

test('buildSupArgs: timers reduced by 500 ms, floor 100, then -- helper and its args', () => {
  const a = buildSupArgs({ helperPath: '/pin/scrcpy', helperArgs: ['--x', 'y'], timers: TIMERS })
  assert.deepEqual(a, ['--int-ms', '1500', '--term-ms', '1500', '--kill-ms', '1500', '--', '/pin/scrcpy', '--x', 'y'])
})

test('buildSupArgs: floor of 100 for small, zero and exactly-600 values', () => {
  for (const [input, expected] of [[0, '100'], [100, '100'], [599, '100'], [600, '100'], [601, '101'], [700, '200']] as const) {
    const a = buildSupArgs({ helperPath: '/h', helperArgs: [], timers: { stopGraceMs: input, termGraceMs: input, killWaitMs: input } })
    assert.deepEqual(a.slice(0, 6), ['--int-ms', expected, '--term-ms', expected, '--kill-ms', expected], `input ${input}`)
  }
})

test('buildSupArgs: each timer is mapped independently (int/term/kill order)', () => {
  const a = buildSupArgs({ helperPath: '/h', helperArgs: [], timers: { stopGraceMs: 3500, termGraceMs: 1000, killWaitMs: 2500 } })
  assert.deepEqual(a.slice(0, 6), ['--int-ms', '3000', '--term-ms', '500', '--kill-ms', '2000'])
})

test('buildSupArgs: --group-before-reap only when requested, placed before --', () => {
  const on = buildSupArgs({ helperPath: '/h', helperArgs: ['z'], timers: TIMERS, groupBeforeReap: true })
  assert.deepEqual(on, ['--int-ms', '1500', '--term-ms', '1500', '--kill-ms', '1500', '--group-before-reap', '--', '/h', 'z'])
  for (const flag of [undefined, false]) {
    const off = buildSupArgs({ helperPath: '/h', helperArgs: [], timers: TIMERS, groupBeforeReap: flag })
    assert.equal(off.includes('--group-before-reap'), false)
  }
})

test('buildSupArgs: never emits --tty-int as a supervisor option', () => {
  for (const g of [true, false]) {
    const a = buildSupArgs({ helperPath: '/h', helperArgs: ['--tty-int'], timers: TIMERS, groupBeforeReap: g })
    const sep = a.indexOf('--')
    assert.ok(sep > 0)
    assert.equal(a.slice(0, sep).includes('--tty-int'), false)
    assert.deepEqual(a.slice(sep + 1), ['/h', '--tty-int']) // the helper's own argument is untouched
  }
})

// ---- construction ----

test('construction spawns the supervisor with buildSupArgs, the given executable and env; nothing is written yet', () => {
  const r = make({ groupBeforeReap: true })
  assert.equal(r.port.specs.length, 1)
  const spec = r.port.specs[0]!
  assert.equal(spec.executable, '/sup/dwsup')
  assert.deepEqual(spec.args, buildSupArgs({ helperPath: '/pin/scrcpy', helperArgs: ['--a', 'b c'], timers: TIMERS, groupBeforeReap: true }))
  assert.deepEqual(spec.env, { ADB: '/pin/adb' })
  assert.deepEqual(r.sup.writes, [])
  assert.deepEqual(r.sup.signals, [])
})

test('HelperProcess surface: pid undefined, stderr null, stdout stream, phase starting', () => {
  const r = make()
  assert.equal(r.helper.pid, undefined)
  assert.equal(r.helper.stderr, null)
  assert.notEqual(r.helper.stdout, null)
  assert.equal(r.helper.phase, 'starting')
  assert.deepEqual(r.helper.diagnostics(), { dropped: { bytes: 0, chunks: 0 }, violations: [] })
})

test('a synchronous port throw propagates out of createSupHelper', () => {
  const port = new FakePort()
  port.throwOnSpawn = new Error('EACCES nope')
  assert.throws(() => createSupHelper({
    port, supervisorPath: '/sup/dwsup', helperPath: '/h', helperArgs: [], env: {}, timers: TIMERS,
  }), /EACCES nope/)
})

// ---- GO / hello / started ----

test('GO is sent only after hello, exactly once', () => {
  const r = make()
  assert.deepEqual(r.sup.writes, [])
  r.sup.feed(T.hello())
  assert.deepEqual(r.sup.writes, ['GO\n'])
  r.sup.feed(T.started())
  r.sup.feed(T.out('INFO: 1 fps\n'))
  assert.equal(r.sup.count('GO\n'), 1)
})

test('a second HELLO does not trigger a second GO (it is a violation)', () => {
  const r = make()
  r.sup.feed(T.hello(), T.hello())
  assert.equal(r.sup.count('GO\n'), 1)
  assert.equal(r.helper.diagnostics().violations.length, 1)
})

test('hello split across chunks still sends GO once', () => {
  const r = make()
  r.sup.feed('HELLO')
  assert.deepEqual(r.sup.writes, [])
  r.sup.feed(' v1\n')
  assert.deepEqual(r.sup.writes, ['GO\n'])
})

test('started emits spawn exactly once and moves phase to running; not before started', () => {
  const r = make()
  r.sup.feed(T.hello())
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.helper.phase, 'starting')
  r.sup.feed(T.started())
  assert.equal(r.count('spawn'), 1)
  assert.equal(r.helper.phase, 'running')
  r.sup.feed(T.started()) // violation, must not respawn
  assert.equal(r.count('spawn'), 1)
})

// ---- kill ----

test('kill SIGINT after started sends STOP once, even under repeated calls; returns true; phase stopping', () => {
  const r = make()
  up(r)
  for (let i = 0; i < 6; i++) assert.equal(r.helper.kill('SIGINT'), true)
  assert.equal(r.sup.count('STOP\n'), 1)
  assert.equal(r.helper.phase, 'stopping')
  assert.deepEqual(r.sup.signals, [])
  assert.equal(r.sup.endLifelineCalls, 0)
})

test('kill before hello: exactly one STOP overall, never a GO, nothing after hello adds more', () => {
  const r = make()
  r.helper.kill('SIGINT')
  r.helper.kill('SIGINT')
  r.sup.feed(T.hello())
  r.sup.feed(T.started())
  r.helper.kill('SIGINT')
  assert.equal(r.sup.count('STOP\n'), 1)
  assert.equal(r.sup.count('GO\n'), 0)
  assert.ok(r.sup.writes.every((w) => w === 'STOP\n'))
})

test('kill before hello then refused cancelled: error once, no spawn, no close, phase failed', () => {
  const r = make()
  r.helper.kill('SIGINT')
  r.sup.feed(T.hello(), T.refused('cancelled'), T.end())
  r.sup.closeProcess(0)
  assert.equal(r.count('error'), 1)
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('close'), 0)
  assert.equal(r.helper.phase, 'failed')
})

test('kill SIGTERM sends STOP first (if needed) then signalSupervisor at most once', () => {
  const r = make()
  up(r)
  assert.equal(typeof r.helper.kill('SIGTERM'), 'boolean')
  r.helper.kill('SIGTERM')
  r.helper.kill('SIGTERM')
  assert.deepEqual(r.sup.signals, ['SIGTERM'])
  assert.equal(r.sup.count('STOP\n'), 1)
  assert.equal(r.sup.writes[r.sup.writes.length - 1], 'STOP\n')
})

test('manager ladder order SIGINT -> SIGTERM -> SIGKILL: one STOP, one SIGTERM, SIGKILL forwarded as nothing', () => {
  const r = make()
  up(r)
  assert.equal(r.helper.kill('SIGINT'), true)
  r.helper.kill('SIGTERM')
  const writesBefore = [...r.sup.writes]
  const killResult = r.helper.kill('SIGKILL')
  assert.equal(killResult, false)
  assert.deepEqual(r.sup.writes, writesBefore)
  assert.deepEqual(r.sup.signals, ['SIGTERM'])
  assert.equal(r.sup.endLifelineCalls, 0)
})

test('kill SIGKILL does nothing at all and returns false, at every stage', () => {
  const r = make()
  assert.equal(r.helper.kill('SIGKILL'), false) // before hello
  r.sup.feed(T.hello())
  assert.equal(r.helper.kill('SIGKILL'), false) // after hello
  r.sup.feed(T.started())
  assert.equal(r.helper.kill('SIGKILL'), false) // running
  assert.equal(r.sup.count('STOP\n'), 0)
  assert.deepEqual(r.sup.signals, [])
  assert.equal(r.sup.endLifelineCalls, 0)
  assert.deepEqual(r.sup.writes, ['GO\n'])
})

test('SIGKILL is never forwarded after STOP and SIGTERM either (signals only ever SIGTERM)', () => {
  const r = make()
  up(r)
  for (const s of ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGKILL', 'SIGTERM', 'SIGINT'] as const) r.helper.kill(s)
  assert.ok(r.sup.signals.every((s) => s === 'SIGTERM'))
  assert.equal(r.sup.signals.length, 1)
})

test('kill with a closed lifeline (STOP not deliverable): STOP is still decided, so the lifeline is ended once (wave 16 rule 5)', () => {
  const r = make()
  up(r)
  r.sup.lifelineOpen = false
  r.helper.kill('SIGINT')
  assert.equal(r.sup.count('STOP\n'), 0)
  assert.equal(r.sup.attemptCount('STOP\n'), 1)
  assert.equal(r.sup.endLifelineCalls, 1)
  r.helper.kill('SIGINT')
  assert.equal(r.sup.attemptCount('STOP\n'), 1, 'STOP is attempted at most once')
  assert.deepEqual(r.sup.signals, [])
})

test('every supervisor stdin write is GO or STOP across a busy scenario', () => {
  const r = make()
  r.sup.feed(T.hello(), T.hello(), enc('garbage\n'))
  r.helper.kill('SIGINT')
  r.helper.kill('SIGTERM')
  r.helper.kill('SIGKILL')
  r.sup.closeProcess(1)
  assert.ok(r.sup.writes.every((w) => w === 'GO\n' || w === 'STOP\n'))
  assert.ok(r.sup.writes.filter((w) => w === 'GO\n').length <= 1)
})

// ---- outcomes and close ----

test('exited outcome: close(code, null) exactly once, only after outcome, end and the process close', () => {
  const r = make()
  up(r)
  r.sup.feed(T.exited(7))
  assert.equal(r.count('close'), 0)
  r.sup.feed(T.end())
  assert.equal(r.count('close'), 0, 'close waits for the supervisor process to close')
  r.sup.closeProcess(0)
  assert.deepEqual(r.log.filter((l) => l.startsWith('close')), ['close:7:null'])
  assert.equal(r.count('error'), 0)
  assert.equal(r.helper.phase, 'closed')
})

test('exited code 0 maps to close(0, null); supervisor exit code and signal do not leak', () => {
  const r = make()
  up(r)
  finish(r, T.exited(0), 70, 'SIGTERM')
  assert.deepEqual(r.log.filter((l) => l.startsWith('close')), ['close:0:null'])
})

test('signaled maps 2 INT, 15 TERM, 9 KILL, 1 HUP, otherwise SIG<n>', () => {
  const table: [number, string][] = [[2, 'SIGINT'], [15, 'SIGTERM'], [9, 'SIGKILL'], [1, 'SIGHUP'], [11, 'SIG11'], [6, 'SIG6'], [3, 'SIG3']]
  for (const [n, name] of table) {
    const r = make()
    up(r)
    finish(r, T.signaled(n, n === 11 ? 1 : 0))
    assert.deepEqual(r.log.filter((l) => l.startsWith('close')), [`close:null:${name}`], `sig ${n}`)
  }
})

test('close is emitted once even if the supervisor process reports close twice', () => {
  const r = make()
  up(r)
  finish(r, T.exited(0))
  r.sup.closeProcess(0)
  r.sup.closeProcess(1)
  assert.equal(r.count('close'), 1)
  assert.equal(terminals(r), 1)
})

test('a partial last line is flushed with a trailing newline before close', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('INFO: 9 fps\nunfinished tail'))
  assert.equal(r.text(), 'INFO: 9 fps\n')
  finish(r, T.exited(0))
  assert.equal(r.text(), 'INFO: 9 fps\nunfinished tail\n')
  const closeAt = r.log.findIndex((l) => l.startsWith('close'))
  const tailAt = r.log.findIndex((l) => l === 'data:unfinished tail\n')
  assert.ok(tailAt >= 0 && tailAt < closeAt)
})

test('no trailing newline is invented when there is no partial line', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('whole line\n'))
  finish(r, T.exited(0))
  assert.equal(r.text(), 'whole line\n')
})

test('output still arrives after STOP and before close', () => {
  const r = make()
  up(r)
  r.helper.kill('SIGINT')
  r.sup.feed(T.stop('command'), T.ladder('INT'), T.out('shutting down\n'))
  finish(r, T.signaled(2))
  assert.equal(r.text(), 'shutting down\n')
  assert.deepEqual(r.log.filter((l) => l.startsWith('close')), ['close:null:SIGINT'])
})

// ---- quarantine / failure ----

test('outcome without end, then supervisor close: quarantined, error once, never close', () => {
  const r = make()
  up(r)
  r.sup.feed(T.exited(0))
  r.sup.closeProcess(0)
  assert.equal(r.count('close'), 0)
  assert.equal(r.count('error'), 1)
  assert.equal(r.helper.phase, 'quarantined')
})

test('supervisor killed after started (no outcome): quarantined, error once, never close', () => {
  const r = make()
  up(r)
  r.sup.closeProcess(null, 'SIGKILL')
  assert.equal(r.count('error'), 1)
  assert.equal(r.count('close'), 0)
  assert.equal(r.helper.phase, 'quarantined')
  r.sup.closeProcess(0)
  assert.equal(terminals(r), 1)
})

test('truncated stream (cut mid-frame) then close: quarantined, error once, never close', () => {
  const r = make()
  up(r)
  r.sup.feed('EXITED cod')
  r.sup.closeProcess(0)
  assert.equal(r.count('error'), 1)
  assert.equal(r.count('close'), 0)
  assert.equal(r.helper.phase, 'quarantined')
})

test('supervisor closes before saying anything: an error and never a close', () => {
  const r = make()
  r.sup.closeProcess(1)
  assert.equal(r.count('error'), 1)
  assert.equal(r.count('close'), 0)
  assert.equal(r.count('spawn'), 0)
  assert.ok(['quarantined', 'failed'].includes(r.helper.phase))
})

test('uncertain outcome (any reason): quarantined, error once, never close, even after end and exit 70', () => {
  for (const reason of ['unkillable', 'waitfail', 'lost', 'something-new']) {
    const r = make()
    up(r)
    finish(r, T.uncertain(reason), 70)
    assert.equal(r.count('error'), 1, reason)
    assert.equal(r.count('close'), 0, reason)
    assert.equal(r.helper.phase, 'quarantined', reason)
  }
})

test('uncertain error is an Error instance', () => {
  const r = make()
  let seen: unknown = null
  r.helper.on('error', (e: Error) => { seen = e })
  up(r)
  finish(r, T.uncertain('lost'), 70)
  assert.ok(seen instanceof Error)
})

test('refused before started: phase failed, error once, never spawn, never close (all reasons)', () => {
  for (const reason of ['cancelled', 'path', 'usage']) {
    const r = make()
    r.sup.feed(T.hello(), T.refused(reason), T.end())
    r.sup.closeProcess(reason === 'path' ? 65 : 0)
    assert.equal(r.count('error'), 1, reason)
    assert.equal(r.count('spawn'), 0, reason)
    assert.equal(r.count('close'), 0, reason)
    assert.equal(r.helper.phase, 'failed', reason)
  }
})

test('refused with no hello (usage refusals are decided before HELLO): one error, no spawn, no close', () => {
  const r = make()
  r.sup.feed(T.refused('usage'), T.end())
  r.sup.closeProcess(64)
  assert.equal(r.count('error'), 1)
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('close'), 0)
})

test('refused: GO is not sent after a STOP and no signal is sent', () => {
  const r = make()
  r.sup.feed(T.hello(), T.refused('cancelled'), T.end())
  assert.deepEqual(r.sup.signals, [])
  assert.ok(r.sup.count('GO\n') <= 1)
})

// ---- violations ----

test('violation after started: STOP once, reason recorded, later events ignored, no close', () => {
  const r = make()
  up(r)
  r.sup.feed(enc('BOGUS LINE\n'))
  assert.equal(r.sup.count('STOP\n'), 1)
  assert.equal(r.helper.diagnostics().violations.length, 1)
  assert.ok(r.helper.diagnostics().violations[0]!.length > 0)
  assert.ok(['stopping', 'quarantined'].includes(r.helper.phase))
  r.sup.feed(T.out('after violation\n'), T.exited(0), T.end())
  assert.equal(r.text(), '')
  assert.equal(r.count('close'), 0)
  r.sup.closeProcess(0)
  assert.equal(r.count('close'), 0)
  assert.equal(r.count('error'), 1)
  assert.equal(r.helper.phase, 'quarantined')
})

test('violation when STOP was already sent does not send a second STOP', () => {
  const r = make()
  up(r)
  r.helper.kill('SIGINT')
  r.sup.feed(enc('BOGUS\n'))
  assert.equal(r.sup.count('STOP\n'), 1)
})

test('violation before hello: STOP once and no GO', () => {
  const r = make()
  r.sup.feed(enc('BOGUS\n'))
  assert.equal(r.sup.count('GO\n'), 0)
  assert.equal(r.sup.count('STOP\n'), 1)
  r.sup.feed(T.hello())
  assert.equal(r.sup.count('GO\n'), 0)
})

test('violation never produces close, with or without a prior valid outcome', () => {
  const a = make()
  up(a)
  a.sup.feed(T.exited(0), enc('BOGUS\n'), T.end())
  a.sup.closeProcess(0)
  assert.equal(terminals(a), 1)
  assert.equal(a.helper.diagnostics().violations.length, 1)
  const b = make()
  up(b)
  b.sup.feed(T.exited(0), T.exited(1), T.end())
  b.sup.closeProcess(0)
  assert.equal(terminals(b), 1)
  assert.equal(b.log.includes('close:1:null'), false, 'a second outcome must never win')
})

test('only the first violation is recorded', () => {
  const r = make()
  up(r)
  r.sup.feed(enc('BOGUS\n'), enc('MORE BOGUS\n'))
  r.sup.feed(enc('YET MORE\n'))
  assert.equal(r.helper.diagnostics().violations.length, 1)
})

test('oversize output frame (over parser maxOut) is a violation, not truncated', () => {
  const r = make()
  up(r)
  r.sup.feed(enc('OUT 5000\n'), new Uint8Array(5000).fill(0x61))
  assert.equal(r.helper.diagnostics().violations.length, 1)
  assert.equal(r.text(), '')
  assert.equal(r.sup.count('STOP\n'), 1)
})

test('overlong protocol line without newline is a violation', () => {
  const r = make()
  up(r)
  r.sup.feed(new Uint8Array(1000).fill(0x41))
  assert.equal(r.helper.diagnostics().violations.length, 1)
  assert.equal(r.sup.count('STOP\n'), 1)
})

// ---- dropped ----

test('dropped events accumulate into diagnostics only', () => {
  const r = make()
  up(r)
  r.sup.feed(T.dropped(10, 2))
  r.sup.feed(T.dropped(5, 1))
  assert.deepEqual(r.helper.diagnostics().dropped, { bytes: 15, chunks: 3 })
  assert.equal(r.text(), '')
  assert.equal(r.count('error'), 0)
  finish(r, T.exited(0))
  assert.deepEqual(r.log.filter((l) => l.startsWith('close')), ['close:0:null'])
})

// ---- port errors ----

test('untyped port error before started and before GO: error once; the decision waits for the close, which is failed (rule 4, 2c)', () => {
  const r = make()
  r.sup.failProcess(new Error('spawn ENOENT'))
  assert.equal(r.count('error'), 1)
  r.sup.closeProcess(1)
  assert.equal(r.helper.phase, 'failed')
  r.sup.failProcess(new Error('again'))
  r.sup.closeProcess(1)
  assert.equal(terminals(r), 1)
  assert.equal(r.count('spawn'), 0)
})

test('port error after started: error once and never a close', () => {
  const r = make()
  up(r)
  r.sup.failProcess(new Error('pipe broke'))
  assert.equal(r.count('error'), 1)
  r.sup.closeProcess(null, 'SIGKILL')
  r.sup.feed(T.exited(0), T.end())
  r.sup.closeProcess(0)
  assert.equal(r.count('close'), 0)
  assert.equal(r.count('error'), 1)
})

// ---- terminal phases ----

test('after close: late stdout, second close, late error are ignored; kill returns false and sends nothing', () => {
  const r = make()
  up(r)
  finish(r, T.exited(0))
  const before = [...r.log]
  const writes = [...r.sup.writes]
  r.sup.feed(T.out('late\n'), enc('BOGUS\n'))
  r.sup.closeProcess(0)
  r.sup.failProcess(new Error('late'))
  assert.deepEqual(r.log, before)
  for (const s of ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) assert.equal(r.helper.kill(s), false)
  assert.deepEqual(r.sup.writes, writes)
  assert.deepEqual(r.sup.signals, [])
  assert.equal(r.helper.phase, 'closed')
})

test('after quarantine: kill returns false and sends nothing; late events ignored', () => {
  const r = make()
  up(r)
  r.sup.closeProcess(null, 'SIGKILL')
  const writes = [...r.sup.writes]
  const log = [...r.log]
  for (const s of ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) assert.equal(r.helper.kill(s), false)
  r.sup.feed(T.out('x\n'), T.exited(0), T.end())
  r.sup.closeProcess(0)
  assert.deepEqual(r.sup.writes, writes)
  assert.deepEqual(r.sup.signals, [])
  assert.deepEqual(r.log, log)
})

test('after failure: kill returns false and sends nothing', () => {
  const r = make()
  r.sup.feed(T.hello(), T.refused('path'), T.end())
  const writes = [...r.sup.writes]
  for (const s of ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) assert.equal(r.helper.kill(s), false)
  assert.deepEqual(r.sup.writes, writes)
  assert.deepEqual(r.sup.signals, [])
  assert.equal(r.helper.phase, 'failed')
})

// ---- sanitizer through the adapter ----

test('ANSI-wrapped readiness line arrives as a clean line the manager regex accepts', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('\x1b[?25l\x1b]0;title\x07\x1b[32mINFO: 12 fps\x1b[0m\r\n'))
  assert.equal(r.text(), 'INFO: 12 fps\n')
  assert.match(r.text(), /^INFO: [1-9]\d* fps/)
})

test('escape sequences and lines split across OUT frames are reassembled', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('\x1b[3'), T.out('2mINFO: 12 f'), T.out('ps\x1b[0'), T.out('m\r'), T.out('\n'))
  assert.equal(r.text(), 'INFO: 12 fps\n')
})

test('negative control: a readiness line with a broken fps number does not match the manager regex', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('\x1b[32mINFO: 0 fps\x1b[0m\r\n'))
  assert.equal(r.text(), 'INFO: 0 fps\n')
  assert.doesNotMatch(r.text(), /^INFO: [1-9]\d* fps/)
})

test('CR and other controls are removed, tabs become spaces, leading ^D echo is dropped', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('^D\b\bfirst\r\n'))
  r.sup.feed(T.out('a\tb\x07c\rd\n'))
  assert.equal(r.text(), 'first\na bcd\n')
})

test('every delivered chunk is a string ending in a newline', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('one\ntwo\nthree'))
  finish(r, T.exited(0))
  assert.ok(r.lines.length >= 3)
  for (const l of r.lines) {
    assert.equal(typeof l, 'string')
    assert.ok((l as string).endsWith('\n'))
  }
})

test('overlong output line is truncated by the sanitizer, not delivered whole', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out('x'.repeat(4000)), T.out('y'.repeat(4000)), T.out('\nINFO: 3 fps\n'))
  const lines = r.text().split('\n').filter((l) => l.length > 0)
  assert.ok(lines[0]!.length <= 2048)
  assert.equal(lines[lines.length - 1], 'INFO: 3 fps')
})

test('invalid UTF-8 bytes in output do not throw and still yield a line', () => {
  const r = make()
  up(r)
  r.sup.feed(T.out(cat(enc('bad '), Uint8Array.of(0xff, 0xfe), enc(' bytes\n'))))
  assert.match(r.text(), /^bad .* bytes\n$/s)
})

test('stdout and spawn listeners registered after construction still work (EventEmitter-like surface)', () => {
  const r = make()
  let n = 0
  r.helper.on('spawn', () => { n++ })
  up(r)
  assert.equal(n, 1)
})
