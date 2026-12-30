// Wave 16: ownership ambiguity rules for the dwsup adapter and parser.
// Written before the implementation: against the current source the new rules are expected to fail.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import { createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import type { SupHelperOptions } from '../src/main/lib/mirror-sup-helper.ts'
import { SupProtocolParser } from '../src/main/lib/mirror-sup-protocol.ts'
import type { SupEvent } from '../src/main/lib/mirror-sup-protocol.ts'
import { FakePort, T, cat, enc } from './fixtures/mirror-sup-fakes.ts'
import type { FakeSup } from './fixtures/mirror-sup-fakes.ts'
import { Harness, expectErr, expectOk, flush, startReq, track } from './mirror-harness.ts'

const TIMERS = { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 }

function make(over: Partial<SupHelperOptions> = {}, configure?: (h: FakeSup) => void) {
  const port = new FakePort()
  if (configure) port.configure = configure
  const helper = createSupHelper({
    port, supervisorPath: '/sup/dwsup', helperPath: '/pin/scrcpy', helperArgs: ['--a'],
    env: { ADB: '/pin/adb' }, timers: TIMERS, ...over,
  })
  const log: string[] = []
  const chunks: string[] = []
  helper.on('spawn', () => log.push('spawn'))
  helper.onOwnershipUncertain?.((reason: string) => log.push(`uncertain:${reason}`))
  helper.on('error', (e: Error) => log.push(`error:${e.message}`))
  helper.on('close', (c: number | null, s: string | null) => log.push(`close:${c}:${s}`))
  helper.stdout?.on('data', (d: Buffer | string) => { chunks.push(String(d)); log.push('data') })
  const count = (prefix: string): number => log.filter((l) => l === prefix || l.startsWith(`${prefix}:`)).length
  return { port, helper, sup: port.sup, log, count, text: () => chunks.join('') }
}
type Rig = ReturnType<typeof make>

const HS = (): Uint8Array => cat(T.hello(), T.started(777))
/** hello (so GO is written) only */
function goSent(r: Rig): void { r.sup.feed(T.hello()) }
function terminals(r: Rig): number { return r.count('close') + r.count('error') }
/**
 * Wave 17 resolution (supersedes the wave 16 synthetic marker): when a helper may exist but STARTED never arrived, the
 * adapter calls the ownership-uncertain listeners ONCE (before the error) and emits NO 'spawn'; the manager keeps its
 * slot through the ownership-uncertain flag. Proof of absence afterwards is signalled by close(null, null).
 */
function assertUncertainBeforeError(r: Rig, msg: string): void {
  const u = r.log.findIndex((l) => l.startsWith('uncertain'))
  const e = r.log.findIndex((l) => l.startsWith('error'))
  assert.ok(u >= 0 && e >= 0 && u < e, `uncertain before error ${msg}`)
  assert.match(r.log[u] ?? '', /^uncertain:.+/, `reason ${msg}`)
}
function assertMarkerNoClose(r: Rig, msg = ''): void {
  assert.equal(r.count('spawn'), 0, `no spawn ${msg}`)
  assert.equal(r.count('uncertain'), 1, `uncertain ${msg}`)
  assert.equal(r.count('error'), 1, `error ${msg}`)
  assert.equal(r.count('close'), 0, `close ${msg}`)
  assertUncertainBeforeError(r, msg)
}
function assertMarkerThenRelease(r: Rig, msg = ''): void {
  assert.equal(r.count('spawn'), 0, `no spawn ${msg}`)
  assert.equal(r.count('uncertain'), 1, `uncertain ${msg}`)
  assert.equal(r.count('error'), 1, `error ${msg}`)
  assert.deepEqual(r.log.filter((l) => l.startsWith('close')), ['close:null:null'], `release ${msg}`)
  assertUncertainBeforeError(r, msg)
}
/** nothing may ever be observable beyond one error: no spawn, no close */
function assertNoSpawnNoClose(r: Rig, msg = ''): void {
  assert.equal(r.count('spawn'), 0, `spawn ${msg}`)
  assert.equal(r.count('close'), 0, `close ${msg}`)
}

// ================= GO sent, then an untyped / io error before STARTED =================

