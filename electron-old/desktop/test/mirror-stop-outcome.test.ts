import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeHelper, flush, makeHarness, startReq, expectOk, expectErr } from './mirror-harness.ts'
import type { Harness } from './mirror-harness.ts'
import type { HelperSignal } from '../src/main/lib/mirror-deps.ts'

// Oracles from the wave-23 spec. Harness timers: stopGraceMs 2000, termGraceMs 2000, killWaitMs 2000, start 10000.

const outcomes = (h: Harness): unknown[] => h.published.map((s) => s.stopOutcome)
/** Every published status except the listed indexes must carry an explicit null. */
function assertNullExcept(h: Harness, allowed: Record<number, string>): void {
  h.published.forEach((s, i) => {
    if (i in allowed) assert.equal(s.stopOutcome, allowed[i], `status #${i} (${s.state})`)
    else assert.equal(s.stopOutcome, null, `status #${i} (${s.state}) must have stopOutcome null`)
  })
}
const idleIdx = (h: Harness): number[] => h.published.flatMap((s, i) => (s.state === 'idle' ? [i] : []))

const M1: [number | null, string | null, string][] = [
  [null, 'SIGKILL', 'force-killed'],
  [null, 'SIGTERM', 'terminated'],
  [0, null, 'clean'],
  [null, 'SIGINT', 'clean'],
  [1, null, 'error'],
  [137, null, 'error'],
  [null, 'SIGHUP', 'error'],
  [0, 'SIGINT', 'error'],
  [2, 'SIGINT', 'error'],
  [null, null, 'error'],
  [0, 'SIGTERM', 'terminated'],
  [1, 'SIGKILL', 'force-killed'],
]

for (const [code, signal, want] of M1) {
  test(`M1 requested stop closing with code=${code} signal=${signal} -> ${want}`, async () => {
    const h = makeHarness()
    h.queueChild(FakeHelper.immortal())
    const { child } = await h.run()
    const stopping = h.manager.stop(h.sessionId)
    await flush()
    assert.equal(h.manager.status().state, 'stopping')
    assert.equal(h.manager.status().stopOutcome, null)
    child.exit(code, signal)
    await stopping
    const last = h.published[h.published.length - 1]
    assert.equal(last.state, 'idle')
    assert.equal(last.stopOutcome, want)
    assert.ok(last.reason && last.reason.length > 0, 'human reason kept')
    assert.equal(h.manager.status().stopOutcome, want)
    const idx = h.published.length - 1
    assertNullExcept(h, { [idx]: want })
  })
}

test('M1 reason text stays human and matches the outcome class', async () => {
  const reasons: Record<string, string> = {}
  for (const [code, signal, want] of [[null, 'SIGKILL', 'force-killed'], [null, 'SIGTERM', 'terminated'], [0, null, 'clean'], [1, null, 'error']] as const) {
    const h = makeHarness()
    h.queueChild(FakeHelper.immortal())
    const { child } = await h.run()
    const p = h.manager.stop(h.sessionId)
    await flush()
    child.exit(code, signal)
    await p
    reasons[want] = h.manager.status().reason ?? ''
  }
  assert.match(reasons['force-killed'], /force-killed/)
  assert.match(reasons['terminated'], /terminated/)
  assert.equal(reasons['clean'], 'The mirror was stopped.')
  assert.match(reasons['error'], /error/)
})

test('M1 real ladder: normal helper closes on SIGINT -> clean', async () => {
  const h = makeHarness()
  await h.run()
  await h.manager.stop(h.sessionId)
  assert.deepEqual(h.lastChild.kills, ['SIGINT'])
  assertNullExcept(h, { [h.published.length - 1]: 'clean' })
  assert.equal(h.published[h.published.length - 1].state, 'idle')
})

test('M1 real ladder: helper ignoring SIGINT closes on SIGTERM -> terminated', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.ignoring('SIGINT'))
  const { child } = await h.run()
  const p = h.manager.stop(h.sessionId)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.manager.status().stopOutcome, null)
  h.clock.advance(2000)
  await p
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  const last = h.published[h.published.length - 1]
  assert.equal(last.state, 'idle')
  assert.equal(last.stopOutcome, 'terminated')
  assertNullExcept(h, { [h.published.length - 1]: 'terminated' })
})

