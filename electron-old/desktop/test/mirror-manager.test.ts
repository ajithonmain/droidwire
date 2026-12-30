import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorOptions } from '@droidwire/shared'
import type { TrustedIdentity } from '../src/main/lib/mirror-deps.ts'
import {
  CLIENT_PATH,
  DEFAULT_IDENTITY,
  FakeHelper,
  PIN_ENV,
  SERIAL,
  expectErr,
  expectOk,
  flush,
  makeHarness,
  startReq,
  track,
} from './mirror-harness.ts'
import type { Harness } from './mirror-harness.ts'

const MISSING = { ok: false, code: 'HELPER_MISSING', reason: 'scrcpy is not installed' } as const
const WRONG_VERSION = { ok: false, code: 'HELPER_VERSION', reason: 'scrcpy is too old' } as const

async function assertStartable(h: Harness): Promise<void> {
  const { result, child } = await h.begin()
  child.emitSpawn()
  expectOk(await result)
}

function states(h: Harness): string[] {
  return h.published.map((s) => s.state)
}

// ---------------------------------------------------------------- 1. initial state

test('initial state is idle with no session and generation 0 when the helper is available', () => {
  const h = makeHarness()
  const s = h.manager.status()
  assert.equal(s.state, 'idle')
  assert.equal(s.sessionId, null)
  assert.equal(s.generation, 0)
})

test('initial state is unavailable with a non-empty reason when the helper is missing', () => {
  const h = makeHarness({ availability: MISSING })
  const s = h.manager.status()
  assert.equal(s.state, 'unavailable')
  assert.equal(typeof s.reason, 'string')
  assert.ok((s.reason ?? '').length > 0)
  assert.equal(s.sessionId, null)
  assert.equal(s.generation, 0)
})

test('status() returns a copy: mutating it changes nothing', () => {
  const h = makeHarness()
  const s = h.manager.status()
  s.state = 'running'
  s.sessionId = 'hacked'
  s.generation = 999
  const again = h.manager.status()
  assert.equal(again.state, 'idle')
  assert.equal(again.sessionId, null)
  assert.equal(again.generation, 0)
})

test('status() copy is detached after a session too: mutating the device object changes nothing', async () => {
  const h = makeHarness()
  await h.run()
  const s = h.manager.status()
  assert.ok(s.device)
  s.device.label = 'tampered'
  s.state = 'failed'
  const again = h.manager.status()
  assert.equal(again.state, 'running')
  assert.equal(again.device?.label, 'Pixel Test')
})

// ---------------------------------------------------------------- 2. helper unavailable

for (const availability of [MISSING, WRONG_VERSION]) {
  test(`start() with ${availability.code} fails before preflight or spawn and publishes nothing`, async () => {
    const h = makeHarness({ availability })
    const base = h.published.length
    const r = await h.manager.start(startReq())
    expectErr(r, availability.code)
    assert.equal(h.identityCalls.length, 0)
    assert.equal(h.spawnCalls.length, 0)
    assert.equal(h.published.length, base)
    assert.equal(h.manager.status().state, 'unavailable')
  })
}

// ---------------------------------------------------------------- 3. core options only

for (const flag of ['audio', 'clipboard', 'screenOff', 'alwaysOnTop', 'record'] as const) {
  test(`start() with ${flag} enabled is UNIMPLEMENTED and never downgrades silently`, async () => {
    const h = makeHarness()
    const base = h.published.length
    const options: MirrorOptions = { ...startReq().options, [flag]: true }
    const r = await h.manager.start(startReq({ options }))
    expectErr(r, 'UNIMPLEMENTED')
    assert.equal(h.identityCalls.length, 0)
    assert.equal(h.spawnCalls.length, 0)
    assert.equal(h.published.length, base)
    assert.equal(h.manager.status().state, 'idle')
    assert.equal(h.manager.status().generation, 0)
  })
}

test('start() with several unsupported options together is UNIMPLEMENTED', async () => {
  const h = makeHarness()
  const options: MirrorOptions = { quality: 'high', audio: true, clipboard: true, screenOff: true, alwaysOnTop: true, record: true }
  expectErr(await h.manager.start(startReq({ options })), 'UNIMPLEMENTED')
  assert.equal(h.spawnCalls.length, 0)
})

for (const quality of ['low', 'balanced', 'high'] as const) {
  test(`quality ${quality} is accepted and starts a session`, async () => {
    const h = makeHarness()
    const { result, child } = await h.begin(startReq({ options: { ...startReq().options, quality } }))
    child.emitSpawn()
    expectOk(await result)
    assert.equal(h.spawnCalls.length, 1)
  })
}

// ---------------------------------------------------------------- 4. happy path

test('start() publishes starting with a new session id while the identity preflight is pending, before any spawn', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().sessionId, 's1')
  assert.equal(h.published[h.published.length - 1]?.state, 'starting')
  assert.equal(h.published[h.published.length - 1]?.sessionId, 's1')
  assert.equal(h.identityCalls.length, 1)
  assert.equal(h.identityCalls[0]?.serial, SERIAL)
  assert.equal(h.spawnCalls.length, 0)
  h.resolveIdentity()
  await flush()
  expectOk(await result)
})