test('GO sent then untyped error before STARTED: error once, never spawn or close, quarantined at the supervisor close', () => {
  const r = make()
  goSent(r)
  assert.deepEqual(r.sup.writes, ['GO\n'])
  r.sup.failProcess(new Error('EPIPE'))
  assert.equal(r.count('error'), 1)
  assertMarkerNoClose(r)
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'quarantined')
  assert.equal(r.count('error'), 1)
  assertMarkerNoClose(r)
})

test('GO sent then explicit io error before STARTED behaves exactly like an untyped one', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('EPIPE'), 'io')
  assert.equal(r.count('error'), 1)
  r.sup.closeProcess(null, 'SIGKILL')
  assert.equal(r.helper.phase, 'quarantined')
  assertMarkerNoClose(r)
  assert.equal(terminals(r), 1)
})

test('io error after GO, then a late STARTED: no spawn at all, one ownership-uncertain, one error', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('EPIPE'), 'io')
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('uncertain'), 1)
  assert.equal(r.count('error'), 1)
  r.sup.feed(T.started(9))
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('uncertain'), 1)
  r.sup.closeProcess(0)
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('uncertain'), 1)
  assert.equal(r.count('error'), 1)
  assert.equal(r.helper.phase, 'quarantined')
})

test('io error after GO, then late STARTED + outcome + END and a clean close(0): still no spawn and no close (quarantined)', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('EPIPE'))
  r.sup.feed(T.started(9), T.exited(0), T.end())
  r.sup.closeProcess(0)
  assertMarkerNoClose(r)
  assert.equal(r.count('error'), 1)
  assert.equal(r.helper.phase, 'quarantined')
})

test('io error after GO, then the supervisor closes cleanly (code 0) with no frames at all: quarantined', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('EPIPE'))
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'quarantined')
  assert.equal(r.count('error'), 1)
  assertMarkerNoClose(r)
})

test('io error after GO, then REFUSED + END + close: the REFUSED is proof, so failed (rule 4); error still only once', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('EPIPE'))
  r.sup.feed(T.refused('cancelled'), T.end())
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(r.count('error'), 1)
  assertMarkerThenRelease(r)
})

test('an io error does not end the session while the supervisor is open: wait for close, then decide', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('EPIPE'))
  assert.ok(['starting', 'quarantined'].includes(r.helper.phase))
  assert.equal(r.count('close'), 0)
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'quarantined')
})

// ================= GO sent, then the supervisor closes before STARTED =================

test('GO sent then supervisor close before STARTED (code 0, 1, 70, signal): quarantined, error once, never spawn/close', () => {
  const closes: Array<[number | null, string | null]> = [[0, null], [1, null], [70, null], [null, 'SIGKILL'], [null, 'SIGTERM']]
  for (const [code, sig] of closes) {
    const r = make()
    goSent(r)
    r.sup.closeProcess(code, sig)
    assert.equal(r.helper.phase, 'quarantined', `${code}/${sig}`)
    assert.equal(r.count('error'), 1, `${code}/${sig}`)
    assertMarkerNoClose(r, `${code}/${sig}`)
  }
})

test('quarantine at supervisor close, then a delayed STARTED / outcome / END / second close: all ignored', () => {
  const r = make()
  goSent(r)
  r.sup.closeProcess(0)
  const log = [...r.log]
  r.sup.feed(T.started(9), T.exited(0), T.end())
  r.sup.closeProcess(0)
  r.sup.failProcess(new Error('late'), 'supervisor-not-started')
  assert.deepEqual(r.log, log)
  assert.equal(r.helper.phase, 'quarantined')
})

test('GO sent then REFUSED + END first, then close (any code): failed, error once, no spawn, no close', () => {
  for (const [reason, code] of [['cancelled', 0], ['path', 65], ['usage', 64]] as const) {
    const r = make()
    goSent(r)
    r.sup.feed(T.refused(reason), T.end())
    r.sup.closeProcess(code)
    assert.equal(r.helper.phase, 'failed', reason)
    assert.equal(r.count('error'), 1, reason)
    assertNoSpawnNoClose(r, reason)
  }
})

test('GO sent then REFUSED without END, then close: still failed (the REFUSED frame is the proof)', () => {
  const r = make()
  goSent(r)
  r.sup.feed(T.refused('cancelled'))
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(r.count('error'), 1)
  assertNoSpawnNoClose(r)
})