test('M1 real ladder: helper ignoring SIGINT and SIGTERM closes on SIGKILL -> force-killed', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.ignoring('SIGINT', 'SIGTERM'))
  const { child } = await h.run()
  const p = h.manager.stop(h.sessionId)
  await flush()
  h.clock.advance(2000)
  await flush()
  assert.equal(h.manager.status().stopOutcome, null, 'no outcome while still escalating')
  h.clock.advance(2000)
  await p
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  const last = h.published[h.published.length - 1]
  assert.equal(last.state, 'idle')
  assert.equal(last.stopOutcome, 'force-killed')
  assertNullExcept(h, { [h.published.length - 1]: 'force-killed' })
})

test('M1 stop while still starting (spawned, not ready) that ends via SIGINT -> clean', async () => {
  const h = makeHarness()
  await h.startUnready()
  await h.manager.stop(h.sessionId)
  const last = h.published[h.published.length - 1]
  assert.equal(last.state, 'idle')
  assert.equal(last.stopOutcome, 'clean')
})

test('M2 requested stop before any helper spawned (launch failure path) -> null, reason kept (no helper close was confirmed)', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { result, child } = await h.begin()
  const stopping = h.manager.stop(h.sessionId)
  await flush()
  assert.equal(h.manager.status().state, 'stopping')
  child.emitError(new Error('ENOENT'))
  await stopping
  await result
  const last = h.published[h.published.length - 1]
  assert.equal(last.state, 'idle')
  assert.equal(last.stopOutcome, null)
  assert.equal(last.reason, 'The mirror was stopped.')
  assertNullExcept(h, {})
})

test('M3 stop during identity preflight (endWithoutHelper idle) -> null', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  await h.manager.stop(h.sessionId)
  await result
  assert.equal(h.manager.status().state, 'idle')
  assertNullExcept(h, {})
})

test('M3 identity rejection (endWithoutHelper idle) -> null', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  h.rejectIdentity()
  expectErr(await result, 'DEVICE_DISCONNECTED')
  assert.equal(h.manager.status().state, 'idle')
  assertNullExcept(h, {})
})

test('M3 identity mismatch refusal (endWithoutHelper idle) -> null', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq({ expectedDeviceKey: 'b'.repeat(32) }))
  await flush()
  h.resolveIdentity()
  expectErr(await result, 'DEVICE_IDENTITY_CHANGED')
  assertNullExcept(h, {})
})

test('M3 unrequested clean exit while running ("window closed") -> null', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  child.exit(0, null)
  await flush()
  const last = h.published[h.published.length - 1]
  assert.equal(last.state, 'idle')
  assert.equal(last.reason, 'The mirror window was closed.')
  assert.equal(last.stopOutcome, null)
  assertNullExcept(h, {})
})

test('M3 unexpected exit while running and before ready -> failed, null', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  child.exit(1, null)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assertNullExcept(h, {})

  const h2 = makeHarness()
  const { child: c2 } = await h2.startUnready()
  c2.exit(0, null)
  await flush()
  assert.equal(h2.manager.status().state, 'failed')
  assertNullExcept(h2, {})
})

test('M3 helper error after spawn -> failed and its stop ladder close keep null', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  child.emitError(new Error('boom'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.ok(child.kills.includes('SIGINT'))
  assertNullExcept(h, {})
})

test('M3 launch error (never spawned, not stop requested) -> failed null; spawn throw -> failed null', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  child.emitError(new Error('ENOENT'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assertNullExcept(h, {})

  const h2 = makeHarness()
  h2.spawnError = new Error('nope')
  const r = h2.manager.start(startReq())
  await flush()
  h2.resolveIdentity()
  expectErr(await r, 'HELPER_EXITED')
  assert.equal(h2.manager.status().state, 'failed')
  assertNullExcept(h2, {})
})

test('M3 start timeout failure, then helper closing after the ladder SIGINT, stays failed with null', async () => {
  const h = makeHarness()
  await h.startUnready()
  h.clock.advance(10000)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assertNullExcept(h, {})
  assert.deepEqual(idleIdx(h), [])
})

test('M3 failure while stop requested (timeout then stop) keeps null even with SIGKILL close', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.startUnready()
  h.clock.advance(10000)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assertNullExcept(h, {})
})

test('M3 quarantine (helper never closes) -> failed null; later late SIGKILL close does not leak outcome', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.run()
  const p = h.manager.stop(h.sessionId)
  await flush()
  h.clock.advance(2000); await flush()
  h.clock.advance(2000); await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  h.clock.advance(2000)
  await p
  await flush()
  const st = h.manager.status()
  assert.equal(st.state, 'failed')
  assert.equal(st.stopOutcome, null)
  assertNullExcept(h, {})
  // quarantined helper later closes: the failure is kept, no confirming idle with an outcome
  child.exit(null, 'SIGKILL')
  await flush()
  assertNullExcept(h, {})
})

