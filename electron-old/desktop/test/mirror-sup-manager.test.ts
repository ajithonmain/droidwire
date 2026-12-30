import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import { createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import { FakePort, T, enc } from './fixtures/mirror-sup-fakes.ts'
import { Harness, expectErr, expectOk, flush, startReq, track } from './mirror-harness.ts'

const TIMERS = { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } // equals the harness manager timers

function rig(): { h: Harness; port: FakePort } {
  const port = new FakePort()
  const h: Harness = new Harness({
    deps: {
      spawn: (clientPath, args, env) => {
        h.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        return createSupHelper({
          port, supervisorPath: '/sup/dwsup', helperPath: clientPath, helperArgs: args, env, timers: TIMERS,
        })
      },
    },
  })
  return { h, port }
}

/** Starts a session and resolves the identity preflight; start() settles once the supervisor has been spawned. */
async function begin(h: Harness): Promise<PhoneResult<MirrorSessionStatus>> {
  const pending = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  return pending
}

async function runUp(h: Harness, port: FakePort): Promise<void> {
  const result = await begin(h)
  const sup = port.sup
  sup.feed(T.hello(), T.started())
  await flush()
  expectOk(result)
  sup.feed(T.out('\x1b[32mINFO: 59 fps\x1b[0m\r\n'))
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

test('adapter is wired through the real manager: spawn receives the pinned client path and args', async () => {
  const { h, port } = rig()
  await begin(h)
  assert.equal(port.specs.length, 1)
  const spec = port.specs[0]!
  assert.equal(spec.executable, '/sup/dwsup')
  const sep = spec.args.indexOf('--')
  assert.ok(sep > 0)
  assert.equal(spec.args[sep + 1], '/pin/scrcpy')
  assert.equal(spec.args.includes('--tty-int'), false)
  assert.deepEqual(port.sup.writes, []) // GO waits for hello
})

test('start, ready and stop to idle: STOP is written, outcome and end close the session', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  assert.deepEqual(sup.writes, ['GO\n'])
  const id = h.sessionId!
  const stopping = track(h.manager.stop(id))
  await flush()
  assert.deepEqual(sup.writes, ['GO\n', 'STOP\n'])
  assert.equal(stopping.settled, false)
  sup.feed(T.stop('command'), T.ladder('INT'), T.signaled(2), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
  assert.deepEqual(sup.signals, [])
})

test('after a clean stop a new start spawns a fresh supervisor', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const p = h.manager.stop(h.sessionId!)
  await flush()
  port.sup.feed(T.exited(0), T.end())
  port.sup.closeProcess(0)
  await p
  const second = await begin(h)
  assert.equal(port.handles.length, 2)
  port.sup.feed(T.hello(), T.started(9))
  await flush()
  expectOk(second)
})

test('helper exiting by itself (window closed, code 0) goes idle without any stop signal', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  port.sup.feed(T.exited(0), T.end())
  port.sup.closeProcess(0)
  await flush()
  assert.equal(h.manager.status().state, 'idle')
  assert.deepEqual(port.sup.writes, ['GO\n'])
  assert.deepEqual(port.sup.signals, [])
})

test('helper crashing on its own (SIGSEGV) is a failure, slot released', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  port.sup.feed(T.signaled(11, 1), T.end())
  port.sup.closeProcess(0)
  await flush()
  const st = h.manager.status()
  assert.equal(st.state, 'failed')
  assert.equal(st.error?.code, 'HELPER_EXITED')
  const next = track(h.manager.start(startReq()))
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, 2)
  void next
})

test('cancel before hello: stop() kills with SIGINT, STOP is written, refused cancelled returns the manager to idle and startable', async () => {
  const { h, port } = rig()
  await begin(h)
  const sup = port.sup
  assert.deepEqual(sup.writes, [])
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  assert.equal(sup.count('GO\n'), 0)
  assert.ok(sup.count('STOP\n') <= 1)
  sup.feed(T.hello(), T.refused('cancelled'), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(sup.count('GO\n'), 0, 'no GO after a STOP was decided')
  assert.equal(sup.count('STOP\n'), 1)
  assert.equal(h.manager.status().state, 'idle')
  assert.deepEqual(sup.signals, [])
  // slot is free: a new start proceeds to spawn
  const next = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(port.handles.length, 2)
  expectOk(await next)
})

test('refused start (path): manager reports failure and the slot is free again', async () => {
  const { h, port } = rig()
  await begin(h)
  port.sup.feed(T.hello(), T.refused('path'), T.end())
  port.sup.closeProcess(65)
  await flush()
  const st = h.manager.status()
  assert.equal(st.state, 'failed')
  assert.equal(st.error?.code, 'HELPER_EXITED')
  const next = h.manager.start(startReq())
  await flush()
  assert.equal(h.identityCalls.length, 2)
  h.resolveIdentity()
  await flush()
  assert.equal(port.handles.length, 2)
  void next
})

test('supervisor dies with no outcome: manager failed, slot BUSY (quarantine), no signal or STOP from the ladder', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  sup.closeProcess(null, 'SIGKILL')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
  await assertBusy(h)
  h.clock.advance(7000) // through the whole manager ladder
  await flush()
  await assertBusy(h)
  assert.deepEqual(sup.signals, [])
  assert.equal(sup.count('STOP\n'), 0)
  assert.equal(sup.endLifelineCalls, 0)
  assert.equal(h.manager.status().state, 'failed')
})

