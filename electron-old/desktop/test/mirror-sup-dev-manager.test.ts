// Wave 18: manager honesty after a requested stop, and the real MirrorManager driven through the development
// supervisor wrapper. Written before the implementation.
// Part A uses only existing modules (FakeHelper) so it runs against the current mirror-session.ts. Part B loads the
// not-yet-written module lazily so Part A still reports on its own. No real adb, no process, no dwsup, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import { MirrorManager } from '../src/main/mirror-session.ts'
import { FakePort, T, UncertainHelper } from './fixtures/mirror-sup-fakes.ts'
import { FakeDevFs, GOOD_PATH, SECRET, validFs } from './fixtures/mirror-sup-dev-fakes.ts'
import {
  DEFAULT_IDENTITY, FakeHelper, Harness, SERIAL, expectErr, expectOk, flush, startReq, track,
} from './mirror-harness.ts'

const MSG = {
  stopped: 'The mirror was stopped.',
  terminated: 'The mirror helper had to be terminated.',
  killed: 'The mirror helper had to be force-killed.',
  error: 'The mirror helper stopped with an error while stopping.',
  uncertain: 'The mirror helper may still be running; its state could not be confirmed.',
  plainQuarantine: 'The mirror helper did not exit when asked to stop.',
  timeoutQuarantine: 'The mirror did not start in time, and the helper did not exit when asked to stop.',
}

function allText(published: MirrorSessionStatus[]): string {
  return JSON.stringify(published)
}

function assertHonest(published: MirrorSessionStatus[]): void {
  const text = allText(published)
  assert.ok(!/saved/i.test(text), 'no status says anything was saved')
  assert.ok(!/record/i.test(text), 'no status mentions a recording')
  assert.ok(!/gracefully|cleanly/i.test(text), 'no status claims a graceful end')
  assert.ok(!text.includes(SERIAL), 'the connection serial never appears in status')
}

async function assertBusyH(h: Harness, mgr: MirrorManager = h.manager): Promise<PhoneResult<MirrorSessionStatus>> {
  const spawns = h.spawnCalls.length
  const attempt = track(mgr.start(startReq()))
  await flush()
  assert.equal(attempt.settled, true)
  assert.ok(attempt.value)
  expectErr(attempt.value, 'BUSY')
  assert.equal(h.spawnCalls.length, spawns)
  return attempt.value
}

// ---------------------------------------------------------------------------------------------------------------
// Part A: close-after-stop reasons, plain harness
// ---------------------------------------------------------------------------------------------------------------

const CLOSE_CASES: { name: string; code: number | null; signal: string | null; reason: string }[] = [
  { name: 'code 0, no signal', code: 0, signal: null, reason: MSG.stopped },
  { name: 'signal SIGINT', code: null, signal: 'SIGINT', reason: MSG.stopped },
  { name: 'signal SIGTERM', code: null, signal: 'SIGTERM', reason: MSG.terminated },
  { name: 'signal SIGKILL', code: null, signal: 'SIGKILL', reason: MSG.killed },
  { name: 'nonzero code 1', code: 1, signal: null, reason: MSG.error },
  { name: 'nonzero code 130', code: 130, signal: null, reason: MSG.error },
  { name: 'nonzero code 137', code: 137, signal: null, reason: MSG.error },
  { name: 'signal SIGHUP', code: null, signal: 'SIGHUP', reason: MSG.error },
  { name: 'signal SIGSEGV', code: null, signal: 'SIGSEGV', reason: MSG.error },
  { name: 'unknown signal name SIG99', code: null, signal: 'SIG99', reason: MSG.error },
  { name: 'both null', code: null, signal: null, reason: MSG.error },
]