test('GO sent then a typed supervisor-not-started error: failed immediately, error once; later close and frames ignored', () => {
  const r = make()
  goSent(r)
  r.sup.failProcess(new Error('spawn ENOENT'), 'supervisor-not-started')
  assert.equal(r.helper.phase, 'failed')
  assert.equal(r.count('error'), 1)
  r.sup.feed(T.started(1))
  r.sup.closeProcess(1)
  assert.equal(terminals(r), 1)
  assertNoSpawnNoClose(r)
  assert.equal(r.helper.phase, 'failed')
})

test('typed supervisor-not-started error before hello (no GO): failed immediately, error once', () => {
  const r = make()
  r.sup.failProcess(new Error('spawn EACCES'), 'supervisor-not-started')
  assert.equal(r.helper.phase, 'failed')
  r.sup.closeProcess(1)
  assert.equal(terminals(r), 1)
  assertNoSpawnNoClose(r)
})

// ================= no GO ever written (rule 2c) =================

test('supervisor closes before hello, no GO ever written: failed, error once', () => {
  for (const [code, sig] of [[0, null], [1, null], [null, 'SIGKILL']] as const) {
    const r = make()
    r.sup.closeProcess(code, sig)
    assert.deepEqual(r.sup.attempts, [])
    assert.equal(r.helper.phase, 'failed', `${code}/${sig}`)
    assert.equal(r.count('error'), 1)
    assertNoSpawnNoClose(r)
  }
})

test('untyped error before hello, no GO: error once, then the close decides failed', () => {
  const r = make()
  r.sup.failProcess(new Error('EPIPE'))
  assert.equal(r.count('error'), 1)
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(r.count('error'), 1)
  assertNoSpawnNoClose(r)
})

test('STOP decided before hello (so GO never written), then hello and an immediate close: failed', () => {
  const r = make()
  r.helper.kill('SIGINT')
  r.sup.feed(T.hello())
  assert.equal(r.sup.attemptCount('GO\n'), 0)
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assertNoSpawnNoClose(r)
})

test('hello with GO never delivered because the lifeline is closed (GO returns false): error once, close decides failed', () => {
  const r = make({}, (h) => { h.goFalse = true })
  goSent(r)
  assert.equal(r.sup.attemptCount('GO\n'), 1)
  assert.equal(r.count('error'), 1)
  assertNoSpawnNoClose(r)
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(r.count('error'), 1)
  assert.equal(r.sup.attemptCount('GO\n'), 1, 'GO is never retried')
  assertNoSpawnNoClose(r)
})

// ================= delayed and chunked frames =================

test('STARTED and EXITED/END in one chunk then close: a normal close, spawn once', () => {
  const r = make()
  r.sup.feed(T.hello(), T.started(5), T.exited(3), T.end())
  r.sup.closeProcess(0)
  assert.deepEqual(r.log.filter((l) => l === 'spawn' || l.startsWith('close')), ['spawn', 'close:3:null'])
  assert.equal(r.count('error'), 0)
  assert.equal(r.helper.phase, 'closed')
})

test('a whole transcript delivered one byte at a time still closes normally with the output intact', () => {
  const r = make()
  r.sup.feedBytewise(T.hello(), T.started(5), T.out('INFO: 1 fps\n'), T.dropped(1, 1), T.exited(0), T.end())
  assert.equal(r.sup.count('GO\n'), 1)
  r.sup.closeProcess(0)
  assert.deepEqual(r.log.filter((l) => l === 'spawn' || l.startsWith('close')), ['spawn', 'close:0:null'])
  assert.equal(r.text(), 'INFO: 1 fps\n')
  assert.equal(r.count('error'), 0)
})

test('REFUSED and END delivered one byte at a time after GO still prove failed', () => {
  const r = make()
  r.sup.feedBytewise(T.hello(), T.refused('cancelled'), T.end())
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assertNoSpawnNoClose(r)
})

test('STARTED delayed until after the close arrived: ignored, still no spawn, one uncertain, one error', () => {
  const r = make()
  goSent(r)
  r.sup.closeProcess(0)
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('uncertain'), 1)
  assert.equal(r.count('error'), 1)
  r.sup.feedBytewise(T.started(5))
  assert.equal(r.count('spawn'), 0)
  assert.equal(r.count('uncertain'), 1)
  assert.equal(r.count('error'), 1)
})

// ================= writeCommand failures =================

