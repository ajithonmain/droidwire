import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeHelper, expectErr, expectOk, flush, makeHarness, startReq, track } from './mirror-harness.ts'
import type { Harness } from './mirror-harness.ts'
import type { MirrorManagerApi } from '../src/main/lib/mirror-deps.ts'

// Harness timers: stopGraceMs 2000, termGraceMs 2000, killWaitMs 2000.

type WithStopCurrent = MirrorManagerApi & { stopCurrent(): Promise<void> }

function sc(h: Harness): WithStopCurrent {
  return h.manager as unknown as WithStopCurrent
}

async function assertBusyNoSpawn(h: Harness): Promise<void> {
  const spawns = h.spawnCalls.length
  const attempt = track(h.manager.start(startReq()))
  await flush()
  assert.equal(attempt.settled, true)
  assert.ok(attempt.value)
  expectErr(attempt.value, 'BUSY')
  assert.equal(h.spawnCalls.length, spawns)
}

test('stopCurrent exists as a method returning a promise', () => {
  const h = makeHarness()
  assert.equal(typeof sc(h).stopCurrent, 'function')
})

test('idle: stopCurrent resolves immediately with no signals and the manager stays usable', async () => {
  const h = makeHarness()
  const p = track(sc(h).stopCurrent())
  await flush()
  assert.equal(p.settled, true)
  assert.equal(p.ok, true)
  assert.deepEqual(h.allKills(), [])
  assert.equal(h.clock.pending, 0)
  const { result, child } = await h.begin()
  child.emitSpawn()
  expectOk(await result)
})

test('running: stopCurrent sends SIGINT, resolves when the child closes, state idle', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  const p = track(sc(h).stopCurrent())
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(p.settled, true)
  assert.equal(p.ok, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('starting (spawned, not ready): stopCurrent stops the child via the ladder', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  await sc(h).stopCurrent()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('ladder: child ignoring SIGINT gets SIGTERM after stopGraceMs and SIGKILL after termGraceMs', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.ignoring('SIGINT', 'SIGTERM'))
  await h.run()
  const p = track(sc(h).stopCurrent())
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(1999)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(1)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(p.settled, false)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(p.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('quarantine: immortal child, stopCurrent resolves after the ladder gives up, start stays BUSY until the late close', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const p = track(sc(h).stopCurrent())
  await flush()
  h.clock.advance(2000)
  h.clock.advance(2000)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(p.settled, true, 'stopCurrent resolves when the ladder gives up')
  assert.equal(p.ok, true)
  await assertBusyNoSpawn(h)
  assert.equal(h.spawnCalls.length, 1)
  child.exit(null, 'SIGKILL')
  await flush()
  const { result, child: second } = await h.begin()
  second.emitSpawn()
  expectOk(await result)
  assert.equal(h.spawnCalls.length, 2)
})

test('during identity preflight: cancels it, aborts the signal, never spawns, start resolves CANCELLED', async () => {
  const h = makeHarness()
  const start = h.manager.start(startReq())
  await flush()
  assert.equal(h.identityCalls.length, 1)
  const p = track(sc(h).stopCurrent())
  await flush()
  assert.equal(h.identityCalls[0]?.signal.aborted, true)
  expectErr(await start, 'CANCELLED')
  assert.equal(p.settled, true)
  assert.equal(h.spawnCalls.length, 0)
  // A late identity result must not resurrect the start.
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, 0)
  assert.deepEqual(h.allKills(), [])
})

test('after a normal close, stopCurrent leaves the manager able to start a NEW session with a new sessionId', async () => {
  const h = makeHarness()
  await h.run()
  assert.equal(h.sessionId, 's1')
  await sc(h).stopCurrent()
  const { result, child } = await h.begin()
  child.emitSpawn()
  child.out('INFO: 59 fps\n')
  await flush()
  const status = expectOk(await result)
  assert.equal(status.sessionId, 's2')
  assert.equal(h.spawnCalls.length, 2)
  assert.equal(h.manager.status().state, 'running')
})

test('contrast: after shutdown() start is BUSY, after stopCurrent() it is accepted', async () => {
  const a = makeHarness()
  await a.run()
  await a.manager.shutdown()
  expectErr(await a.manager.start(startReq()), 'BUSY')
  assert.equal(a.spawnCalls.length, 1)

  const b = makeHarness()
  await b.run()
  await sc(b).stopCurrent()
  const { result, child } = await b.begin()
  child.emitSpawn()
  expectOk(await result)
  assert.equal(b.spawnCalls.length, 2)
})

test('repeated and concurrent stopCurrent calls share one ladder and send no second SIGINT', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.ignoring('SIGINT'))
  await h.run()
  const a = track(sc(h).stopCurrent())
  const b = track(sc(h).stopCurrent())
  await flush()
  const c = track(sc(h).stopCurrent())
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(2000)
  await flush()
  const d = track(sc(h).stopCurrent())
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  await flush()
  for (const t of [a, b, c, d]) {
    assert.equal(t.settled, true)
    assert.equal(t.ok, true)
  }
  assert.equal(child.kills.filter((s) => s === 'SIGINT').length, 1)
})

test('stopCurrent while a stop(sessionId) ladder is in progress joins it without a second SIGINT', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.ignoring('SIGINT'))
  await h.run()
  const stopped = track(h.manager.stop(h.sessionId))
  await flush()
  const p = track(sc(h).stopCurrent())
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(2000)
  await flush()
  assert.equal(stopped.settled, true)
  assert.equal(p.settled, true)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
})

test('stopCurrent after shutdown() resolves without signals', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  await h.manager.shutdown()
  const before = [...child.kills]
  await sc(h).stopCurrent()
  assert.deepEqual(child.kills, before)
  assert.equal(h.clock.pending, 0)
})

test('stopCurrent after shutdown() of an idle manager resolves and sends no signals', async () => {
  const h = makeHarness()
  await h.manager.shutdown()
  await sc(h).stopCurrent()
  assert.deepEqual(h.allKills(), [])
})

test('stopCurrent after a completed stopCurrent is idempotent and signals nothing', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  await sc(h).stopCurrent()
  await sc(h).stopCurrent()
  assert.deepEqual(child.kills, ['SIGINT'])
})
