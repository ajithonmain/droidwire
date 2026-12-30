import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_PATH, FakeHelper, SERIAL, expectErr, expectOk, flush, makeHarness, startReq, track } from './mirror-harness.ts'
import type { Harness } from './mirror-harness.ts'

// Defaults used by the harness: startTimeoutMs 10000, stopGraceMs 2000, termGraceMs 2000, killWaitMs 2000.

async function startOk(h: Harness): Promise<void> {
  const { result, child } = await h.begin()
  child.emitSpawn()
  expectOk(await result)
}

async function assertBusyNoSpawn(h: Harness): Promise<void> {
  const spawns = h.spawnCalls.length
  const identities = h.identityCalls.length
  const attempt = track(h.manager.start(startReq()))
  await flush()
  assert.equal(attempt.settled, true, 'start() must be refused at once with BUSY while the child is still owned')
  assert.equal(h.spawnCalls.length, spawns, 'no second spawn while the child is still owned')
  assert.equal(h.identityCalls.length, identities, 'no second preflight while the child is still owned')
  assert.ok(attempt.value, 'start() resolved')
  expectErr(attempt.value, 'BUSY')
}

/** Drives an immortal child through a full stop ladder until the manager gives up (quarantine). */
async function quarantine(h: Harness): Promise<{ child: FakeHelper; stopped: ReturnType<typeof track<unknown>> }> {
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(2000)
  h.clock.advance(2000)
  h.clock.advance(2000)
  await flush()
  return { child, stopped }
}

// ---------------------------------------------------------------- 1. helper error split

test('error before spawn: failed HELPER_EXITED without the serial, no signal, timers cleared', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  child.emitError(Object.assign(new Error(`spawn ${CLIENT_PATH} ENOENT ${SERIAL}`), { code: 'ENOENT' }))
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.ok(!JSON.stringify(s).includes(SERIAL))
  assert.deepEqual(child.kills, [])
  assert.equal(h.clock.pending, 0)
})

test('error before spawn: a new start is accepted at once without any close event', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  child.emitError(new Error('spawn EACCES'))
  await flush()
  await startOk(h)
  assert.equal(h.manager.status().sessionId, 's2')
  assert.equal(h.spawnCalls.length, 2)
  assert.equal(child.closeCount, 0)
})

test('error after spawn while starting: failed HELPER_EXITED, SIGINT sent, serial not leaked', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.emitError(new Error(`weird ${SERIAL}`))
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.ok(!JSON.stringify(s).includes(SERIAL))
  assert.equal(child.kills[0], 'SIGINT')
})

test('error after spawn retains ownership: start is BUSY with no second spawn through the whole ladder', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  child.emitError(new Error('late weirdness'))
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  await assertBusyNoSpawn(h)
  h.clock.advance(1999)
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(1)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  await assertBusyNoSpawn(h)
  h.clock.advance(2000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  await assertBusyNoSpawn(h)
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
})

test('error after spawn: close releases ownership, failure code stays HELPER_EXITED, new start succeeds', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  child.emitError(new Error('late weirdness'))
  await flush()
  child.exit(null, 'SIGINT')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
  assert.equal(h.clock.pending, 0)
  await startOk(h)
  assert.equal(h.manager.status().sessionId, 's2')
  assert.equal(h.spawnCalls.length, 2)
})

test('error after spawn with a child that exits on SIGINT: ownership released after that close', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.emitError(new Error('late weirdness'))
  await flush()
  assert.equal(child.closeCount, 1)
  assert.equal(h.manager.status().state, 'failed')
  await startOk(h)
  assert.equal(h.manager.status().sessionId, 's2')
})

test('error after spawn while running fails HELPER_EXITED and keeps the child owned until close', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  child.emitError(new Error('stream broke'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
  assert.deepEqual(child.kills, ['SIGINT'])
  await assertBusyNoSpawn(h)
})

test('a second error while the post-spawn ladder runs adds no signals and does not restart it', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  child.emitError(new Error('one'))
  child.emitError(new Error('two'))
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(2000)
  child.emitError(new Error('three'))
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
})