test('GO throws: launch is possible, lifeline ended, error once, no GO retry, no spawn; close without proof is quarantine', () => {
  const r = make({}, (h) => { h.goThrows = true })
  assert.doesNotThrow(() => goSent(r))
  assert.equal(r.sup.attemptCount('GO\n'), 1)
  assert.equal(r.sup.endLifelineCalls, 1)
  assert.equal(r.count('error'), 1)
  assertMarkerNoClose(r)
  r.sup.feed(T.hello())
  assert.equal(r.sup.attemptCount('GO\n'), 1, 'no retry')
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'quarantined')
  assert.equal(r.count('error'), 1)
  assertMarkerNoClose(r)
  assert.deepEqual(r.sup.writes, [])
})

test('GO throws, the supervisor sees EOF and cancels (REFUSED + END + close): failed', () => {
  const r = make({}, (h) => { h.goThrows = true })
  goSent(r)
  r.sup.feed(T.refused('cancelled'), T.end())
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(r.count('error'), 1)
  assertMarkerThenRelease(r)
})

test('GO throws and endLifeline also throws: nothing escapes, error once, ambiguity kept (quarantine at close)', () => {
  const r = make({}, (h) => { h.goThrows = true; h.endLifelineThrows = true })
  assert.doesNotThrow(() => goSent(r))
  assert.equal(r.sup.endLifelineCalls, 1)
  assert.equal(r.count('error'), 1)
  assert.doesNotThrow(() => r.sup.closeProcess(1))
  assert.equal(r.helper.phase, 'quarantined')
  assertMarkerNoClose(r)
})

test('GO throws, then kill: nothing is written to the supervisor after the lifeline was ended', () => {
  const r = make({}, (h) => { h.goThrows = true })
  goSent(r)
  assert.doesNotThrow(() => { r.helper.kill('SIGINT'); r.helper.kill('SIGTERM'); r.helper.kill('SIGKILL') })
  assert.deepEqual(r.sup.writes, [])
  assert.equal(r.sup.attemptCount('STOP\n'), 0)
})

test('GO returns false: GO stays unlaunched, never retried, no signal, close decides failed', () => {
  const r = make({}, (h) => { h.goFalse = true })
  goSent(r)
  r.sup.feed(T.hello())
  assert.equal(r.sup.attemptCount('GO\n'), 1)
  assert.deepEqual(r.sup.signals, [])
  r.sup.closeProcess(1)
  assert.equal(r.helper.phase, 'failed')
  assert.equal(terminals(r), 1)
})

test('STOP throws while running: the stop counts as decided, lifeline ended once, STOP never retried, no SIGTERM yet', () => {
  const r = make({}, (h) => { h.stopThrows = true })
  r.sup.feed(HS())
  assert.doesNotThrow(() => r.helper.kill('SIGINT'))
  assert.equal(r.sup.attemptCount('STOP\n'), 1)
  assert.equal(r.sup.endLifelineCalls, 1)
  assert.deepEqual(r.sup.signals, [])
  r.helper.kill('SIGINT')
  r.helper.kill('SIGINT')
  assert.equal(r.sup.attemptCount('STOP\n'), 1)
  assert.equal(r.sup.endLifelineCalls, 1)
  assert.deepEqual(r.sup.writes, ['GO\n'])
})

test('STOP returns false while running: lifeline ended once, STOP never retried', () => {
  const r = make({}, (h) => { h.stopFalse = true })
  r.sup.feed(HS())
  r.helper.kill('SIGINT')
  r.helper.kill('SIGINT')
  assert.equal(r.sup.attemptCount('STOP\n'), 1)
  assert.equal(r.sup.endLifelineCalls, 1)
  assert.deepEqual(r.sup.signals, [])
})

test('STOP fails and endLifeline throws: SIGTERM to the supervisor exactly once, never twice, never SIGKILL', () => {
  for (const mode of ['stopThrows', 'stopFalse'] as const) {
    const r = make({}, (h) => { h[mode] = true; h.endLifelineThrows = true })
    r.sup.feed(HS())
    assert.doesNotThrow(() => r.helper.kill('SIGINT'), mode)
    assert.equal(r.sup.endLifelineCalls, 1, mode)
    assert.deepEqual(r.sup.signals, ['SIGTERM'], mode)
    r.helper.kill('SIGTERM')
    r.helper.kill('SIGINT')
    r.helper.kill('SIGTERM')
    assert.equal(r.helper.kill('SIGKILL'), false, mode)
    assert.deepEqual(r.sup.signals, ['SIGTERM'], mode)
    assert.equal(r.sup.signalAttempts, 1, mode)
    assert.equal(r.sup.attemptCount('STOP\n'), 1, mode)
  }
})

