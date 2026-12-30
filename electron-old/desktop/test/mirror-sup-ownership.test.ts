// Wave 17 Part A: the ownership-uncertain event.
// Real MirrorManager + Harness. Written before the implementation: the manager does not listen to the event yet.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import { createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import { FakePort, T, cat } from './fixtures/mirror-sup-fakes.ts'
import { UncertainHelper } from './fixtures/mirror-sup-fakes.ts'
import { Harness, expectErr, expectOk, flush, startReq, track } from './mirror-harness.ts'

async function begin(h: Harness, child: UncertainHelper): Promise<{ result: Promise<PhoneResult<MirrorSessionStatus>>; child: UncertainHelper }> {
  h.queueChild(child)
  const b = await h.begin()
  assert.equal(b.child, child)
  return { result: b.result, child }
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

async function assertFree(h: Harness): Promise<UncertainHelper> {
  const spawns = h.spawnCalls.length
  const next = new UncertainHelper()
  h.queueChild(next)
  const attempt = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, spawns + 1, 'a new helper was spawned, so the slot was free')
  expectOk(await attempt)
  return next
}

test('error after ownership-uncertain with no spawn keeps the slot BUSY through the whole ladder, then quarantines', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper({ closeOn: [] }))
  child.emitUncertain()
  child.emitError(new Error('EPIPE'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.deepEqual(child.kills, ['SIGINT'])
  await assertBusy(h)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  await assertBusy(h)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  await assertBusy(h)
  h.clock.advance(2000)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
  assert.equal(h.clock.pending, 0, 'the ladder ended')
})

test('quarantine after the ladder keeps the previous-helper BUSY message and still frees on a confirmed close', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper({ closeOn: [] }))
  child.emitUncertain()
  child.emitError(new Error('EPIPE'))
  await flush()
  h.clock.advance(6000)
  await flush()
  const attempt = track(h.manager.start(startReq()))
  await flush()
  assert.ok(attempt.value)
  expectErr(attempt.value, 'BUSY')
  if (!attempt.value.ok) assert.match(attempt.value.error.message, /previous mirror helper/)
  child.exit(null, 'SIGKILL')
  await flush()
  await assertFree(h)
})

test('error with neither ownership-uncertain nor spawn still releases the slot (existing behaviour)', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper())
  child.emitError(new Error('spawn ENOENT'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.deepEqual(child.kills, [], 'a process that never existed is not signalled')
  await assertFree(h)
})

test('error after a real spawn behaves as before (control): failed, ladder, BUSY until close', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper({ closeOn: [] }))
  child.emitSpawn()
  child.emitError(new Error('boom'))
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  await assertBusy(h)
})

test('ownership-uncertain never changes status().state, publishes nothing and never signals by itself', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper())
  const before = h.manager.status()
  const published = h.published.length
  child.emitUncertain('x')
  child.emitUncertain('y')
  await flush()
  assert.deepEqual(h.manager.status(), before)
  assert.equal(h.published.length, published)
  assert.equal(h.manager.status().state, 'starting')
  assert.deepEqual(child.kills, [])
  assert.equal(h.clock.pending, 1, 'only the start timer is armed')
  await assertBusy(h)
})

test('ownership-uncertain while running leaves running untouched', async () => {
  const h = new Harness()
  const child = h.queueChild(new UncertainHelper()) as UncertainHelper
  const { result } = await h.begin()
  child.emitSpawn()
  child.out('INFO: 59 fps\n')
  await flush()
  expectOk(await result)
  child.emitUncertain()
  await flush()
  assert.equal(h.manager.status().state, 'running')
  assert.deepEqual(child.kills, [])
})

test('ownership-uncertain does not mean spawned: close(null, null) after it releases the slot', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper({ closeOn: [] }))
  child.emitUncertain()
  child.emitError(new Error('EPIPE'))
  await flush()
  await assertBusy(h)
  child.exit(null, null)
  await flush()
  assert.equal(h.manager.status().state, 'failed', 'the first failure is kept')
  assert.equal(h.clock.pending, 0, 'the ladder is cancelled by the release')
  await assertFree(h)
})

test('close(null, null) in the middle of the ladder releases without further signals', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper({ closeOn: [] }))
  child.emitUncertain()
  child.emitError(new Error('EPIPE'))
  await flush()
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  child.exit(null, null)
  await flush()
  h.clock.advance(10000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  await assertFree(h)
})

test('a late ownership-uncertain from an old child changes nothing for the new session', async () => {
  const h = new Harness()
  const { child: old } = await begin(h, new UncertainHelper())
  old.emitError(new Error('spawn ENOENT'))
  await flush()
  const next = await assertFree(h)
  const status = h.manager.status()
  const published = h.published.length
  old.emitUncertain('late')
  await flush()
  assert.deepEqual(h.manager.status(), status)
  assert.equal(h.published.length, published)
  // the new session did not inherit the flag: its own error before spawn still releases the slot
  next.emitError(new Error('spawn ENOENT'))
  await flush()
  await assertFree(h)
})