test('error during a stop in progress is ignored: ladder continues, state is not reset, ownership kept', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  child.emitError(new Error('kill failed'))
  await flush()
  assert.notEqual(h.manager.status().state, 'idle')
  assert.equal(stopped.settled, false)
  await assertBusyNoSpawn(h)
  h.clock.advance(2000)
  h.clock.advance(2000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(stopped.settled, true)
  assert.equal(h.clock.pending, 0)
  await startOk(h)
})

test('error after a stop-time kill failure does not make start() succeed before close', async () => {
  const h = makeHarness()
  const child = h.queueChild(new FakeHelper({ closeOn: [], killThrows: true }))
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  child.emitError(new Error('ESRCH'))
  await flush()
  assert.notEqual(h.manager.status().state, 'idle')
  await assertBusyNoSpawn(h)
  h.clock.advance(6000)
  await flush()
  assert.equal(stopped.settled, true)
  await assertBusyNoSpawn(h)
})

// ---------------------------------------------------------------- 2. quarantine

test('quarantine: stop() settles failed HELPER_EXITED "did not exit" but start is BUSY with no new spawn', async () => {
  const h = makeHarness()
  const { child, stopped } = await quarantine(h)
  assert.equal(stopped.settled, true)
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.match(s.error?.message ?? '', /did not exit/i)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  await assertBusyNoSpawn(h)
  h.clock.advance(1_000_000)
  await assertBusyNoSpawn(h)
})

test('quarantine: late close releases ownership, keeps the first failure and clears every timer', async () => {
  const h = makeHarness()
  const { child } = await quarantine(h)
  const before = h.manager.status()
  child.exit(null, 'SIGKILL')
  await flush()
  const after = h.manager.status()
  assert.equal(after.state, 'failed')
  assert.equal(after.error?.code, 'HELPER_EXITED')
  assert.match(after.error?.message ?? '', /did not exit/i)
  assert.equal(after.sessionId, before.sessionId)
  assert.equal(h.clock.pending, 0)
})

test('quarantine: after the late close a new start succeeds with a new session id', async () => {
  const h = makeHarness()
  const { child } = await quarantine(h)
  child.exit(null, 'SIGKILL')
  await flush()
  await startOk(h)
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().sessionId, 's2')
  assert.equal(h.spawnCalls.length, 2)
})

test('quarantine: a stale stop(sessionId) sends no further signals', async () => {
  const h = makeHarness()
  const { child } = await quarantine(h)
  const stale = await h.manager.stop('s1')
  await flush()
  h.clock.advance(100_000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(stale.state, 'failed')
  assert.equal(h.clock.pending, 0)
})

test('quarantine: shutdown() settles within the bound and the child stays owned', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const down = track(h.manager.shutdown())
  await flush()
  h.clock.advance(6000)
  await flush()
  assert.equal(down.settled, true)
  assert.equal(down.ok, true)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  await assertBusyNoSpawn(h)
  h.clock.advance(1_000_000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
})

test('quarantine: a late close after shutdown clears timers and start stays refused', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const down = h.manager.shutdown()
  await flush()
  h.clock.advance(6000)
  await down
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(h.clock.pending, 0)
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.spawnCalls.length, 1)
})

test('quarantine via START_TIMEOUT: state failed, start BUSY, late close releases, START_TIMEOUT kept', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  h.clock.advance(10000)
  h.clock.advance(2000)
  h.clock.advance(2000)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(h.manager.status().state, 'failed')
  await assertBusyNoSpawn(h)
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(h.clock.pending, 0)
  await startOk(h)
  assert.equal(h.manager.status().sessionId, 's2')
})

test('quarantine after a post-spawn error ladder: BUSY until close, then released', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  child.emitError(new Error('x'))
  await flush()
  h.clock.advance(6000)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertBusyNoSpawn(h)
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(h.clock.pending, 0)
  await startOk(h)
})