for (const c of CLOSE_CASES) {
  test(`requested stop while running, close with ${c.name}: idle with the matching reason`, async () => {
    const h = new Harness()
    h.queueChild(FakeHelper.immortal())
    const { child } = await h.run()
    const stopping = track(h.manager.stop(h.sessionId!))
    await flush()
    assert.equal(h.manager.status().state, 'stopping')
    child.exit(c.code, c.signal)
    await flush()
    assert.equal(stopping.settled, true)
    const s = h.manager.status()
    assert.equal(s.state, 'idle')
    assert.equal(s.error, null)
    assert.equal(s.reason, c.reason)
    assert.equal(s.device, null)
    assertHonest(h.published)
  })
}

test('requested stop while still starting (spawned, not ready), close with SIGTERM: terminated wording', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.startUnready()
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  child.exit(null, 'SIGTERM')
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.manager.status().reason, MSG.terminated)
})

test('requested stop, helper obeys SIGINT: the reason is the plain stopped wording', async () => {
  const h = new Harness()
  const { child } = await h.run()
  await h.manager.stop(h.sessionId!)
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.manager.status().reason, MSG.stopped)
})

test('requested stop, helper needs SIGTERM: the reason says it had to be terminated', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.ignoring('SIGINT'))
  const { child } = await h.run()
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.manager.status().reason, MSG.terminated)
})

test('requested stop, helper needs SIGKILL: the reason says it was force-killed, never stopped or graceful', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.ignoring('SIGINT', 'SIGTERM'))
  const { child } = await h.run()
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  h.clock.advance(4000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.manager.status().reason, MSG.killed)
  assert.notEqual(h.manager.status().reason, MSG.stopped)
  assertHonest(h.published)
})

test('stopCurrent and shutdown use the same honest reasons', async () => {
  const a = new Harness()
  a.queueChild(FakeHelper.ignoring('SIGINT', 'SIGTERM'))
  await a.run()
  const p = a.manager.stopCurrent()
  await flush()
  a.clock.advance(4000)
  await flush()
  await p
  assert.equal(a.manager.status().reason, MSG.killed)

  const b = new Harness()
  b.queueChild(FakeHelper.ignoring('SIGINT'))
  await b.run()
  const q = b.manager.shutdown()
  await flush()
  b.clock.advance(2000)
  await flush()
  await q
  assert.equal(b.manager.status().reason, MSG.terminated)
})

test('a start timeout that the helper then closes on SIGTERM keeps the START_TIMEOUT failure (first failure wins)', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.ignoring('SIGINT'))
  const { child } = await h.startUnready()
  h.clock.advance(10000)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  h.clock.advance(2000)
  await flush()
  child.exit(null, 'SIGTERM')
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'START_TIMEOUT')
})

test('unrequested exits are unchanged', async () => {
  const win = new Harness()
  const w = await win.run()
  w.child.exit(0, null)
  await flush()
  assert.equal(win.manager.status().state, 'idle')
  assert.equal(win.manager.status().reason, 'The mirror window was closed.')

  const crash = new Harness()
  const c = await crash.run()
  c.child.exit(1, null)
  await flush()
  assert.equal(crash.manager.status().state, 'failed')
  assert.equal(crash.manager.status().error?.code, 'HELPER_EXITED')
  assert.equal(crash.manager.status().error?.message, 'The mirror helper stopped unexpectedly.')

  const killed = new Harness()
  const k = await killed.run()
  k.child.exit(null, 'SIGTERM')
  await flush()
  assert.equal(killed.manager.status().state, 'failed')
  assert.equal(killed.manager.status().error?.message, 'The mirror helper stopped unexpectedly.')

  const early = new Harness()
  const e = await early.startUnready()
  e.child.exit(1, null)
  await flush()
  assert.equal(early.manager.status().error?.message, 'The mirror helper stopped before it was ready.')
})

// ---- quarantine wording (plain harness) ----

test('quarantine without ownership uncertainty keeps the existing wording and code', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  h.clock.advance(6000)
  await flush()
  assert.equal(stopping.settled, true)
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.equal(s.error?.message, MSG.plainQuarantine)
  const busy = await assertBusyH(h)
  if (!busy.ok) assert.match(busy.error.message, /previous mirror helper/)
  assertHonest(h.published)
})