test('STOP fails, endLifeline succeeds, then the manager ladder SIGTERM: one SIGTERM in total', () => {
  const r = make({}, (h) => { h.stopThrows = true })
  r.sup.feed(HS())
  r.helper.kill('SIGINT')
  assert.deepEqual(r.sup.signals, [])
  r.helper.kill('SIGTERM')
  r.helper.kill('SIGTERM')
  r.helper.kill('SIGKILL')
  assert.deepEqual(r.sup.signals, ['SIGTERM'])
  assert.equal(r.sup.signalAttempts, 1)
})

test('STOP fails, endLifeline throws and signalSupervisor throws: swallowed, attempted at most once', () => {
  const r = make({}, (h) => { h.stopThrows = true; h.endLifelineThrows = true; h.signalThrows = true })
  r.sup.feed(HS())
  assert.doesNotThrow(() => { r.helper.kill('SIGINT'); r.helper.kill('SIGTERM'); r.helper.kill('SIGTERM'); r.helper.kill('SIGKILL') })
  assert.equal(r.sup.signalAttempts, 1)
  assert.deepEqual(r.sup.signals, [])
  assert.equal(r.sup.attemptCount('STOP\n'), 1)
})

test('signalSupervisor throwing during a plain ladder SIGTERM is swallowed (STOP fine)', () => {
  const r = make({}, (h) => { h.signalThrows = true })
  r.sup.feed(HS())
  assert.doesNotThrow(() => { r.helper.kill('SIGINT'); r.helper.kill('SIGTERM'); r.helper.kill('SIGTERM') })
  assert.equal(r.sup.count('STOP\n'), 1)
  assert.equal(r.sup.signalAttempts, 1)
})

test('STOP fails before hello: stop decided, so GO is never written; close then proves failed', () => {
  const r = make({}, (h) => { h.stopThrows = true })
  assert.doesNotThrow(() => r.helper.kill('SIGINT'))
  assert.equal(r.sup.endLifelineCalls, 1)
  r.sup.feed(T.hello())
  assert.equal(r.sup.attemptCount('GO\n'), 0)
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'failed')
  assertNoSpawnNoClose(r)
})

test('no path ever sends SIGKILL and nothing is written once a terminal phase is reached', () => {
  const r = make({}, (h) => { h.stopThrows = true; h.endLifelineThrows = true })
  r.sup.feed(HS())
  r.helper.kill('SIGINT')
  r.sup.closeProcess(null, 'SIGKILL')
  assert.equal(r.helper.phase, 'quarantined')
  const attempts = [...r.sup.attempts]
  const ends = r.sup.endLifelineCalls
  const sigs = r.sup.signalAttempts
  for (const s of ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) assert.equal(r.helper.kill(s), false)
  r.sup.feed(T.started(1), T.hello(), enc('BOGUS\n'))
  assert.deepEqual(r.sup.attempts, attempts)
  assert.equal(r.sup.endLifelineCalls, ends)
  assert.equal(r.sup.signalAttempts, sigs)
  assert.ok(r.sup.signals.every((s) => s === 'SIGTERM'))
})

test('a throwing port registration never escapes createSupHelper or later calls', () => {
  for (const which of ['onStdout', 'onClose', 'onError'] as const) {
    let r: Rig | null = null
    assert.doesNotThrow(() => { r = make({}, (h) => { h.throwOnRegister = which }) }, which)
    assert.ok(r, which)
    const rig = r as Rig
    assert.doesNotThrow(() => { rig.helper.kill('SIGINT'); rig.helper.kill('SIGTERM'); rig.helper.kill('SIGKILL') }, which)
    assert.ok(rig.sup.signals.every((s) => s === 'SIGTERM'), which)
  }
})

test('a synchronous throw from port.spawn itself still propagates', () => {
  const port = new FakePort()
  port.throwOnSpawn = new Error('EACCES nope')
  assert.throws(() => createSupHelper({ port, supervisorPath: '/s', helperPath: '/h', helperArgs: [], env: {}, timers: TIMERS }), /EACCES nope/)
})

// ================= parser: bytes after END, finish() =================