test('supervisor dies after GO with no STARTED: ownership is unproven, so manager failed and slot BUSY (wave 16 rule 3)', async () => {
  const { h, port } = rig()
  await begin(h)
  port.sup.feed(T.hello())
  port.sup.closeProcess(1)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
  h.clock.advance(7000)
  await flush()
  await assertBusy(h)
  assert.equal(port.sup.signals.length, 0)
})

test('uncertain outcome: manager failed and slot stays BUSY, nothing forwarded as SIGKILL', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  sup.feed(T.uncertain('unkillable'), T.end())
  sup.closeProcess(70)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
  h.clock.advance(7000)
  await flush()
  await assertBusy(h)
  assert.deepEqual(sup.signals, [])
})

test('protocol violation while running: manager failed, STOP sent once, slot BUSY', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  port.sup.feed(enc('BOGUS\n'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(port.sup.count('STOP\n'), 1)
  await assertBusy(h)
  port.sup.closeProcess(0)
  await flush()
  await assertBusy(h) // a violation never yields close, so ownership is never released by it
})

test('manager ladder against a supervisor that ignores STOP: SIGTERM forwarded once, SIGKILL never, then quarantine BUSY', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  assert.equal(sup.count('STOP\n'), 1)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
  h.clock.advance(2000) // manager SIGKILL step
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
  assert.equal(stopping.settled, false)
  h.clock.advance(2000)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'failed')
  assert.deepEqual(sup.signals, ['SIGTERM'])
  assert.equal(sup.count('STOP\n'), 1)
  assert.equal(sup.endLifelineCalls, 0)
  await assertBusy(h)
})

test('quarantined slot is freed when the supervisor finally delivers outcome, end and close', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  const stopping = h.manager.stop(h.sessionId!)
  await flush()
  h.clock.advance(6000)
  await flush()
  await stopping
  await assertBusy(h)
  sup.feed(T.signaled(9), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(h.manager.status().state, 'failed') // first failure is kept
  const next = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(port.handles.length, 2)
  void next
})

test('stop of a supervisor that honours TERM: STOP then SIGTERM, outcome closes the session before SIGKILL step', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const sup = port.sup
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
  sup.feed(T.signaled(15), T.end())
  sup.closeProcess(0)
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  h.clock.advance(10000)
  await flush()
  assert.deepEqual(sup.signals, ['SIGTERM'])
})

test('start timeout (never ready) stops the supervisor with STOP, never SIGKILL', async () => {
  const { h, port } = rig()
  const result = await begin(h)
  port.sup.feed(T.hello(), T.started())
  await flush()
  expectOk(result)
  h.clock.advance(10000)
  await flush()
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(port.sup.count('STOP\n'), 1)
  h.clock.advance(20000)
  await flush()
  assert.ok(port.sup.signals.every((s) => s === 'SIGTERM'))
})

test('shutdown is bounded against a supervisor that ignores everything, and start is refused afterwards', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const down = track(h.manager.shutdown())
  await flush()
  assert.equal(down.settled, false)
  h.clock.advance(6000)
  await flush()
  assert.equal(down.settled, true)
  assert.deepEqual(port.sup.signals, ['SIGTERM'])
  expectErr(await h.manager.start(startReq()), 'BUSY')
})

test('shutdown with a cooperative supervisor resolves on its close and sends only STOP', async () => {
  const { h, port } = rig()
  await runUp(h, port)
  const down = track(h.manager.shutdown())
  await flush()
  port.sup.feed(T.signaled(2), T.end())
  port.sup.closeProcess(0)
  await flush()
  assert.equal(down.settled, true)
  assert.equal(h.clock.pending, 0)
  assert.deepEqual(port.sup.signals, [])
  assert.equal(port.sup.count('STOP\n'), 1)
})

test('readiness from sanitized pty output drives the manager (ANSI wrapped), and a zero-fps line does not', async () => {
  const { h, port } = rig()
  const result = await begin(h)
  port.sup.feed(T.hello(), T.started())
  await flush()
  expectOk(result)
  port.sup.feed(T.out('\x1b[32mINFO: 0 fps\x1b[0m\r\n'))
  await flush()
  assert.equal(h.manager.status().state, 'starting')
  port.sup.feed(T.out('\x1b[32mINFO: 30 fps\x1b[0m\r\n'))
  await flush()
  assert.equal(h.manager.status().state, 'running')
})