test('after preflight resolves, spawn runs once with the pinned client, pinned env and a scoped argv', async () => {
  const h = makeHarness()
  const { result } = await h.begin()
  expectOk(await result)
  assert.equal(h.spawnCalls.length, 1)
  const call = h.spawnCalls[0]
  assert.ok(call)
  assert.equal(call.clientPath, CLIENT_PATH)
  assert.deepEqual(call.env, PIN_ENV)
  assert.ok(call.args.includes(`--serial=${SERIAL}`))
  assert.ok(call.args.includes('--no-audio'))
  assert.ok(call.args.includes('--no-clipboard-autosync'))
  assert.ok(call.args.includes('--print-fps'))
  for (const prefix of ['--max-size=', '--video-bit-rate=', '--max-fps=']) {
    assert.ok(call.args.some((a) => a.startsWith(prefix)), `argv has ${prefix}`)
  }
  const titles = call.args.filter((a) => a.startsWith('--window-title='))
  assert.equal(titles.length, 1)
  assert.ok(titles[0]?.includes('Pixel Test'))
  assert.ok(!titles[0]?.includes(SERIAL))
})

test('argv never contains kill-adb, record, always-on-top, screen-off or no-control flags', async () => {
  const h = makeHarness()
  await h.begin()
  const args = h.spawnCalls[0]?.args ?? []
  assert.ok(args.length > 0)
  assert.ok(!args.includes('--kill-adb-on-close'))
  assert.ok(!args.some((a) => a.startsWith('--record')))
  assert.ok(!args.includes('--always-on-top'))
  assert.ok(!args.includes('--turn-screen-off'))
  assert.ok(!args.includes('--no-control'))
})

test('start() resolves starting with a device that has exactly label, deviceKey and trust', async () => {
  const h = makeHarness()
  const { result, child } = await h.begin()
  child.emitSpawn()
  const value = expectOk(await result)
  assert.equal(value.state, 'starting')
  assert.equal(value.sessionId, 's1')
  assert.deepEqual(value.device, { label: 'Pixel Test', deviceKey: 'a'.repeat(32), trust: 'verified' })
  assert.deepEqual(Object.keys(value.device ?? {}).sort(), ['deviceKey', 'label', 'trust'])
})

test('device in every published status and in status() never exposes the connection or the serial', async () => {
  const h = makeHarness()
  await h.run()
  for (const s of [...h.published, h.manager.status()]) {
    if (s.device) assert.deepEqual(Object.keys(s.device).sort(), ['deviceKey', 'label', 'trust'])
    assert.ok(!JSON.stringify(s).includes(SERIAL))
    assert.ok(!JSON.stringify(s).includes('connection'))
  }
})

// ---------------------------------------------------------------- 5. readiness

test('the spawn event alone does not make the session running', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.emitSpawn()
  await flush()
  assert.equal(h.manager.status().state, 'starting')
})

for (const line of ['Device: Pixel Test', 'INFO: FPS counter started', 'INFO: 0 fps', 'INFO: 0 fps extra text']) {
  test(`stdout line "${line}" is not readiness evidence`, async () => {
    const h = makeHarness()
    const { child } = await h.startUnready()
    child.out(`${line}\n`)
    await flush()
    assert.equal(h.manager.status().state, 'starting')
    assert.equal(h.manager.status().startedAt, null)
  })
}

test('advancing the clock short of startTimeoutMs leaves the session starting', async () => {
  const h = makeHarness()
  await h.startUnready()
  h.clock.advance(9999)
  assert.equal(h.manager.status().state, 'starting')
})

test('a ready line split across two data events is assembled into one line', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.out('Device: Pixel Test\nINFO: 5')
  await flush()
  assert.equal(h.manager.status().state, 'starting')
  child.out('9 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('readiness evidence on stderr makes the session running', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.err('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('readiness arriving as a Buffer chunk is detected', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.out(Buffer.from('INFO: 30 fps\n'))
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('startedAt is null before readiness and set from now() at readiness', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  assert.equal(h.manager.status().startedAt, null)
  h.clock.advance(4000)
  const readyAt = h.clock.now()
  child.out('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
  assert.equal(h.manager.status().startedAt, readyAt)
})

test('reaching running clears the start timeout: advancing past it does not fail the session', async () => {
  const h = makeHarness()
  await h.run()
  assert.equal(h.clock.pending, 0)
  h.clock.advance(60000)
  assert.equal(h.manager.status().state, 'running')
  assert.equal(h.manager.status().error, null)
  assert.ok(!states(h).includes('failed'))
})

// ---------------------------------------------------------------- 6. start timeout

test('start timeout with no readiness evidence fails START_TIMEOUT and interrupts the owned child', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  h.clock.advance(10000)
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'START_TIMEOUT')
  assert.equal(s.sessionId, 's1')
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.ok(!states(h).includes('running'))
})

test('start timeout escalates through the stop ladder when the child ignores SIGINT', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.ignoring('SIGINT'))
  const { child } = await h.startUnready()
  h.clock.advance(10000)
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(1999)
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(1)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(h.clock.pending, 0)
})