test('quarantine with ownership uncertainty says the state could not be confirmed, same code, slot stays owned', async () => {
  const h = new Harness()
  const child = h.queueChild(new UncertainHelper({ closeOn: [] })) as UncertainHelper
  const { result } = await h.begin()
  void result
  child.emitUncertain()
  child.emitError(new Error('EPIPE'))
  await flush()
  h.clock.advance(6000)
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.equal(s.error?.message, MSG.uncertain)
  const busy = await assertBusyH(h)
  if (!busy.ok) assert.match(busy.error.message, /previous mirror helper/)
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(h.manager.status().error?.message, MSG.uncertain, 'a late close does not rewrite the first failure')
  assertHonest(h.published)
})

test('START_TIMEOUT root cause keeps its code through an uncertain quarantine, with the uncertain wording', async () => {
  const h = new Harness()
  const child = h.queueChild(new UncertainHelper({ closeOn: [] })) as UncertainHelper
  await h.begin()
  h.clock.advance(10000)
  await flush()
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  child.emitUncertain()
  h.clock.advance(6000)
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'START_TIMEOUT')
  assert.equal(s.error?.message, MSG.uncertain)
  await assertBusyH(h)
})

test('START_TIMEOUT quarantine without uncertainty is unchanged', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  h.clock.advance(10000)
  await flush()
  h.clock.advance(6000)
  await flush()
  const s = h.manager.status()
  assert.equal(s.error?.code, 'START_TIMEOUT')
  assert.equal(s.error?.message, MSG.timeoutQuarantine)
})

test('ownership uncertainty alone does not change a normal stop: the helper closes on SIGINT and the reason is plain', async () => {
  const h = new Harness()
  const child = h.queueChild(new UncertainHelper()) as UncertainHelper
  const { result } = await h.begin()
  child.emitSpawn()
  child.out('INFO: 59 fps\n')
  await flush()
  expectOk(await result)
  child.emitUncertain()
  await h.manager.stop(h.sessionId!)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.manager.status().reason, MSG.stopped)
})

test('a late uncertain event from an old helper does not change a later session\'s quarantine wording', async () => {
  const h = new Harness()
  const old = h.queueChild(new UncertainHelper()) as UncertainHelper
  await h.run()
  await h.manager.stop(h.sessionId!)
  h.queueChild(FakeHelper.immortal())
  await h.run()
  old.emitUncertain('late')
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  h.clock.advance(6000)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().error?.message, MSG.plainQuarantine)
})

test('no status string anywhere claims a save or a recording across the whole ladder', async () => {
  const h = new Harness()
  h.queueChild(FakeHelper.immortal())
  await h.run()
  const p = h.manager.stop(h.sessionId!)
  await flush()
  h.clock.advance(6000)
  await flush()
  await p
  assertHonest(h.published)
})

// ---------------------------------------------------------------------------------------------------------------
// Part B: the real manager through the development supervisor wrapper
// ---------------------------------------------------------------------------------------------------------------

type Dev = typeof import('../src/main/lib/mirror-sup-dev.ts')

interface Rig {
  h: Harness
  port: FakePort
  fs: FakeDevFs
  mgr: MirrorManager
  dev: Dev
}

async function rig(opts: { fs?: FakeDevFs; configure?: (port: FakePort) => void } = {}): Promise<Rig> {
  const dev = await import('../src/main/lib/mirror-sup-dev.ts')
  const h = new Harness()
  const port = new FakePort()
  opts.configure?.(port)
  const fs = opts.fs ?? validFs()
  const deps = dev.withSupervisor(h.deps, { supervisorPath: GOOD_PATH, port, fs })
  const mgr = new MirrorManager(deps)
  return { h, port, fs, mgr, dev }
}