// ---------------------------------------------------------------- 3. per-stream line assembly

async function unready(h: Harness): Promise<FakeHelper> {
  return (await h.startUnready()).child
}

test('a ready line split stdout then stderr never becomes ready', async () => {
  const h = makeHarness()
  const child = await unready(h)
  child.out('INFO: 5')
  child.err('9 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'starting')
})

test('a ready line split stderr then stdout never becomes ready', async () => {
  const h = makeHarness()
  const child = await unready(h)
  child.err('INFO: 5')
  child.out('9 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'starting')
})

test('interleaved chunks of both streams never combine into a ready line', async () => {
  const h = makeHarness()
  const child = await unready(h)
  child.out('INFO: ')
  child.err('59 ')
  child.out('fps')
  child.err('\n')
  child.out('\n')
  // stderr alone spells 'INFO: 0 fps' (not ready); stdout alone ends with an unterminated 'INFO: 59 fps'.
  child.out('INFO: ')
  child.err('INFO: 0')
  child.out('5')
  child.err(' fps\n')
  child.out('9 fps')
  await flush()
  assert.equal(h.manager.status().state, 'starting')
})

test('a partial stdout ready line is not completed by a bare newline on stderr', async () => {
  const h = makeHarness()
  const child = await unready(h)
  child.out('INFO: 59 fps')
  child.err('\n')
  await flush()
  assert.equal(h.manager.status().state, 'starting')
})

test('control: the same ready line split across two chunks of stdout becomes ready', async () => {
  const h = makeHarness()
  const child = await unready(h)
  child.out('INFO: 5')
  child.out('9 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('control: the same ready line split across two chunks of stderr becomes ready', async () => {
  const h = makeHarness()
  const child = await unready(h)
  child.err('INFO: 5')
  child.err('9 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('an oversized unterminated stdout line does not make stderr discard its next line', async () => {
  const h = makeHarness()
  const child = await unready(h)
  const big = 'x'.repeat(1_000_000)
  for (let i = 0; i < big.length; i += 250_000) child.out(big.slice(i, i + 250_000))
  child.err('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('an oversized unterminated stderr line does not make stdout discard its next line', async () => {
  const h = makeHarness()
  const child = await unready(h)
  const big = 'x'.repeat(1_000_000)
  for (let i = 0; i < big.length; i += 250_000) child.err(big.slice(i, i + 250_000))
  child.out('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

// ---------------------------------------------------------------- 4. kill robustness

for (const mode of ['killReturnsFalse', 'killThrows'] as const) {
  test(`${mode}: stop() resolves in bounds, never throws, ladder proceeds on schedule, ends quarantined`, async () => {
    const h = makeHarness()
    const child = h.queueChild(new FakeHelper({ closeOn: [], [mode]: true }))
    await h.run()
    const stopped = track(h.manager.stop('s1'))
    await flush()
    assert.deepEqual(child.kills, ['SIGINT'])
    assert.doesNotThrow(() => h.clock.advance(1999))
    assert.deepEqual(child.kills, ['SIGINT'])
    assert.doesNotThrow(() => h.clock.advance(1))
    assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
    assert.doesNotThrow(() => h.clock.advance(2000))
    assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
    assert.doesNotThrow(() => h.clock.advance(2000))
    await flush()
    assert.equal(stopped.settled, true)
    assert.equal(stopped.ok, true, 'stop() must not reject')
    const s = h.manager.status()
    assert.equal(s.state, 'failed')
    assert.equal(s.error?.code, 'HELPER_EXITED')
    assert.match(s.error?.message ?? '', /did not exit/i)
    await assertBusyNoSpawn(h)
    child.exit(null, 'SIGKILL')
    await flush()
    assert.equal(h.clock.pending, 0)
    await startOk(h)
  })

  test(`${mode}: shutdown() resolves within the bounds and never rejects`, async () => {
    const h = makeHarness()
    const child = h.queueChild(new FakeHelper({ closeOn: [], [mode]: true }))
    await h.run()
    const down = track(h.manager.shutdown())
    await flush()
    assert.doesNotThrow(() => h.clock.advance(6000))
    await flush()
    assert.equal(down.settled, true)
    assert.equal(down.ok, true, 'shutdown() must not reject')
    assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  })

  test(`${mode}: the start-timeout path does not throw and still escalates`, async () => {
    const h = makeHarness()
    const child = h.queueChild(new FakeHelper({ closeOn: [], [mode]: true }))
    await h.startUnready()
    assert.doesNotThrow(() => h.clock.advance(10000))
    assert.equal(h.manager.status().state, 'failed')
    assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
    assert.doesNotThrow(() => h.clock.advance(2000))
    assert.doesNotThrow(() => h.clock.advance(2000))
    assert.doesNotThrow(() => h.clock.advance(2000))
    assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
    await assertBusyNoSpawn(h)
  })

  test(`${mode}: the post-spawn error ladder does not throw and still escalates`, async () => {
    const h = makeHarness()
    const child = h.queueChild(new FakeHelper({ closeOn: [], [mode]: true }))
    await h.startUnready()
    assert.doesNotThrow(() => child.emitError(new Error('x')))
    assert.doesNotThrow(() => h.clock.advance(4000))
    assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  })
}

test('a throwing SIGINT only: SIGTERM still goes out on schedule and closes the child cleanly', async () => {
  const h = makeHarness()
  const child = h.queueChild(new FakeHelper({ closeOn: ['SIGTERM'], killThrows: ['SIGINT'] }))
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  assert.equal(stopped.settled, false)
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(stopped.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('SIGINT returning false only: SIGTERM and SIGKILL still escalate on schedule', async () => {
  const h = makeHarness()
  const child = h.queueChild(new FakeHelper({ closeOn: ['SIGKILL'], killReturnsFalse: ['SIGINT', 'SIGTERM'] }))
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(4000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(stopped.settled, true)
  assert.equal(h.manager.status().state, 'idle')
})

test('a throwing kill does not strand a pending stop(): it resolves even though nothing closed', async () => {
  const h = makeHarness()
  h.queueChild(new FakeHelper({ closeOn: [], killThrows: true }))
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(6000)
  await flush()
  assert.equal(stopped.settled, true)
})

// timer / ownership races

test('race: close in the same tick right after SIGINT ends cleanly with no later signals and no timers', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  child.exit(0)
  await flush()
  assert.equal(stopped.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
  h.clock.advance(1_000_000)
  assert.deepEqual(child.kills, ['SIGINT'])
})

test('race: close arriving just before the SIGTERM timer is due wins and no SIGTERM is sent', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(1999)
  child.exit(0)
  h.clock.advance(1)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(stopped.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('race: close right after the SIGTERM timer fired ends cleanly and no SIGKILL follows', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(2000)
  child.exit(null, 'SIGTERM')
  await flush()
  h.clock.advance(1_000_000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(stopped.settled, true)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('race: close right after SIGKILL ends idle, not failed, and no give-up fires later', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(4000)
  child.exit(null, 'SIGKILL')
  await flush()
  h.clock.advance(1_000_000)
  assert.equal(stopped.value?.state, 'idle')
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('race: close one ms before the give-up timer wins: idle, released', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(5999)
  child.exit(null, 'SIGKILL')
  h.clock.advance(1)
  await flush()
  assert.equal(stopped.value?.state, 'idle')
  assert.equal(h.manager.status().state, 'idle')
  await startOk(h)
})

test('race: close just after the give-up timer fired releases a quarantined child', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(6000)
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(stopped.settled, true)
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.clock.pending, 0)
  await startOk(h)
})

test('after release no ladder timer ever fires a signal and the clock holds no timers', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  void h.manager.stop('s1')
  await flush()
  h.clock.advance(1000)
  child.exit(null, 'SIGINT')
  await flush()
  const recorded = [...child.kills]
  h.clock.advance(1_000_000)
  assert.deepEqual(child.kills, recorded)
  assert.equal(h.clock.pending, 0)
})

test('old session ladder timers never signal the child of a new session', async () => {
  const h = makeHarness({ timers: { startTimeoutMs: 1e9 } })
  const first = h.queueChild(FakeHelper.immortal())
  await h.run()
  void h.manager.stop('s1')
  await flush()
  h.clock.advance(2000)
  first.exit(null, 'SIGTERM')
  await flush()
  const second = h.queueChild(FakeHelper.immortal())
  await h.run()
  assert.equal(h.manager.status().sessionId, 's2')
  h.clock.advance(100_000)
  assert.deepEqual(second.kills, [])
  assert.deepEqual(first.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(h.manager.status().state, 'running')
})

test('a launch-failure release leaves no timer that could signal the next child', async () => {
  const h = makeHarness({ timers: { startTimeoutMs: 1e9 } })
  const { child: first } = await h.begin()
  first.emitError(new Error('ENOENT'))
  await flush()
  await startOk(h)
  const second = h.lastChild
  h.clock.advance(100_000)
  assert.deepEqual(first.kills, [])
  assert.deepEqual(second.kills, [])
})

// ---------------------------------------------------------------- 5. additional review tests

test('a readiness line arriving after a post-spawn error cannot revive the failed session', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  child.emitError(new Error('x'))
  await flush()
  child.out('INFO: 59 fps\n')
  child.err('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().startedAt, null)
})

test('a readiness line arriving while a stop is in progress does not make the session running', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.startUnready()
  void h.manager.stop('s1')
  await flush()
  child.out('INFO: 59 fps\n')
  await flush()
  assert.notEqual(h.manager.status().state, 'running')
})

test('pre-spawn error during a stop releases ownership, clears the ladder timer and sends no more signals', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  child.emitError(new Error('ENOENT'))
  await flush()
  assert.equal(stopped.settled, true)
  assert.equal(h.clock.pending, 0)
  const kills = [...child.kills]
  h.clock.advance(1_000_000)
  assert.deepEqual(child.kills, kills)
  await startOk(h)
})

test('resolveIdentity throwing synchronously does not wedge the manager: the next start is accepted', async () => {
  let calls = 0
  const h = makeHarness({
    deps: {
      resolveIdentity: () => {
        calls++
        if (calls === 1) throw new Error('sync boom')
        return Promise.resolve({ label: 'Pixel Test', deviceKey: 'a'.repeat(32), trust: 'verified', connection: 'usb' })
      },
    },
  })
  const first = track(h.manager.start(startReq()))
  await flush()
  assert.equal(first.settled, true, 'the first start() must settle')
  assert.notEqual(h.manager.status().state, 'starting', 'state must not stay starting with no helper')
  const second = track(h.manager.start(startReq()))
  await flush()
  assert.equal(second.settled, true)
  if (second.ok && second.value) assert.notEqual(second.value.ok, false)
  assert.equal(h.spawnCalls.length, 1, 'the second start reaches spawn')
})

test('a pre-spawn error after a START_TIMEOUT failure keeps the first failure and releases cleanly', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  h.clock.advance(10000)
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  child.emitError(new Error('ENOENT'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(h.clock.pending, 0)
})

// ---------------------------------------------------------------- synchronous close inside kill()

type SyncCloseApi = { stopCurrent(): Promise<void> }

async function assertNoMoreSignals(h: Harness, child: FakeHelper): Promise<void> {
  const before = [...child.kills]
  h.clock.advance(60000)
  await flush()
  assert.deepEqual(child.kills, before, 'no signal may be sent after the close')
  assert.equal(h.clock.pending, 0, 'no escalation timer may stay armed')
}

async function assertNewStartWorks(h: Harness): Promise<void> {
  const spawns = h.spawnCalls.length
  const { result, child } = await h.begin()
  child.emitSpawn()
  expectOk(await result)
  assert.equal(h.spawnCalls.length, spawns + 1)
}

const SYNC_CASES: { name: string; closing: ('SIGINT' | 'SIGTERM' | 'SIGKILL')[]; ignore: ('SIGINT' | 'SIGTERM' | 'SIGKILL')[]; kills: ('SIGINT' | 'SIGTERM' | 'SIGKILL')[]; advances: number[] }[] = [
  { name: 'SIGINT', closing: ['SIGINT'], ignore: [], kills: ['SIGINT'], advances: [] },
  { name: 'SIGTERM (child ignores SIGINT)', closing: ['SIGTERM'], ignore: ['SIGINT'], kills: ['SIGINT', 'SIGTERM'], advances: [2000] },
  { name: 'SIGKILL (child ignores SIGINT and SIGTERM)', closing: ['SIGKILL'], ignore: ['SIGINT', 'SIGTERM'], kills: ['SIGINT', 'SIGTERM', 'SIGKILL'], advances: [2000, 2000] },
]

function syncChild(c: (typeof SYNC_CASES)[number]): FakeHelper {
  return new FakeHelper({ closeOn: [], closeSynchronouslyOn: c.closing })
}

for (const c of SYNC_CASES) {
  test(`sync close in ${c.name}: stop() resolves, no armed timer, no later signals, idle, new start works`, async () => {
    const h = makeHarness()
    const child = h.queueChild(syncChild(c))
    await h.run()
    const stopped = track(h.manager.stop(h.sessionId))
    await flush()
    for (const ms of c.advances) { h.clock.advance(ms); await flush() }
    assert.equal(stopped.settled, true)
    assert.equal(stopped.ok, true)
    assert.deepEqual(child.kills, c.kills)
    assert.equal(h.manager.status().state, 'idle')
    assert.equal(h.clock.pending, 0)
    await assertNoMoreSignals(h, child)
    await assertNewStartWorks(h)
  })

  test(`sync close in ${c.name}: shutdown() resolves, no armed timer, no later signals`, async () => {
    const h = makeHarness()
    const child = h.queueChild(syncChild(c))
    await h.run()
    const done = track(h.manager.shutdown())
    await flush()
    for (const ms of c.advances) { h.clock.advance(ms); await flush() }
    assert.equal(done.settled, true)
    assert.deepEqual(child.kills, c.kills)
    assert.equal(h.clock.pending, 0)
    await assertNoMoreSignals(h, child)
  })

  test(`sync close in ${c.name}: stopCurrent() resolves, no armed timer, no later signals, new start works`, async () => {
    const h = makeHarness()
    const child = h.queueChild(syncChild(c))
    await h.run()
    const done = track((h.manager as unknown as SyncCloseApi).stopCurrent())
    await flush()
    for (const ms of c.advances) { h.clock.advance(ms); await flush() }
    assert.equal(done.settled, true)
    assert.equal(done.ok, true)
    assert.deepEqual(child.kills, c.kills)
    assert.equal(h.manager.status().state, 'idle')
    assert.equal(h.clock.pending, 0)
    await assertNoMoreSignals(h, child)
    await assertNewStartWorks(h)
  })
}

test('sync close during the START_TIMEOUT ladder: failed START_TIMEOUT kept, no armed timer, no later signals', async () => {
  const h = makeHarness()
  const child = h.queueChild(new FakeHelper({ closeOn: [], closeSynchronouslyOn: ['SIGINT'] }))
  await h.startUnready()
  h.clock.advance(10000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(h.clock.pending, 0)
  await assertNoMoreSignals(h, child)
  await assertNewStartWorks(h)
})

test('sync close in SIGTERM during the START_TIMEOUT ladder: no armed timer, no SIGKILL', async () => {
  const h = makeHarness()
  const child = h.queueChild(new FakeHelper({ closeOn: [], closeSynchronouslyOn: ['SIGTERM'] }))
  await h.startUnready()
  h.clock.advance(10000)
  await flush()
  h.clock.advance(2000)
  await flush()
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(h.clock.pending, 0)
  await assertNoMoreSignals(h, child)
})