test('after a start timeout the child closing keeps the failure and allows a new start', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  h.clock.advance(10000)
  await flush()
  assert.equal(child.closeCount, 1)
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'START_TIMEOUT')
  assert.equal(h.clock.pending, 0)
  await assertStartable(h)
  assert.equal(h.manager.status().sessionId, 's2')
})

// ---------------------------------------------------------------- 7. launch error

// Oracle revised: a helper that emitted 'spawn' may still be alive, so only a pre-spawn error is a launch failure.
test('a launch error (before spawn) fails HELPER_EXITED, redacts the serial and clears timers', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  child.emitError(Object.assign(new Error(`spawn ${CLIENT_PATH} ENOENT ${SERIAL}`), { code: 'ENOENT' }))
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.ok(!JSON.stringify(s).includes(SERIAL))
  assert.ok(!(s.error?.message ?? '').includes(SERIAL))
  assert.equal(h.clock.pending, 0)
})

// Oracle revised: launch error means the spawn event never fired (see item 1a of the spec).
test('after a launch error a new start succeeds immediately without waiting for close', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  child.emitError(new Error('spawn ENOENT'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  await assertStartable(h)
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().sessionId, 's2')
  assert.equal(h.spawnCalls.length, 2)
})

test('a child error before the spawn event also fails HELPER_EXITED', async () => {
  const h = makeHarness()
  const { child } = await h.begin()
  child.emitError(new Error('spawn ENOENT'))
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
  assert.equal(h.clock.pending, 0)
})

test('spawn throwing: start() returns ok:false HELPER_EXITED, state failed, no timers, no serial', async () => {
  const h = makeHarness()
  h.spawnError = new Error(`boom ${SERIAL}`)
  const result = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  const r = await result
  expectErr(r, 'HELPER_EXITED')
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.equal(h.clock.pending, 0)
  assert.ok(!JSON.stringify(s).includes(SERIAL))
  assert.ok(!(r.ok ? '' : r.error.message).includes(SERIAL))
  assert.equal(h.children.length, 0)
})

test('after spawn threw once, the state machine is not wedged and the next start works', async () => {
  const h = makeHarness()
  h.spawnError = new Error('boom')
  const first = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  expectErr(await first, 'HELPER_EXITED')
  h.spawnError = null
  await assertStartable(h)
  assert.equal(h.manager.status().state, 'starting')
})

// ---------------------------------------------------------------- 8. unexpected exit

test('child exit code 1 while starting fails HELPER_EXITED', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.exit(1)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
  assert.equal(h.clock.pending, 0)
})

test('child exit code 1 while running fails HELPER_EXITED', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  child.exit(1)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
  assert.equal(child.kills.length, 0)
})

test('child killed by a signal while running fails HELPER_EXITED', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  child.exit(null, 'SIGSEGV')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
})

test('child killed by a signal while starting fails HELPER_EXITED', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.exit(null, 'SIGKILL')
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().error?.code, 'HELPER_EXITED')
})

test('child exit code 0 while running means the user closed the window: idle with a reason', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  child.exit(0)
  await flush()
  const s = h.manager.status()
  assert.equal(s.state, 'idle')
  assert.equal(typeof s.reason, 'string')
  assert.ok((s.reason ?? '').length > 0)
  assert.equal(s.error, null)
  assert.equal(h.clock.pending, 0)
})

test('child exit code 0 while still starting fails', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.exit(0)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
})

// ---------------------------------------------------------------- 9. preflight failures

test('identity rejection returns DEVICE_DISCONNECTED, restores idle and never spawns', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  h.rejectIdentity(new Error(`adb: device ${SERIAL} offline`))
  const r = await result
  expectErr(r, 'DEVICE_DISCONNECTED')
  assert.ok(!(r.ok ? '' : r.error.message).includes(SERIAL))
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.spawnCalls.length, 0)
  assert.equal(h.clock.pending, 0)
  await assertStartable(h)
})

test('rejection restores exactly the state the manager had before start()', async () => {
  const h = makeHarness()
  const before = h.manager.status().state
  const result = h.manager.start(startReq())
  await flush()
  h.rejectIdentity()
  await result
  assert.equal(h.manager.status().state, before)
})

const preflightRefusals: { name: string; identity: TrustedIdentity }[] = [
  { name: 'wifi with unverified trust', identity: { ...DEFAULT_IDENTITY, connection: 'wifi', trust: 'unverified' } },
  { name: 'wifi with a null deviceKey', identity: { ...DEFAULT_IDENTITY, connection: 'wifi', deviceKey: null } },
  { name: 'wifi with a null deviceKey and unverified trust', identity: { ...DEFAULT_IDENTITY, connection: 'wifi', deviceKey: null, trust: 'unverified' } },
]
for (const { name, identity } of preflightRefusals) {
  test(`identity ${name} is IDENTITY_UNVERIFIED and never spawns`, async () => {
    const h = makeHarness()
    const result = h.manager.start(startReq())
    await flush()
    h.resolveIdentity(identity)
    expectErr(await result, 'IDENTITY_UNVERIFIED')
    assert.equal(h.spawnCalls.length, 0)
    assert.equal(h.manager.status().state, 'idle')
    assert.equal(h.clock.pending, 0)
    await assertStartable(h)
  })
}