function parse(parser: SupProtocolParser, ...parts: (string | Uint8Array)[]): SupEvent[] { return parser.push(cat(...parts)) }
const violations = (ev: SupEvent[]): SupEvent[] => ev.filter((e) => e.type === 'violation')
const CLEAN = (): Uint8Array => cat(T.hello(), T.started(5), T.exited(0), T.end())

test('parser: a single byte after END without a newline is an immediate violation', () => {
  const p = new SupProtocolParser()
  assert.equal(violations(parse(p, CLEAN())).length, 0)
  assert.equal(violations(parse(p, 'x')).length, 1)
  assert.equal(p.failed, true)
})

test('parser: END and the trailing byte in the same chunk, and split one byte at a time', () => {
  const same = new SupProtocolParser()
  assert.equal(violations(parse(same, CLEAN(), 'x')).length, 1)
  const split = new SupProtocolParser()
  const events: SupEvent[] = []
  for (const b of cat(CLEAN(), 'Q')) events.push(...split.push(Uint8Array.of(b)))
  assert.equal(violations(events).length, 1)
})

test('parser: END followed by a partial line / partial OUT header is a violation immediately, and finish() adds nothing', () => {
  for (const tail of ['HELLO v', 'OUT 1', 'END', 'STARTED pid=']) {
    const p = new SupProtocolParser()
    parse(p, CLEAN())
    assert.equal(violations(parse(p, tail)).length, 1, tail)
    assert.deepEqual(p.finish(), [], tail)
  }
})

test('parser: still exactly one violation when bytes keep coming after END', () => {
  const p = new SupProtocolParser()
  const ev = [...parse(p, CLEAN()), ...parse(p, 'x'), ...parse(p, 'yz\n'), ...parse(p, T.end())]
  assert.equal(violations(ev).length, 1)
})

test('parser negative control: a clean END with nothing after it stays valid and finish() is empty', () => {
  const p = new SupProtocolParser()
  assert.equal(violations(parse(p, CLEAN())).length, 0)
  assert.equal(p.failed, false)
  assert.deepEqual(p.finish(), [])
})

test('parser finish(): nothing ever received, and frame-boundary streams, give []', () => {
  assert.deepEqual(new SupProtocolParser().finish(), [])
  const hello = new SupProtocolParser()
  parse(hello, T.hello())
  assert.deepEqual(hello.finish(), [])
  const started = new SupProtocolParser()
  parse(started, T.hello(), T.started(2), T.out('abc'))
  assert.deepEqual(started.finish(), [])
  const refused = new SupProtocolParser()
  parse(refused, T.hello(), T.refused('cancelled'))
  assert.deepEqual(refused.finish(), [])
})

test('parser finish(): a cut mid-line gives exactly one truncated-stream violation', () => {
  for (const tail of ['EXITED co', 'E', 'OUT', 'OUT 1']) {
    const p = new SupProtocolParser()
    parse(p, T.hello(), T.started(2), tail)
    const ev = p.finish()
    assert.equal(ev.length, 1, tail)
    assert.equal(ev[0]?.type, 'violation', tail)
    assert.match((ev[0] as { reason: string }).reason, /truncated stream/, tail)
  }
})

test('parser finish(): a cut before the first line completes (partial HELLO) is truncated', () => {
  const p = new SupProtocolParser()
  parse(p, 'HELLO v')
  assert.equal(p.finish().length, 1)
})

test('parser finish(): an OUT payload cut mid-way, or not started at all, is truncated', () => {
  for (const tail of ['OUT 10\n', 'OUT 10\nabc', 'OUT 10\nabcdefghi']) {
    const p = new SupProtocolParser()
    parse(p, T.hello(), T.started(2), tail)
    const ev = p.finish()
    assert.equal(ev.length, 1, JSON.stringify(tail))
    assert.equal(ev[0]?.type, 'violation')
  }
})

test('parser finish(): after an earlier violation returns []', () => {
  const p = new SupProtocolParser()
  assert.equal(violations(parse(p, 'BOGUS\n')).length, 1)
  assert.deepEqual(p.finish(), [])
  const q = new SupProtocolParser()
  parse(q, T.hello(), T.started(2), 'EXITED co')
  parse(q, enc('\x00\n'))
  assert.deepEqual(q.finish(), [])
})