async function begin(r: Rig, req = startReq()): Promise<Promise<PhoneResult<MirrorSessionStatus>>> {
  const pending = r.mgr.start(req)
  await flush()
  r.h.resolveIdentity()
  await flush()
  return pending
}

async function runUp(r: Rig): Promise<void> {
  const pending = await begin(r)
  r.port.sup.feed(T.hello(), T.started())
  await flush()
  expectOk(await pending)
  r.port.sup.feed(T.out('INFO: 59 fps\r\n'))
  await flush()
  assert.equal(r.mgr.status().state, 'running')
}

async function assertBusy(r: Rig): Promise<void> {
  const specs = r.port.specs.length
  const attempt = track(r.mgr.start(startReq()))
  await flush()
  assert.equal(attempt.settled, true)
  assert.ok(attempt.value)
  expectErr(attempt.value, 'BUSY')
  assert.equal(r.port.specs.length, specs)
}

test('wrapper: normal start, ready, stop, with the forced view-only argv reaching the supervisor', async () => {
  const r = await rig()
  assert.equal(r.mgr.status().state, 'idle')
  const pending = await begin(r)
  assert.equal(r.port.specs.length, 1)
  const spec = r.port.specs[0]!
  assert.equal(spec.executable, GOOD_PATH)
  const dd = spec.args.indexOf('--')
  assert.ok(dd > 0)
  assert.equal(spec.args[dd + 1], '/pin/scrcpy')
  const forwarded = spec.args.slice(dd + 2)
  assert.ok(forwarded.includes(`--serial=${SERIAL}`))
  assert.equal(forwarded.filter((a) => a === '--no-control').length, 1)
  assert.equal(forwarded.filter((a) => a === '--no-audio').length, 1)
  assert.equal(forwarded.filter((a) => a === '--no-clipboard-autosync').length, 1)
  assert.equal(forwarded.filter((a) => a === '--print-fps').length, 1)
  assert.ok(!spec.args.includes('--group-before-reap'))
  assert.deepEqual(spec.env, { ADB: '/pin/adb', SCRCPY_SERVER_PATH: '/pin/scrcpy-server' })

  const sup = r.port.sup
  sup.feed(T.hello(), T.started())
  await flush()
  expectOk(await pending)
  assert.deepEqual(sup.writes, ['GO\n'])
  assert.equal(r.mgr.status().state, 'starting')
  sup.feed(T.out('INFO: 59 fps\r\n'))
  await flush()
  assert.equal(r.mgr.status().state, 'running')

  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  assert.deepEqual(sup.writes, ['GO\n', 'STOP\n'])
  sup.feed(T.stop('command'), T.ladder('INT'), T.signaled(2), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  const s = r.mgr.status()
  assert.equal(s.state, 'idle')
  assert.equal(s.reason, MSG.stopped)
  assert.deepEqual(sup.signals, [])
  assert.equal(r.h.clock.pending, 0)
  assertHonest(r.h.published)
})

test('wrapper: constructing the manager validates availability and reports idle for a valid supervisor', async () => {
  const r = await rig()
  assert.equal(r.mgr.status().state, 'idle')
  assert.equal(r.port.specs.length, 0)
})

test('wrapper: an invalid supervisor at manager construction is unavailable with a fixed reason, then idle once restored', async () => {
  const r = await rig({ fs: new FakeDevFs() })
  const s = r.mgr.status()
  assert.equal(s.state, 'unavailable')
  assert.ok(s.reason && s.reason.length > 0)
  assert.ok(!s.reason.includes(SECRET))
  r.fs.install()
  r.mgr.refreshAvailability()
  assert.equal(r.mgr.status().state, 'idle')
  assert.equal(r.mgr.status().reason, null)
})

test('wrapper: cancellation during the identity preflight spawns nothing and never touches the port', async () => {
  const r = await rig()
  const pending = r.mgr.start(startReq())
  await flush()
  assert.equal(r.h.identityCalls.length, 1)
  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  assert.equal(stopping.settled, true)
  const res = await pending
  expectErr(res, 'CANCELLED')
  r.h.resolveIdentity() // a late answer is ignored
  await flush()
  assert.equal(r.port.specs.length, 0)
  assert.equal(r.port.handles.length, 0)
  assert.equal(r.mgr.status().state, 'idle')
  assert.equal(r.h.clock.pending, 0)
})

test('wrapper: identity mismatch spawns nothing', async () => {
  const r = await rig()
  const pending = r.mgr.start(startReq({ expectedDeviceKey: 'b'.repeat(32) }))
  await flush()
  r.h.resolveIdentity(DEFAULT_IDENTITY)
  await flush()
  expectErr(await pending, 'DEVICE_IDENTITY_CHANGED')
  assert.equal(r.port.specs.length, 0)
  assert.equal(r.mgr.status().state, 'idle')
})

test('wrapper: an unreachable phone spawns nothing', async () => {
  const r = await rig()
  const pending = r.mgr.start(startReq())
  await flush()
  r.h.rejectIdentity()
  await flush()
  expectErr(await pending, 'DEVICE_DISCONNECTED')
  assert.equal(r.port.specs.length, 0)
})

test('wrapper: an option the core mirror refuses fails before any identity read or port call', async () => {
  const r = await rig()
  const res = await r.mgr.start(startReq({ options: { quality: 'balanced', audio: false, clipboard: false, screenOff: false, alwaysOnTop: false, record: true } }))
  expectErr(res, 'UNIMPLEMENTED')
  assert.equal(r.h.identityCalls.length, 0)
  assert.equal(r.port.specs.length, 0)
})

test('wrapper: a second start while one is starting, running or stopping is BUSY and spawns nothing', async () => {
  const r = await rig()
  const pending = await begin(r)
  await assertBusy(r)
  r.port.sup.feed(T.hello(), T.started())
  await flush()
  expectOk(await pending)
  await assertBusy(r)
  r.port.sup.feed(T.out('INFO: 59 fps\r\n'))
  await flush()
  await assertBusy(r)
  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  assert.equal(r.mgr.status().state, 'stopping')
  await assertBusy(r)
  r.port.sup.feed(T.exited(0), T.end())
  r.port.sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(r.port.specs.length, 1)
})

test('wrapper: stop during starting (supervisor spawned, helper not yet ready) ends idle and is startable again', async () => {
  const r = await rig()
  const pending = await begin(r)
  const sup = r.port.sup
  sup.feed(T.hello(), T.started())
  await flush()
  expectOk(await pending)
  assert.equal(r.mgr.status().state, 'starting')
  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  assert.equal(sup.count('STOP\n'), 1)
  sup.feed(T.stop('command'), T.signaled(2), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(r.mgr.status().state, 'idle')
  assert.equal(r.mgr.status().reason, MSG.stopped)
  const next = r.mgr.start(startReq())
  await flush()
  r.h.resolveIdentity()
  await flush()
  assert.equal(r.port.specs.length, 2)
  void next
})

test('wrapper: stop before the supervisor says HELLO writes STOP and never GO', async () => {
  const r = await rig()
  await begin(r)
  const sup = r.port.sup
  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  sup.feed(T.hello(), T.refused('cancelled'), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(sup.count('GO\n'), 0)
  assert.equal(r.mgr.status().state, 'idle')
})

interface WrapCloseCase { name: string; frames: Uint8Array[]; reason: string }

const WRAP_CASES: WrapCloseCase[] = [
  { name: 'exited code 0', frames: [T.exited(0)], reason: MSG.stopped },
  { name: 'signaled SIGINT', frames: [T.signaled(2)], reason: MSG.stopped },
  { name: 'signaled SIGTERM', frames: [T.signaled(15)], reason: MSG.terminated },
  { name: 'signaled SIGKILL', frames: [T.signaled(9)], reason: MSG.killed },
  { name: 'exited code 1', frames: [T.exited(1)], reason: MSG.error },
  { name: 'exited code 137', frames: [T.exited(137)], reason: MSG.error },
  { name: 'signaled SIGHUP', frames: [T.signaled(1)], reason: MSG.error },
  { name: 'signaled SIGSEGV', frames: [T.signaled(11)], reason: MSG.error },
]

for (const c of WRAP_CASES) {
  test(`wrapper: requested stop then supervisor reports ${c.name}: idle, reason matches`, async () => {
    const r = await rig()
    await runUp(r)
    const sup = r.port.sup
    const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
    await flush()
    sup.feed(T.stop('command'), ...c.frames, T.end())
    sup.closeProcess(0)
    await flush()
    assert.equal(stopping.settled, true)
    const s = r.mgr.status()
    assert.equal(s.state, 'idle')
    assert.equal(s.error, null)
    assert.equal(s.reason, c.reason)
    assertHonest(r.h.published)
  })
}

test('wrapper: stop that escalates to the supervisor SIGTERM and ends with the helper SIGTERMed reports the terminated wording', async () => {
  const r = await rig()
  await runUp(r)
  const sup = r.port.sup
  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  r.h.clock.advance(2000)
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
  sup.feed(T.stop('command'), T.ladder('INT'), T.ladder('TERM'), T.signaled(15), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(r.mgr.status().reason, MSG.terminated)
})

test('wrapper: unrequested helper exit through the supervisor is unchanged', async () => {
  const r = await rig()
  await runUp(r)
  r.port.sup.feed(T.exited(0), T.end())
  r.port.sup.closeProcess(0)
  await flush()
  assert.equal(r.mgr.status().state, 'idle')
  assert.equal(r.mgr.status().reason, 'The mirror window was closed.')
})

test('wrapper: quarantine without ownership uncertainty keeps the plain wording; start stays BUSY; a late close frees the slot', async () => {
  const r = await rig()
  await runUp(r)
  const sup = r.port.sup
  const stopping = track(r.mgr.stop(r.mgr.status().sessionId))
  await flush()
  r.h.clock.advance(6000)
  await flush()
  assert.equal(stopping.settled, true)
  const s = r.mgr.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.equal(s.error?.message, MSG.plainQuarantine)
  assert.deepEqual(sup.signals, ['SIGTERM'], 'SIGKILL is never sent to the supervisor')
  await assertBusy(r)
  sup.feed(T.signaled(9), T.end())
  sup.closeProcess(0)
  await flush()
  const next = r.mgr.start(startReq())
  await flush()
  r.h.resolveIdentity()
  await flush()
  assert.equal(r.port.specs.length, 2)
  void next
  assertHonest(r.h.published)
})

test('wrapper: quarantine after the supervisor was told to start but the channel failed says the state could not be confirmed', async () => {
  const r = await rig({ configure: (port) => { port.configure = (sup) => { sup.goThrows = true } } })
  const pending = await begin(r)
  const sup = r.port.sup
  sup.feed(T.hello())
  await flush()
  expectOk(await pending)
  assert.equal(r.mgr.status().state, 'failed')
  r.h.clock.advance(6000)
  await flush()
  const s = r.mgr.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.equal(s.error?.message, MSG.uncertain)
  await assertBusy(r)
  assertHonest(r.h.published)
})

test('wrapper: START_TIMEOUT with ownership uncertainty keeps START_TIMEOUT and uses the uncertain wording', async () => {
  const r = await rig()
  const pending = await begin(r)
  const sup = r.port.sup
  sup.feed(T.hello())
  await flush()
  expectOk(await pending)
  assert.deepEqual(sup.writes, ['GO\n'])
  r.h.clock.advance(10000)
  await flush()
  assert.equal(r.mgr.status().error?.code, 'START_TIMEOUT')
  sup.failProcess(new Error('channel broke'))
  await flush()
  r.h.clock.advance(6000)
  await flush()
  const s = r.mgr.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'START_TIMEOUT')
  assert.equal(s.error?.message, MSG.uncertain)
  await assertBusy(r)
})

test('wrapper: START_TIMEOUT without uncertainty keeps the existing quarantine wording', async () => {
  const r = await rig()
  const pending = await begin(r)
  const sup = r.port.sup
  sup.feed(T.hello())
  await flush()
  expectOk(await pending)
  r.h.clock.advance(10000)
  await flush()
  r.h.clock.advance(6000)
  await flush()
  const s = r.mgr.status()
  assert.equal(s.error?.code, 'START_TIMEOUT')
  assert.equal(s.error?.message, MSG.timeoutQuarantine)
})

test('wrapper race: the supervisor is deleted between availability and spawn: the start fails cleanly, no port call, slot free', async () => {
  const r = await rig()
  const pending = r.mgr.start(startReq()) // availability was validated synchronously inside start()
  await flush()
  r.fs.remove() // deleted while the identity preflight is pending
  r.h.resolveIdentity()
  await flush()
  const res = await pending
  expectErr(res, 'HELPER_EXITED')
  assert.equal(r.port.specs.length, 0)
  assert.notEqual(r.mgr.status().state, 'starting')
  assert.equal(r.h.clock.pending, 0)
  if (!res.ok) assert.ok(!res.error.message.includes(SECRET))
  // still missing: the next start is refused up front, without reading the phone
  const identityCalls = r.h.identityCalls.length
  const again = await r.mgr.start(startReq())
  expectErr(again, 'HELPER_MISSING')
  assert.equal(r.h.identityCalls.length, identityCalls)
  assert.equal(r.port.specs.length, 0)
  // restored: startable
  r.fs.install()
  const third = r.mgr.start(startReq())
  await flush()
  r.h.resolveIdentity()
  await flush()
  assert.equal(r.port.specs.length, 1)
  void third
})

test('wrapper race: the supervisor is replaced by a symlink before spawn is refused the same way', async () => {
  const r = await rig()
  const pending = r.mgr.start(startReq())
  await flush()
  r.fs.install(GOOD_PATH, { isSymlink: true })
  r.h.resolveIdentity()
  await flush()
  expectErr(await pending, 'HELPER_EXITED')
  assert.equal(r.port.specs.length, 0)
})

test('wrapper race: double stop writes STOP once and settles both callers', async () => {
  const r = await rig()
  await runUp(r)
  const sup = r.port.sup
  const id = r.mgr.status().sessionId
  const a = track(r.mgr.stop(id))
  const b = track(r.mgr.stop(id))
  const c = track(r.mgr.stopCurrent())
  await flush()
  assert.equal(sup.count('STOP\n'), 1)
  assert.equal(a.settled || b.settled || c.settled, false)
  sup.feed(T.exited(0), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(a.settled && b.settled && c.settled, true)
  assert.equal(r.mgr.status().state, 'idle')
  assert.equal(r.mgr.status().reason, MSG.stopped)
  // a stop after the fact changes nothing
  const before = r.mgr.status()
  const late = await r.mgr.stop(id)
  assert.deepEqual(late, before)
  assert.equal(sup.count('STOP\n'), 1)
})

test('wrapper race: a stale session id never stops the owned session', async () => {
  const r = await rig()
  await runUp(r)
  const sup = r.port.sup
  await r.mgr.stop('not-the-session')
  await r.mgr.stop(undefined)
  assert.equal(sup.count('STOP\n'), 0)
  assert.equal(r.mgr.status().state, 'running')
})

test('wrapper race: start after shutdown is refused and never touches the port', async () => {
  const r = await rig()
  await runUp(r)
  const sup = r.port.sup
  const down = track(r.mgr.shutdown())
  await flush()
  assert.equal(sup.count('STOP\n'), 1)
  sup.feed(T.exited(0), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(down.settled, true)
  const specs = r.port.specs.length
  const identityCalls = r.h.identityCalls.length
  const res = await r.mgr.start(startReq())
  expectErr(res, 'BUSY')
  assert.equal(r.port.specs.length, specs)
  assert.equal(r.h.identityCalls.length, identityCalls)
})

test('wrapper race: shutdown with no session, then start, is refused', async () => {
  const r = await rig()
  await r.mgr.shutdown()
  expectErr(await r.mgr.start(startReq()), 'BUSY')
  assert.equal(r.port.specs.length, 0)
  assert.equal(r.h.identityCalls.length, 0)
})

test('wrapper race: shutdown during the identity preflight spawns nothing', async () => {
  const r = await rig()
  const pending = r.mgr.start(startReq())
  await flush()
  await r.mgr.shutdown()
  expectErr(await pending, 'CANCELLED')
  r.h.resolveIdentity()
  await flush()
  assert.equal(r.port.specs.length, 0)
})

test('wrapper: status and diagnostics never carry the supervisor path or the connection serial', async () => {
  const r = await rig()
  await runUp(r)
  const text = allText(r.h.published) + JSON.stringify(r.mgr.status())
  assert.ok(!text.includes(SERIAL))
  assert.ok(!text.includes(GOOD_PATH))
  assert.ok(!text.includes(SECRET))
  const stopping = r.mgr.stop(r.mgr.status().sessionId)
  await flush()
  r.port.sup.feed(T.exited(0), T.end())
  r.port.sup.closeProcess(0)
  await stopping
  assert.ok(!allText(r.h.published).includes(GOOD_PATH))
})

// ---- refused mode through the manager ----

async function refusedRig(packaged: boolean, env: Record<string, string | undefined>): Promise<{ h: Harness; mgr: MirrorManager; port: FakePort }> {
  const dev = await import('../src/main/lib/mirror-sup-dev.ts')
  const h = new Harness()
  const port = new FakePort()
  const deps = dev.applyDevSupervisor(h.deps, { packaged, env, fs: validFs(), port })
  return { h, mgr: new MirrorManager(deps), port }
}

for (const c of [
  { name: 'packaged build with the flag', packaged: true, env: { DROIDWIRE_DEV_MIRROR_SUPERVISOR: '1', DROIDWIRE_DEV_MIRROR_SUPERVISOR_PATH: GOOD_PATH } },
  { name: 'malformed flag', packaged: false, env: { DROIDWIRE_DEV_MIRROR_SUPERVISOR: 'true', DROIDWIRE_DEV_MIRROR_SUPERVISOR_PATH: GOOD_PATH } },
  { name: 'flag without a path', packaged: false, env: { DROIDWIRE_DEV_MIRROR_SUPERVISOR: '1' } },
]) {
  test(`refused (${c.name}): the manager is unavailable and start fails without reading the phone or touching the port`, async () => {
    const { h, mgr, port } = await refusedRig(c.packaged, c.env)
    const s = mgr.status()
    assert.equal(s.state, 'unavailable')
    assert.ok(s.reason && s.reason.length > 0)
    assert.ok(!s.reason.includes(GOOD_PATH))
    const res = await mgr.start(startReq())
    expectErr(res, 'HELPER_MISSING')
    assert.equal(h.identityCalls.length, 0)
    assert.equal(port.specs.length, 0)
    mgr.refreshAvailability()
    assert.equal(mgr.status().state, 'unavailable')
    await mgr.shutdown()
  })
}

test('direct mode through applyDevSupervisor leaves the plain harness manager behaviour untouched', async () => {
  const dev = await import('../src/main/lib/mirror-sup-dev.ts')
  const h = new Harness()
  const port = new FakePort()
  const deps = dev.applyDevSupervisor(h.deps, { packaged: false, env: {}, fs: new FakeDevFs(), port })
  assert.equal(deps, h.deps)
  const mgr = new MirrorManager(deps)
  const pending = mgr.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  expectOk(await pending)
  assert.equal(h.spawnCalls.length, 1, 'the base direct spawn was used')
  assert.equal(port.specs.length, 0)
})