test('usb with unverified trust is allowed to start', async () => {
  const h = makeHarness()
  const { result, child } = await h.begin(startReq(), { ...DEFAULT_IDENTITY, connection: 'usb', trust: 'unverified' })
  child.emitSpawn()
  const value = expectOk(await result)
  assert.equal(value.device?.trust, 'unverified')
  assert.equal(h.spawnCalls.length, 1)
})

test('wifi with a verified deviceKey is allowed to start', async () => {
  const h = makeHarness()
  const { result, child } = await h.begin(startReq(), { ...DEFAULT_IDENTITY, connection: 'wifi' })
  child.emitSpawn()
  expectOk(await result)
})

test('expectedDeviceKey different from the identity deviceKey is DEVICE_IDENTITY_CHANGED and never spawns', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq({ expectedDeviceKey: 'b'.repeat(32) }))
  await flush()
  h.resolveIdentity()
  expectErr(await result, 'DEVICE_IDENTITY_CHANGED')
  assert.equal(h.spawnCalls.length, 0)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
  await assertStartable(h)
})

test('expectedDeviceKey equal to the identity deviceKey proceeds', async () => {
  const h = makeHarness()
  const { result, child } = await h.begin(startReq({ expectedDeviceKey: 'a'.repeat(32) }))
  child.emitSpawn()
  expectOk(await result)
  assert.equal(h.spawnCalls.length, 1)
})

test('expectedDeviceKey null proceeds', async () => {
  const h = makeHarness()
  const { result, child } = await h.begin(startReq({ expectedDeviceKey: null }))
  child.emitSpawn()
  expectOk(await result)
  assert.equal(h.spawnCalls.length, 1)
})

// ---------------------------------------------------------------- 10. concurrency

test('a second start() during the async preflight is BUSY without a second preflight or spawn', async () => {
  const h = makeHarness()
  const first = h.manager.start(startReq())
  await flush()
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.identityCalls.length, 1)
  assert.equal(h.spawnCalls.length, 0)
  h.resolveIdentity()
  await flush()
  expectOk(await first)
  assert.equal(h.spawnCalls.length, 1)
})

test('a second start() while starting is BUSY', async () => {
  const h = makeHarness()
  await h.startUnready()
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.identityCalls.length, 1)
  assert.equal(h.spawnCalls.length, 1)
})

test('a second start() while running is BUSY', async () => {
  const h = makeHarness()
  await h.run()
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.identityCalls.length, 1)
  assert.equal(h.spawnCalls.length, 1)
  assert.equal(h.manager.status().state, 'running')
})

test('a second start() while stopping is BUSY', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  await h.run()
  void h.manager.stop('s1')
  await flush()
  assert.equal(h.manager.status().state, 'stopping')
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.identityCalls.length, 1)
  assert.equal(h.spawnCalls.length, 1)
})

test('two start() calls in the same tick produce exactly one spawn', async () => {
  const h = makeHarness()
  const a = h.manager.start(startReq())
  const b = h.manager.start(startReq())
  await flush()
  for (let i = 0; i < h.identityCalls.length; i++) h.resolveIdentity(DEFAULT_IDENTITY, i)
  await flush()
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(h.spawnCalls.length, 1)
  assert.equal(h.children.length, 1)
  expectOk(ra)
  expectErr(rb, 'BUSY')
})

// ---------------------------------------------------------------- 11. cancellation during preflight

test('stop() of a start still in preflight cancels it and spawn never happens', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  const id = h.sessionId
  assert.equal(id, 's1')
  const stopped = h.manager.stop(id)
  await flush()
  assert.notEqual(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().state, 'idle')
  expectErr(await result, 'CANCELLED')
  assert.equal(h.identityCalls[0]?.signal.aborted, true)
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, 0)
  assert.equal(h.children.length, 0)
  assert.equal(h.manager.status().state, 'idle')
  assert.equal((await stopped).state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('rejecting the identity after a cancel does not change the cancelled outcome', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  void h.manager.stop(h.sessionId)
  await flush()
  h.rejectIdentity()
  await flush()
  expectErr(await result, 'CANCELLED')
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.spawnCalls.length, 0)
})

test('shutdown() during preflight cancels the start, aborts the signal and never spawns', async () => {
  const h = makeHarness()
  const result = h.manager.start(startReq())
  await flush()
  const down = track(h.manager.shutdown())
  await flush()
  assert.notEqual(h.manager.status().state, 'starting')
  expectErr(await result, 'CANCELLED')
  assert.equal(h.identityCalls[0]?.signal.aborted, true)
  h.resolveIdentity()
  await flush()
  assert.equal(h.spawnCalls.length, 0)
  assert.equal(down.settled, true)
  assert.equal(h.clock.pending, 0)
})

test('a cancelled start frees the manager: after the identity settles a new start proceeds', async () => {
  const h = makeHarness()
  const first = h.manager.start(startReq())
  await flush()
  void h.manager.stop(h.sessionId)
  await flush()
  expectErr(await first, 'CANCELLED')
  h.resolveIdentity(DEFAULT_IDENTITY, 0)
  await flush()
  await assertStartable(h)
  assert.equal(h.spawnCalls.length, 1)
  assert.equal(h.manager.status().sessionId, 's2')
})