test('M3 uncertain ownership failure -> null', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  let notify: (() => void) | null = null
  ;(child as unknown as { onOwnershipUncertain: (cb: () => void) => void }).onOwnershipUncertain = (cb) => { notify = cb }
  await h.run()
  assert.ok(notify)
  ;(notify as unknown as () => void)()
  const p = h.manager.stop(h.sessionId)
  await flush()
  for (let i = 0; i < 3; i++) { h.clock.advance(2000); await flush() }
  await p
  const st = h.manager.status()
  assert.equal(st.state, 'failed')
  assert.match(st.error?.message ?? '', /may still be running/)
  assert.equal(st.stopOutcome, null)
  assertNullExcept(h, {})
})

test('M3 unavailable (refreshAvailability) -> null; constructor status may omit the key but never carries a value', () => {
  const h = makeHarness()
  assert.ok(h.manager.status().stopOutcome === undefined || h.manager.status().stopOutcome === null)
  h.availability = { ok: false, code: 'HELPER_MISSING', reason: 'no scrcpy' } as typeof h.availability
  h.manager.refreshAvailability()
  assert.equal(h.manager.status().state, 'unavailable')
  assert.equal(h.manager.status().stopOutcome, null)
  assertNullExcept(h, {})

  const h2 = makeHarness({ availability: { ok: false, code: 'HELPER_MISSING', reason: 'no scrcpy' } as never })
  assert.ok(h2.manager.status().stopOutcome == null)
})

test('M3 outcome does not leak into the next status or into a new session/generation', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.run()
  const p = h.manager.stop(h.sessionId)
  await flush()
  child.exit(null, 'SIGKILL')
  await p
  const confirmIdx = h.published.length - 1
  assert.equal(h.published[confirmIdx].stopOutcome, 'force-killed')
  // availability refresh changes reason -> new emit right after the confirming status
  h.availability = { ok: false, code: 'HELPER_MISSING', reason: 'gone' } as typeof h.availability
  h.manager.refreshAvailability()
  assert.equal(h.manager.status().state, 'unavailable')
  assert.equal(h.manager.status().stopOutcome, null)
  h.availability = { ok: true, helper: { clientPath: '/pin/scrcpy', serverPath: '/pin/scrcpy-server' }, version: '3.0' }
  h.manager.refreshAvailability()
  assert.equal(h.manager.status().stopOutcome, null)
  // second session, normal run then window close
  const second = await h.run()
  second.child.exit(0, null)
  await flush()
  assertNullExcept(h, { [confirmIdx]: 'force-killed' })
  // generations strictly increase
  h.published.forEach((s, i) => { if (i > 0) assert.ok(s.generation > h.published[i - 1].generation) })
})

test('M3 new start right after a forced stop publishes starting with null outcome', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.run()
  const p = h.manager.stop(h.sessionId)
  await flush()
  child.exit(null, 'SIGTERM')
  await p
  assert.equal(h.manager.status().stopOutcome, 'terminated')
  const r = h.manager.start(startReq())
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().stopOutcome, null)
  await flush()
  h.resolveIdentity()
  await flush()
  h.lastChild.emitSpawn()
  await flush()
  expectOk(await r)
  assert.equal(h.manager.status().stopOutcome, null)
})

test('M3 stop outcome is a fresh value per status: published copies are not shared with the manager state', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.run()
  const p = h.manager.stop(h.sessionId)
  await flush()
  child.exit(null, 'SIGKILL')
  await p
  const snap = h.manager.status()
  snap.stopOutcome = null
  assert.equal(h.manager.status().stopOutcome, 'force-killed', 'status() returns a copy')
  void (outcomes(h))
  void ([] as HelperSignal[])
})