test('parser finish(): idempotent, never throws, never reports twice', () => {
  const p = new SupProtocolParser()
  parse(p, T.hello(), T.started(2), 'OUT 10\nab')
  assert.equal(p.finish().length, 1)
  assert.doesNotThrow(() => { p.finish(); p.finish() })
  assert.deepEqual(p.finish(), [])
  const clean = new SupProtocolParser()
  parse(clean, CLEAN())
  assert.deepEqual(clean.finish(), [])
  assert.deepEqual(clean.finish(), [])
})

// ================= adapter: tails at supervisor close =================

test('adapter close: outcome + END + clean tail still closes, with no violation recorded', () => {
  const r = make()
  r.sup.feed(HS(), T.exited(4), T.end())
  r.sup.closeProcess(0)
  assert.deepEqual(r.log.filter((l) => l.startsWith('close')), ['close:4:null'])
  assert.deepEqual(r.helper.diagnostics().violations, [])
  assert.equal(r.count('error'), 0)
})

test('adapter close: a byte after END makes the stream untrusted: never close, quarantined, error once', () => {
  const r = make()
  r.sup.feed(HS(), T.exited(0), T.end(), 'x')
  r.sup.closeProcess(0)
  assert.equal(r.count('close'), 0)
  assert.equal(r.count('error'), 1)
  assert.equal(r.helper.phase, 'quarantined')
  assert.equal(r.helper.diagnostics().violations.length, 1)
})

test('adapter close: END then a partial OUT header or partial line: never close', () => {
  for (const tail of ['OUT 1', 'END', 'HELLO v1']) {
    const r = make()
    r.sup.feed(HS(), T.exited(0), T.end(), tail)
    r.sup.closeProcess(0)
    assert.equal(r.count('close'), 0, tail)
    assert.equal(r.count('error'), 1, tail)
    assert.equal(r.helper.phase, 'quarantined', tail)
  }
})

test('adapter close: truncated tails (partial line, OUT cut mid-way) record the truncation violation and never close', () => {
  for (const tail of ['EXITED co', 'OUT 10\nabc', 'OUT 10\n', 'OUT 1']) {
    const r = make()
    r.sup.feed(HS(), tail)
    r.sup.closeProcess(0)
    assert.equal(r.count('close'), 0, tail)
    assert.equal(r.count('error'), 1, tail)
    assert.equal(r.helper.phase, 'quarantined', tail)
    assert.equal(r.helper.diagnostics().violations.length, 1, `finish() violation recorded for ${JSON.stringify(tail)}`)
    assert.match(r.helper.diagnostics().violations[0] ?? '', /truncated stream/, tail)
  }
})

test('adapter close: outcome seen and END cut off mid-line: never close', () => {
  const r = make()
  r.sup.feed(HS(), T.exited(0), 'EN')
  r.sup.closeProcess(0)
  assert.equal(r.count('close'), 0)
  assert.equal(r.helper.phase, 'quarantined')
})

test('adapter close: truncated tail before STARTED after GO is quarantine, not failed', () => {
  const r = make()
  goSent(r)
  r.sup.feed('STARTED pi')
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'quarantined')
  assertMarkerNoClose(r)
})

test('adapter close: a complete valid REFUSED before STARTED stays proof even if the tail is garbage or truncated', () => {
  for (const tail of ['EN', 'OUT 1', 'BOGUS\n', 'x']) {
    const r = make()
    goSent(r)
    r.sup.feed(T.refused('cancelled'), tail)
    r.sup.closeProcess(0)
    assert.equal(r.helper.phase, 'failed', JSON.stringify(tail))
    assert.equal(r.count('error'), 1, JSON.stringify(tail))
    assertNoSpawnNoClose(r, JSON.stringify(tail))
  }
})

test('adapter close: garbage before any REFUSED (no complete REFUSED) after GO is not proof: quarantined', () => {
  const r = make()
  goSent(r)
  r.sup.feed('BOGUS\n', T.refused('cancelled'), T.end())
  r.sup.closeProcess(0)
  assert.equal(r.helper.phase, 'quarantined')
  assert.equal(r.count('error'), 1)
  assertMarkerNoClose(r)
})

// ================= real MirrorManager =================

function rig(): { h: Harness; port: FakePort } {
  const port = new FakePort()
  const h: Harness = new Harness({
    deps: {
      spawn: (clientPath, args, env) => {
        h.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        return createSupHelper({ port, supervisorPath: '/sup/dwsup', helperPath: clientPath, helperArgs: args, env, timers: TIMERS })
      },
    },
  })
  return { h, port }
}