// ---------------------------------------------------------------- 12. stop ladder

test('stop() while running publishes stopping immediately and sends exactly one SIGINT; close ends in idle', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  const stopped = h.manager.stop('s1')
  assert.equal(h.manager.status().state, 'stopping')
  assert.equal(h.published[h.published.length - 1]?.state, 'stopping')
  await stopped
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.manager.status().state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('stop() resolves with the final idle status for the stopped session', async () => {
  const h = makeHarness()
  await h.run()
  const final = await h.manager.stop('s1')
  assert.equal(final.state, 'idle')
  assert.equal(final.sessionId, 's1')
})

test('stop() waits for close: it stays unresolved until the child exits', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  const { child } = await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  assert.equal(stopped.settled, false)
  child.exit(0)
  await flush()
  assert.equal(stopped.settled, true)
  assert.equal((stopped.value)?.state, 'idle')
})

test('a child that ignores SIGINT gets SIGTERM after stopGraceMs and not earlier', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.ignoring('SIGINT'))
  const { child } = await h.run()
  const stopped = h.manager.stop('s1')
  await flush()
  h.clock.advance(1999)
  assert.deepEqual(child.kills, ['SIGINT'])
  h.clock.advance(1)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  const final = await stopped
  assert.equal(final.state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('a child that ignores SIGINT and SIGTERM gets SIGKILL after termGraceMs more', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.ignoring('SIGINT', 'SIGTERM'))
  const { child } = await h.run()
  const stopped = h.manager.stop('s1')
  await flush()
  h.clock.advance(2000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  h.clock.advance(1999)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  h.clock.advance(1)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  const final = await stopped
  assert.equal(final.state, 'idle')
  assert.equal(h.clock.pending, 0)
})

test('a child that never closes: after killWaitMs the session fails HELPER_EXITED and stop() still resolves', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = track(h.manager.stop('s1'))
  await flush()
  h.clock.advance(2000)
  h.clock.advance(2000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  h.clock.advance(1999)
  assert.equal(stopped.settled, false)
  h.clock.advance(1)
  await flush()
  assert.equal(stopped.settled, true)
  const s = h.manager.status()
  assert.equal(s.state, 'failed')
  assert.equal(s.error?.code, 'HELPER_EXITED')
  assert.match(s.error?.message ?? '', /did not exit/i)
  assert.equal(stopped.value?.state, 'failed')
  h.clock.advance(1_000_000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(h.clock.pending, 0)
})

test('the manager signals nothing but its own child when the ladder gives up', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = h.manager.stop('s1')
  await flush()
  h.clock.advance(6000)
  await stopped
  assert.deepEqual(h.allKills(), [
    { child: 0, signal: 'SIGINT' },
    { child: 0, signal: 'SIGTERM' },
    { child: 0, signal: 'SIGKILL' },
  ])
})

test('a repeated stop() while stopping shares the result and sends no second SIGINT', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const first = h.manager.stop('s1')
  await flush()
  const second = h.manager.stop('s1')
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  child.exit(0)
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(a, b)
  assert.equal(a.state, 'idle')
  assert.deepEqual(child.kills, ['SIGINT'])
})

test('a repeated stop() during escalation does not restart the ladder', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.ignoring('SIGINT'))
  await h.run()
  const first = h.manager.stop('s1')
  await flush()
  h.clock.advance(1000)
  const second = h.manager.stop('s1')
  await flush()
  h.clock.advance(1000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  await Promise.all([first, second])
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
})

test('close during the grace period before SIGTERM ends the ladder and clears timers', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = h.manager.stop('s1')
  await flush()
  h.clock.advance(1500)
  child.exit(0)
  await stopped
  assert.equal(h.clock.pending, 0)
  h.clock.advance(100000)
  assert.deepEqual(child.kills, ['SIGINT'])
})

test('close after SIGTERM ends the ladder and no SIGKILL follows', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = h.manager.stop('s1')
  await flush()
  h.clock.advance(2000)
  child.exit(null, 'SIGTERM')
  await stopped
  assert.equal(h.clock.pending, 0)
  h.clock.advance(100000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
  assert.equal(h.manager.status().state, 'idle')
})

test('close after SIGKILL ends the ladder in idle and clears timers', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const stopped = h.manager.stop('s1')
  await flush()
  h.clock.advance(4000)
  child.exit(null, 'SIGKILL')
  const final = await stopped
  assert.equal(final.state, 'idle')
  assert.equal(h.clock.pending, 0)
  h.clock.advance(100000)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
})

test('stop() while starting (child spawned, not ready) interrupts the child', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  const final = await h.manager.stop('s1')
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(final.state, 'idle')
  assert.equal(h.clock.pending, 0)
})

// ---------------------------------------------------------------- 13. stale stop