test('ownership-uncertain from an old child after a later session already failed does not suppress that session\'s release', async () => {
  const h = new Harness()
  const { child: first } = await begin(h, new UncertainHelper())
  first.emitUncertain()
  first.emitError(new Error('EPIPE'))
  await flush()
  first.exit(null, null)
  await flush()
  const second = await assertFree(h)
  first.emitUncertain('very late')
  second.emitError(new Error('spawn ENOENT'))
  await flush()
  assert.deepEqual(second.kills, [], 'no ladder: the second process never existed')
  await assertFree(h)
})

test('ownership-uncertain arriving after the error (wrong order) does not retroactively change the release', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper())
  child.emitError(new Error('spawn ENOENT'))
  await flush()
  child.emitUncertain()
  await flush()
  await assertFree(h)
})

test('a stop requested while ownership is uncertain runs the normal ladder and ends idle on close', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper())
  child.emitUncertain()
  const stopping = track(h.manager.stop(h.sessionId!))
  await flush()
  assert.deepEqual(child.kills[0], 'SIGINT')
  await flush()
  assert.equal(stopping.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  await assertFree(h)
})

test('a stop requested while uncertain, then an error with no spawn: still owned (no release on error)', async () => {
  const h = new Harness()
  const { child } = await begin(h, new UncertainHelper({ closeOn: [] }))
  child.emitUncertain()
  void h.manager.stop(h.sessionId!)
  await flush()
  child.emitError(new Error('EPIPE'))
  await flush()
  await assertBusy(h)
})

// ---- through the adapter ----

function rig(): { h: Harness; port: FakePort } {
  const port = new FakePort()
  const h: Harness = new Harness({
    deps: {
      spawn: (clientPath, args, env) => {
        h.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        return createSupHelper({ port, supervisorPath: '/sup/dwsup', helperPath: clientPath, helperArgs: args, env, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
      },
    },
  })
  return { h, port }
}

async function startSup(h: Harness): Promise<void> {
  const pending = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  await pending
}

test('adapter: GO throws -> ownership-uncertain + error, manager BUSY, REFUSED + END + close frees the slot via close(null, null)', async () => {
  const { h, port } = rig()
  await startSup(h)
  const sup = port.sup
  sup.goThrows = true
  sup.feed(T.hello())
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
  sup.feed(cat(T.refused('cancelled'), T.end()))
  sup.closeProcess(0)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  const spawns = h.spawnCalls.length
  const next = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, spawns + 1)
  void next
})

test('adapter: io error after GO with no STARTED keeps the manager BUSY even without any manager timer firing', async () => {
  const { h, port } = rig()
  await startSup(h)
  port.sup.feed(T.hello())
  port.sup.failProcess(new Error('EPIPE'), 'io')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusy(h)
})

test('adapter: no GO ever written + typed error is proof of absence: the manager slot is free and no signal was sent', async () => {
  const { h, port } = rig()
  await startSup(h)
  port.sup.failProcess(new Error('spawn ENOENT'), 'supervisor-not-started')
  await flush()
  assert.deepEqual(port.sup.signals, [])
  const spawns = h.spawnCalls.length
  const next = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, spawns + 1)
  void next
})

// ---- adapter event contract (no manager) ----

test('adapter: ownership-uncertain is never emitted for proven-absent paths, and spawn only comes from STARTED', () => {
  const run = (script: (p: FakePort) => void, expectUncertain: number, expectSpawn: number, label: string): void => {
    const port = new FakePort()
    const helper = createSupHelper({ port, supervisorPath: '/s', helperPath: '/h', helperArgs: [], env: {}, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
    let u = 0
    let s = 0
    helper.onOwnershipUncertain?.(() => { u++ })
    helper.on('spawn', () => { s++ })
    helper.on('error', () => undefined)
    script(port)
    assert.equal(u, expectUncertain, `uncertain ${label}`)
    assert.equal(s, expectSpawn, `spawn ${label}`)
  }
  run((p) => p.sup.failProcess(new Error('x'), 'supervisor-not-started'), 0, 0, 'typed not started')
  run((p) => { p.sup.feed(T.hello(), T.refused('cancelled'), T.end()); p.sup.closeProcess(0) }, 0, 0, 'refused')
  run((p) => p.sup.closeProcess(1), 0, 0, 'closed before hello')
  run((p) => { p.sup.feed(T.hello(), T.started(5)); p.sup.failProcess(new Error('x')) }, 1, 1, 'error after started: real spawn plus uncertain error')
  run((p) => { p.sup.feed(T.hello()); p.sup.closeProcess(0) }, 1, 0, 'close after GO without STARTED')
  run((p) => { p.sup.feed(T.hello(), T.started(5)) }, 0, 1, 'normal start')
})

test('adapter: every registered ownership-uncertain listener is called exactly once, with a short reason', () => {
  const port = new FakePort()
  const helper = createSupHelper({ port, supervisorPath: '/s', helperPath: '/h', helperArgs: [], env: {}, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
  const a: string[] = []
  const b: string[] = []
  helper.onOwnershipUncertain?.((r: string) => a.push(r))
  helper.onOwnershipUncertain?.((r: string) => b.push(r))
  helper.on('error', () => undefined)
  port.sup.feed(T.hello())
  port.sup.closeProcess(0)
  assert.equal(a.length, 1)
  assert.equal(b.length, 1)
  assert.ok(a[0] && a[0].length > 0 && a[0].length < 200)
})