async function begin(h: Harness): Promise<PhoneResult<MirrorSessionStatus>> {
  const pending = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  return pending
}

async function runUp(h: Harness, port: FakePort): Promise<void> {
  const result = await begin(h)
  port.sup.feed(T.hello(), T.started())
  await flush()
  expectOk(result)
  port.sup.feed(T.out('\x1b[32mINFO: 59 fps\x1b[0m\r\n'))
  await flush()
  assert.equal(h.manager.status().state, 'running')
}

async function assertBusy(h: Harness): Promise<void> {
  const spawns = h.spawnCalls.length
  const attempt = track(h.manager.start(startReq()))
  await flush()
  assert.equal(attempt.settled, true)
  assert.ok(attempt.value)
  expectErr(attempt.value, 'BUSY')
  assert.equal(h.spawnCalls.length, spawns)
}

test('manager: GO throws (launch possible, unproven): manager failed and the slot stays BUSY through the whole ladder, no signals', async () => {
  const { h, port } = rig()
  await begin(h)
  const sup = port.sup
  sup.goThrows = true
  sup.feed(T.hello())
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
  h.clock.advance(7000)
  await flush()
  await assertBusy(h)
  sup.closeProcess(0)
  await flush()
  await assertBusy(h)
  // the manager's own TERM step is forwarded once (the lifeline EOF and the SIGTERM are both a STOP for the supervisor);
  // wave 16 oracle change: this test previously expected no signal at all
  assert.deepEqual(sup.signals, ['SIGTERM'])
  assert.equal(sup.attemptCount('GO\n'), 1)
  assert.equal(h.manager.status().state, 'failed')
})

test('manager: a typed supervisor-not-started error is proof, so the slot is free again', async () => {
  const { h, port } = rig()
  await begin(h)
  port.sup.failProcess(new Error('spawn ENOENT'), 'supervisor-not-started')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  const next = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(port.handles.length, 2)
  void next
})

test('manager: supervisor closes with no frames after GO: failed and BUSY (unproven)', async () => {
  const { h, port } = rig()
  await begin(h)
  port.sup.feed(T.hello())
  port.sup.closeProcess(0)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
  h.clock.advance(7000)
  await flush()
  await assertBusy(h)
})

test('manager: supervisor closes before hello, GO never written (proof): failed and the slot is free', async () => {
  const { h, port } = rig()
  await begin(h)
  port.sup.closeProcess(1)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  const next = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(port.handles.length, 2)
  void next
})

test('manager: STOP throws and endLifeline throws: SIGTERM once, STOP once, never SIGKILL, ladder ends failed + BUSY', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  sup.stopThrows = true
  sup.endLifelineThrows = true
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  assert.equal(sup.attemptCount('STOP\n'), 1)
  assert.equal(sup.endLifelineCalls, 1)
  assert.deepEqual(sup.signals, ['SIGTERM'])
  h.clock.advance(2000)
  await flush()
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
  assert.equal(stopping.settled, false)
  h.clock.advance(2000)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'failed')
  assert.deepEqual(sup.signals, ['SIGTERM'])
  assert.equal(sup.signalAttempts, 1)
  assert.equal(sup.attemptCount('STOP\n'), 1)
  await assertBusy(h)
})

test('manager: STOP returns false, the supervisor treats the lifeline EOF as STOP and ends: idle, no signal at all', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  sup.stopFalse = true
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  assert.equal(sup.attemptCount('STOP\n'), 1)
  assert.equal(sup.endLifelineCalls, 1)
  assert.deepEqual(sup.signals, [])
  sup.feed(T.stop('lifeline'), T.signaled(2), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.deepEqual(sup.signals, [])
  assert.equal(h.clock.pending, 0)
})

test('manager: STOP returns false and the supervisor ignores the EOF: one SIGTERM from the ladder, never SIGKILL, then failed + BUSY', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  sup.stopFalse = true
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  assert.equal(sup.endLifelineCalls, 1)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
  h.clock.advance(4000)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'failed')
  assert.deepEqual(sup.signals, ['SIGTERM'])
  assert.equal(sup.attemptCount('STOP\n'), 1)
  await assertBusy(h)
})