for (const [name, id] of [
  ['another id', 'some-other-id'],
  ['null', null],
  ['undefined', undefined],
  ['a number', 42],
  ['an object', {}],
  ['an empty string', ''],
] as [string, unknown][]) {
  test(`stop(${name}) on a running session signals nothing and returns the current status`, async () => {
    const h = makeHarness()
    const { child } = await h.run()
    const before = h.manager.status()
    const published = h.published.length
    const returned = await h.manager.stop(id)
    assert.deepEqual(child.kills, [])
    assert.equal(h.manager.status().state, 'running')
    assert.equal(returned.state, 'running')
    assert.equal(returned.sessionId, 's1')
    assert.deepEqual(returned, before)
    assert.equal(h.published.length, published)
  })
}

test('stop() with a stale id while starting does not interrupt the session', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  await h.manager.stop('nope')
  assert.deepEqual(child.kills, [])
  assert.equal(h.manager.status().state, 'starting')
})

test('stop() of an ended session id does not signal or change the next session', async () => {
  const h = makeHarness()
  const first = await h.run()
  await h.manager.stop('s1')
  assert.deepEqual(first.child.kills, ['SIGINT'])
  const second = await h.run()
  assert.equal(h.manager.status().sessionId, 's2')
  const returned = await h.manager.stop('s1')
  assert.deepEqual(second.child.kills, [])
  assert.deepEqual(first.child.kills, ['SIGINT'])
  assert.equal(returned.state, 'running')
  assert.equal(returned.sessionId, 's2')
  assert.equal(h.manager.status().state, 'running')
})

// ---------------------------------------------------------------- 14. late events from old children

test('a late close and error from an ended session leave the next session untouched', async () => {
  const h = makeHarness()
  const first = await h.run()
  await h.manager.stop('s1')
  const second = await h.run()
  const before = h.manager.status()
  const publishedBefore = h.published.length
  first.child.exit(0)
  first.child.exit(1, null)
  first.child.emitError(new Error('late error'))
  await flush()
  assert.deepEqual(h.manager.status(), before)
  assert.equal(h.manager.status().state, 'running')
  assert.equal(h.published.length, publishedBefore)
  assert.deepEqual(second.child.kills, [])
  assert.equal(h.clock.pending, 0)
})

test('a late readiness line from the old child cannot make the next session running', async () => {
  const h = makeHarness()
  const first = await h.run()
  await h.manager.stop('s1')
  const second = await h.startUnready()
  assert.equal(h.manager.status().sessionId, 's2')
  first.child.out('INFO: 59 fps\n')
  first.child.err('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().startedAt, null)
  second.child.out('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
})

test('late output from the old child does not enter the new session diagnostics', async () => {
  const h = makeHarness()
  const first = await h.run()
  await h.manager.stop('s1')
  await h.run()
  first.child.out('OLDCHILDMARKER\n')
  await flush()
  assert.ok(!h.manager.diagnostics().includes('OLDCHILDMARKER'))
})

// ---------------------------------------------------------------- 15. shutdown

test('shutdown() while running stops the owned child through the ladder and resolves', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  await h.manager.shutdown()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.ok(!['running', 'starting', 'stopping'].includes(h.manager.status().state))
  assert.equal(h.clock.pending, 0)
})

test('shutdown() while idle resolves immediately and signals nothing', async () => {
  const h = makeHarness()
  const down = track(h.manager.shutdown())
  await flush()
  assert.equal(down.settled, true)
  assert.equal(h.allKills().length, 0)
})

test('shutdown() called twice sends one signal sequence', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const a = h.manager.shutdown()
  const b = h.manager.shutdown()
  await flush()
  assert.deepEqual(child.kills, ['SIGINT'])
  child.exit(0)
  await Promise.all([a, b])
  await h.manager.shutdown()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.clock.pending, 0)
})

test('start() after shutdown() is refused with BUSY and spawns nothing', async () => {
  const h = makeHarness()
  await h.manager.shutdown()
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.identityCalls.length, 0)
  assert.equal(h.spawnCalls.length, 0)
})

test('start() after shutdown() of a running session is refused with BUSY', async () => {
  const h = makeHarness()
  await h.run()
  await h.manager.shutdown()
  expectErr(await h.manager.start(startReq()), 'BUSY')
  assert.equal(h.spawnCalls.length, 1)
})

test('shutdown() is bounded: a child that never closes still lets it resolve after the ladder', async () => {
  const h = makeHarness()
  const child = h.queueChild(FakeHelper.immortal())
  await h.run()
  const down = track(h.manager.shutdown())
  await flush()
  assert.equal(down.settled, false)
  h.clock.advance(6000)
  await flush()
  assert.equal(down.settled, true)
  assert.equal(down.error, undefined)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.equal(h.clock.pending, 0)
})

test('shutdown() while starting (spawned, not ready) stops the child and clears the start timer', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  await h.manager.shutdown()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(h.clock.pending, 0)
  assert.ok(!['starting', 'running', 'stopping'].includes(h.manager.status().state))
})

// ---------------------------------------------------------------- 16. output bounds and redaction

function flood(write: (s: string) => void, totalChars: number): void {
  const line = `FLOODMARKER ${'z'.repeat(99)}\n`
  const chunk = line.repeat(600).slice(0, 65537)
  for (let sent = 0; sent < totalChars; sent += chunk.length) write(chunk)
}

test('a 5 MB flood and a 1 MB unterminated line stay bounded and readiness is still detected afterwards', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  flood((s) => child.out(s), 2_600_000)
  flood((s) => child.err(s), 2_600_000)
  const big = `LONGMARKER${'y'.repeat(1_000_000)}`
  for (let i = 0; i < big.length; i += 250_000) child.out(big.slice(i, i + 250_000))
  await flush()
  assert.ok(h.manager.diagnostics().length <= 8192, `diagnostics length ${h.manager.diagnostics().length}`)
  assert.equal(h.manager.status().state, 'starting')
  child.out('\nINFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
  assert.ok(h.manager.diagnostics().length <= 8192)
})

test('a flood while running keeps diagnostics bounded and the state running', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  flood((s) => child.out(s), 5_000_000)
  await flush()
  assert.ok(h.manager.diagnostics().length <= 8192)
  assert.equal(h.manager.status().state, 'running')
})

test('a single 1 MB line without a newline keeps diagnostics bounded', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.out('q'.repeat(1_000_000))
  await flush()
  assert.ok(h.manager.diagnostics().length <= 8192)
  assert.equal(h.manager.status().state, 'starting')
})

test('diagnostics replaces the connection serial and home paths', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.out(`connecting to ${SERIAL} and again ${SERIAL}\n`)
  child.err('open /Users/someone/Library/Caches/x failed\n')
  child.err('open /Users/other.name/a/b failed\n')
  await flush()
  const d = h.manager.diagnostics()
  assert.ok(d.includes('connecting to'), 'redacts rather than dropping the line')
  assert.ok(!d.includes(SERIAL))
  assert.ok(!/\/Users\/[^\s/]+/.test(d))
})

test('the serial split across two chunks is still redacted in diagnostics', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.out(`connecting to ${SERIAL.slice(0, 7)}`)
  child.out(`${SERIAL.slice(7)} now\n`)
  await flush()
  assert.ok(!h.manager.diagnostics().includes(SERIAL))
})

test('status objects never contain helper output or the serial', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.out(`FLOODMARKER ${SERIAL} /Users/someone/secret\n`)
  flood((s) => child.err(s), 1_000_000)
  child.out(`LONGMARKER${'y'.repeat(100_000)}`)
  child.out('\nINFO: 59 fps\n')
  await flush()
  for (const s of [...h.published, h.manager.status()]) {
    const text = JSON.stringify(s)
    assert.ok(!text.includes('FLOODMARKER'))
    assert.ok(!text.includes('LONGMARKER'))
    assert.ok(!text.includes(SERIAL))
    assert.ok(!text.includes('/Users/'))
  }
})

test('a failing session status does not carry helper output either', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.err(`FLOODMARKER fatal error on ${SERIAL} at /Users/someone/x\n`)
  child.exit(1)
  await flush()
  const text = JSON.stringify(h.manager.status())
  assert.equal(h.manager.status().state, 'failed')
  assert.ok(!text.includes('FLOODMARKER'))
  assert.ok(!text.includes(SERIAL))
  assert.ok(!text.includes('/Users/'))
})

// ---------------------------------------------------------------- 17. failed then restart

test('after failed a new start is accepted with a new session id', async () => {
  const h = makeHarness()
  const first = await h.run()
  first.child.exit(1)
  await flush()
  assert.equal(h.manager.status().state, 'failed')
  assert.equal(h.manager.status().sessionId, 's1')
  const second = await h.run()
  assert.equal(h.manager.status().sessionId, 's2')
  assert.equal(second.status.sessionId, 's2')
  assert.equal(h.spawnCalls.length, 2)
})

test('late events of a failed session cannot revive it', async () => {
  const h = makeHarness()
  const first = await h.run()
  first.child.exit(1)
  await flush()
  const before = h.manager.status()
  first.child.out('INFO: 59 fps\n')
  first.child.exit(0)
  first.child.emitError(new Error('late'))
  await flush()
  assert.deepEqual(h.manager.status(), before)
  assert.equal(h.manager.status().state, 'failed')
})

test('late events of a failed session do not disturb the next session', async () => {
  const h = makeHarness()
  const first = await h.run()
  first.child.exit(1)
  await flush()
  const second = await h.startUnready()
  first.child.out('INFO: 59 fps\n')
  first.child.exit(1)
  first.child.emitError(new Error('late'))
  await flush()
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.status().sessionId, 's2')
  assert.deepEqual(second.child.kills, [])
})

// ---------------------------------------------------------------- 18. generation

test('across start, ready and stop published generations strictly increase and carry the right session id', async () => {
  const h = makeHarness()
  await h.run()
  await h.manager.stop('s1')
  assert.ok(h.published.length >= 4)
  for (let i = 1; i < h.published.length; i++) {
    const prev = h.published[i - 1]
    const cur = h.published[i]
    assert.ok(prev && cur)
    assert.ok(cur.generation > prev.generation, `generation ${cur.generation} follows ${prev.generation}`)
  }
  assert.ok(h.published.every((s) => s.sessionId === 's1'))
  const sequence = states(h).filter((s, i, all) => i === 0 || all[i - 1] !== s)
  assert.deepEqual(sequence, ['starting', 'running', 'stopping', 'idle'])
  assert.deepEqual(h.manager.status(), h.published[h.published.length - 1])
})

test('generations keep increasing across two sessions and sessions never share an id', async () => {
  const h = makeHarness()
  await h.run()
  await h.manager.stop('s1')
  await h.run()
  await h.manager.stop('s2')
  for (let i = 1; i < h.published.length; i++) {
    assert.ok((h.published[i]?.generation ?? 0) > (h.published[i - 1]?.generation ?? 0))
  }
  const ids = new Set(h.published.map((s) => s.sessionId))
  assert.deepEqual([...ids].sort(), ['s1', 's2'])
})

test('generation increases for failure paths as well', async () => {
  const h = makeHarness()
  const { child } = await h.startUnready()
  child.exit(1)
  await flush()
  for (let i = 1; i < h.published.length; i++) {
    assert.ok((h.published[i]?.generation ?? 0) > (h.published[i - 1]?.generation ?? 0))
  }
  assert.equal(h.published[h.published.length - 1]?.state, 'failed')
})

// ---------------------------------------------------------------- 19. refreshAvailability

test('refreshAvailability() moves unavailable to idle with a higher published generation when the helper appears', () => {
  const h = makeHarness({ availability: MISSING })
  assert.equal(h.manager.status().state, 'unavailable')
  const before = h.manager.status().generation
  const published = h.published.length
  h.availability = { ok: true, helper: { clientPath: CLIENT_PATH, serverPath: '/pin/scrcpy-server' }, version: '3.0' }
  h.manager.refreshAvailability()
  const s = h.manager.status()
  assert.equal(s.state, 'idle')
  assert.ok(s.generation > before)
  assert.equal(h.published.length, published + 1)
  assert.deepEqual(h.published[h.published.length - 1], s)
})

test('after the helper appears start() is accepted', async () => {
  const h = makeHarness({ availability: MISSING })
  h.availability = { ok: true, helper: { clientPath: CLIENT_PATH, serverPath: '/pin/scrcpy-server' }, version: '3.0' }
  h.manager.refreshAvailability()
  await assertStartable(h)
})

test('refreshAvailability() with an unchanged availability publishes nothing', () => {
  const h = makeHarness()
  const published = h.published.length
  const before = h.manager.status()
  h.manager.refreshAvailability()
  assert.equal(h.published.length, published)
  assert.deepEqual(h.manager.status(), before)
})

test('refreshAvailability() flipping to not-ok while running leaves the running session alone', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  const before = h.manager.status()
  const published = h.published.length
  h.availability = MISSING
  h.manager.refreshAvailability()
  assert.deepEqual(h.manager.status(), before)
  assert.equal(h.manager.status().state, 'running')
  assert.equal(h.published.length, published)
  assert.deepEqual(child.kills, [])
})

test('refreshAvailability() flipping to not-ok while idle becomes unavailable with a reason', () => {
  const h = makeHarness()
  h.availability = MISSING
  h.manager.refreshAvailability()
  const s = h.manager.status()
  assert.equal(s.state, 'unavailable')
  assert.ok((s.reason ?? '').length > 0)
})

// ---------------------------------------------------------------- 20. never signals unowned things

test('only the fake children are ever signalled, with exactly the expected signals, across sessions', async () => {
  const h = makeHarness()
  h.queueChild(FakeHelper.ignoring('SIGINT'))
  h.queueChild(new FakeHelper())
  const one = await h.run()
  const stopOne = h.manager.stop('s1')
  await flush()
  h.clock.advance(2000)
  await stopOne
  await h.manager.stop('s1')
  await h.manager.stop(null)
  const two = await h.run()
  await h.manager.stop('s1')
  await h.manager.stop('bogus')
  h.clock.advance(1)
  await h.manager.shutdown()
  assert.deepEqual(one.child.kills, ['SIGINT', 'SIGTERM'])
  assert.deepEqual(two.child.kills, ['SIGINT'])
  assert.deepEqual(h.allKills(), [
    { child: 0, signal: 'SIGINT' },
    { child: 0, signal: 'SIGTERM' },
    { child: 1, signal: 'SIGINT' },
  ])
})

test('MirrorDeps offers no process-kill mechanism other than the helper kill method', () => {
  const h = makeHarness()
  const names = Object.keys(h.deps)
  assert.deepEqual(
    names.sort(),
    ['availability', 'buildEnv', 'clearTimer', 'isReady', 'newSessionId', 'now', 'publish', 'resolveIdentity', 'setTimer', 'spawn', 'timers'],
  )
  assert.ok(!names.some((n) => /kill|signal|pkill|exec/i.test(n)))
})

test('a spawn failure, a launch error and a cancelled start send no signals at all', async () => {
  const h = makeHarness()
  h.spawnError = new Error('boom')
  const a = h.manager.start(startReq())
  await flush()
  h.resolveIdentity()
  await a
  h.spawnError = null
  // Oracle revised: only a pre-spawn error releases ownership at once, so the launch error must precede 'spawn'.
  const b = await h.begin()
  b.child.emitError(new Error('ENOENT'))
  await flush()
  const c = h.manager.start(startReq())
  await flush()
  void h.manager.stop(h.sessionId)
  await flush()
  await c
  assert.equal(h.allKills().length, 0)
})
