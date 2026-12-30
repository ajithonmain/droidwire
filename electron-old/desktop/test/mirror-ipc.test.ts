// Wave 19: the mirror controller (lib/mirror-ipc.ts) and buildDevPreviewCapabilities (lib/mirror-probe.ts), driven
// with injected fakes and a real MirrorManager behind the shared harness.
// No electron, adb, process or network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Capability, CapabilityId, DeviceIdentity, MirrorOptions, MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import type { HelperAvailability, TrustedIdentity } from '../src/main/lib/mirror-deps.ts'
import { createMirrorContract, parseStartRequest, stubCapabilities } from '../src/main/lib/mirror-contract.ts'
import { createMirrorController } from '../src/main/lib/mirror-ipc.ts'
import { buildCapabilities, buildDevPreviewCapabilities } from '../src/main/lib/mirror-probe.ts'
import { decideSupervisorMode, SUP_DEV_FLAG_ENV, SUP_DEV_PATH_ENV } from '../src/main/lib/mirror-sup-dev.ts'
import { GOOD_PATH, validFs } from './fixtures/mirror-sup-dev-fakes.ts'
import { GOOD_HELPER, READ_IDENTITY, Rig, SECRET, SECRET_KEY, SECRET_PATH, SECRET_SERIAL, deferred } from './fixtures/mirror-ipc-rig.ts'
import { DEFAULT_IDENTITY, DEFAULT_OPTIONS, FakeHelper, expectErr, expectOk, flush, track } from './mirror-harness.ts'

const KEY = DEFAULT_IDENTITY.deviceKey as string
const CTX = { transport: 'adb', serial: SECRET_SERIAL }
const OPTS = (): MirrorOptions => ({ ...DEFAULT_OPTIONS })

function errorOf<T>(r: PhoneResult<T>): { code: string; message: string } {
  assert.equal(r.ok, false, 'expected a failure result')
  if (r.ok) throw new Error('unreachable')
  return r.error
}

function assertNoEcho(value: unknown): void {
  const text = JSON.stringify(value)
  for (const needle of [SECRET, SECRET_SERIAL, SECRET_KEY, SECRET_PATH, KEY]) {
    assert.ok(!text.includes(needle), `result must not echo ${needle}: ${text}`)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Stub mode
// ---------------------------------------------------------------------------------------------------------------

function stubController() {
  const calls: string[] = []
  let nowCalls = 0
  const reference = createMirrorContract(() => undefined, () => 5000)
  const inner = createMirrorContract(() => undefined, () => 5000)
  const spyStub = {
    status: () => { calls.push('status'); return inner.status() },
    start: (a: unknown, b: unknown, c: unknown) => { calls.push('start'); return inner.start(a, b, c) },
    stop: (a: unknown) => { calls.push('stop'); return inner.stop(a) },
    capabilities: (a: unknown) => { calls.push('capabilities'); return inner.capabilities(a) },
  }
  const ctrl = createMirrorController({ stub: spyStub, live: null, now: () => { nowCalls++; return 5000 } })
  return { ctrl, calls, reference, nowCalls: () => nowCalls }
}

test('stub mode: mode is stub and status delegates to the stub', () => {
  const s = stubController()
  assert.equal(s.ctrl.mode, 'stub')
  assert.deepEqual(s.ctrl.status(), s.reference.status())
  assert.deepEqual(s.calls, ['status'])
})

test('stub mode: a valid start validates then answers UNIMPLEMENTED, same as the stub', async () => {
  const s = stubController()
  const got = await s.ctrl.start(OPTS(), CTX, KEY)
  assert.deepEqual(got, s.reference.start(OPTS(), CTX, KEY))
  expectErr(got, 'UNIMPLEMENTED')
  assert.deepEqual(s.calls, ['start'])
})

test('stub mode: start validation failures equal the stub results', async () => {
  const s = stubController()
  const cases: [unknown, unknown, unknown][] = [
    [null, CTX, KEY], [OPTS(), 'x', KEY], [OPTS(), null, KEY], [OPTS(), { transport: 'mtp', serial: 'a' }, KEY], [OPTS(), CTX, 'nope'],
  ]
  for (const [o, c, k] of cases) assert.deepEqual(await s.ctrl.start(o, c, k), s.reference.start(o, c, k))
})

test('stub mode: a null expected key is not an identity error (the stub answers UNIMPLEMENTED)', async () => {
  const s = stubController()
  expectErr(await s.ctrl.start(OPTS(), CTX, null), 'UNIMPLEMENTED')
})

test('stub mode: stop returns the stub status for valid, stale and malformed ids', async () => {
  const s = stubController()
  for (const id of ['abc', 'x'.repeat(65), 42, null, undefined, {}]) {
    assert.deepEqual(await s.ctrl.stop(id), s.reference.stop(id))
  }
})

test('stub mode: capabilities are stubCapabilities, with the stub validation errors', async () => {
  const s = stubController()
  const got = await s.ctrl.capabilities(CTX)
  assert.deepEqual(got, { ok: true, value: stubCapabilities(5000) })
  assert.deepEqual(await s.ctrl.capabilities('bad'), s.reference.capabilities('bad'))
  expectErr(await s.ctrl.capabilities(null), 'NO_DEVICE')
  expectErr(await s.ctrl.capabilities({ transport: 'mtp', serial: 'a' }), 'NO_DEVICE')
})

test('stub mode: stopForLastWindow and shutdown resolve and do nothing', async () => {
  const s = stubController()
  assert.equal(await s.ctrl.stopForLastWindow(), undefined)
  assert.equal(await s.ctrl.shutdown(), undefined)
  assert.equal(await s.ctrl.shutdown(), undefined)
  assert.deepEqual(s.calls, [])
  assert.equal(s.nowCalls(), 0)
  // the controller stays usable
  expectErr(await s.ctrl.start(OPTS(), CTX, KEY), 'UNIMPLEMENTED')
})

test('stub mode: stub dependencies are not touched by lifecycle calls', async () => {
  const s = stubController()
  await s.ctrl.stopForLastWindow()
  await s.ctrl.shutdown()
  assert.deepEqual(s.calls, [])
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: basics and validation
// ---------------------------------------------------------------------------------------------------------------

test('live mode: mode is live and status is the manager status', () => {
  const r = new Rig()
  assert.equal(r.ctrl.mode, 'live')
  assert.deepEqual(r.ctrl.status(), r.h.manager.status())
  assert.equal(r.ctrl.status().state, 'idle')
})

const BAD_START: { name: string; options: unknown; ctx: unknown; key: unknown }[] = [
  { name: 'options null', options: null, ctx: CTX, key: KEY },
  { name: 'options not an object', options: 'x', ctx: CTX, key: KEY },
  { name: 'options bad quality', options: { ...OPTS(), quality: 'ultra' }, ctx: CTX, key: KEY },
  { name: 'options non-boolean audio', options: { ...OPTS(), audio: 'yes' }, ctx: CTX, key: KEY },
  { name: 'options missing record', options: { quality: 'low', audio: false, clipboard: false, screenOff: false, alwaysOnTop: false }, ctx: CTX, key: KEY },
  { name: 'context a string', options: OPTS(), ctx: 'serial', key: KEY },
  { name: 'context unknown transport', options: OPTS(), ctx: { transport: 'usb', serial: 'a' }, key: KEY },
  { name: 'context empty serial', options: OPTS(), ctx: { transport: 'adb', serial: '' }, key: KEY },
  { name: 'context serial with NUL', options: OPTS(), ctx: { transport: 'adb', serial: 'a\0b' }, key: KEY },
  { name: 'context serial too long', options: OPTS(), ctx: { transport: 'adb', serial: 'a'.repeat(257) }, key: KEY },
  { name: 'context null', options: OPTS(), ctx: null, key: KEY },
  { name: 'context undefined', options: OPTS(), ctx: undefined, key: KEY },
  { name: 'context mtp transport', options: OPTS(), ctx: { transport: 'mtp', serial: SECRET_SERIAL }, key: KEY },
  { name: 'context null with bad options', options: null, ctx: null, key: KEY },
  { name: 'expected key a number', options: OPTS(), ctx: CTX, key: 5 },
  { name: 'expected key wrong length', options: OPTS(), ctx: CTX, key: 'abc' },
  { name: 'expected key uppercase hex', options: OPTS(), ctx: CTX, key: KEY.toUpperCase().replace(/A/g, 'F') + 'G' },
  { name: 'expected key has the serial', options: OPTS(), ctx: CTX, key: SECRET_SERIAL },
  { name: 'expected key an object', options: OPTS(), ctx: CTX, key: { key: KEY } },
]

for (const c of BAD_START) {
  test(`live start: ${c.name} is returned unchanged from parseStartRequest with no effect`, async () => {
    const r = new Rig()
    const want = parseStartRequest(c.options, c.ctx, c.key)
    assert.equal(want.ok, false, 'fixture row must be invalid for parseStartRequest')
    const got = await r.ctrl.start(c.options, c.ctx, c.key)
    assert.deepEqual(got, want)
    assert.equal(r.effectCount(), 0)
    assertNoEcho(got)
  })
}

test('live start: a non-adb transport is NO_DEVICE', async () => {
  const r = new Rig()
  expectErr(await r.ctrl.start(OPTS(), { transport: 'mtp', serial: 'x' }, KEY), 'NO_DEVICE')
  assert.equal(r.effectCount(), 0)
})

test('live start: invalid input is reported before the missing key', async () => {
  const r = new Rig()
  expectErr(await r.ctrl.start(null, CTX, null), 'INVALID_REQUEST')
  expectErr(await r.ctrl.start(OPTS(), null, null), 'NO_DEVICE')
  assert.equal(r.effectCount(), 0)
})

for (const [name, key] of [['null', null], ['undefined', undefined]] as const) {
  test(`live start: ${name} expected key is IDENTITY_UNVERIFIED with a fixed message and no effect`, async () => {
    const r = new Rig()
    const got = await r.ctrl.start(OPTS(), CTX, key)
    const e = errorOf(got)
    assert.equal(e.code, 'IDENTITY_UNVERIFIED')
    assert.ok(e.message.length > 0)
    assert.equal(r.effectCount(), 0)
    assert.equal(r.spy.count('start'), 0)
    assertNoEcho(got)
    const again = await r.ctrl.start(OPTS(), { transport: 'adb', serial: 'other-serial' }, key)
    assert.equal(errorOf(again).message, e.message, 'the message is fixed')
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Live mode: preflight (probe, device list)
// ---------------------------------------------------------------------------------------------------------------

test('live start: probe is refreshed before devices are listed', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  assert.deepEqual(r.order, ['probe', 'list'])
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  expectOk(await p)
})

for (const fault of ['reject', 'throw'] as const) {
  test(`live start: refreshProbe ${fault} gives HELPER_MISSING and stops there`, async () => {
    const r = new Rig()
    r.probeFault = fault
    const got = await r.ctrl.start(OPTS(), CTX, KEY)
    const e = errorOf(got)
    assert.equal(e.code, 'HELPER_MISSING')
    assert.equal(e.message, 'The mirror helper could not be checked.')
    assert.equal(r.listCalls, 0)
    assert.equal(r.spy.count('start'), 0)
    assert.equal(r.h.identityCalls.length, 0)
    assert.equal(r.h.spawnCalls.length, 0)
    assertNoEcho(got)
  })
}

const BAD_DEVICE_ROWS: { name: string; rows: { serial: string; state: string }[] }[] = [
  { name: 'absent (empty list)', rows: [] },
  { name: 'another phone only', rows: [{ serial: 'other', state: 'device' }] },
  { name: 'unauthorized', rows: [{ serial: SECRET_SERIAL, state: 'unauthorized' }] },
  { name: 'offline', rows: [{ serial: SECRET_SERIAL, state: 'offline' }] },
  { name: 'state recovery', rows: [{ serial: SECRET_SERIAL, state: 'recovery' }] },
  { name: 'state with different case', rows: [{ serial: SECRET_SERIAL, state: 'Device' }] },
  { name: 'state with trailing space', rows: [{ serial: SECRET_SERIAL, state: 'device ' }] },
  { name: 'serial differs by case', rows: [{ serial: SECRET_SERIAL.toUpperCase(), state: 'device' }] },
  { name: 'serial is only a prefix match', rows: [{ serial: `${SECRET_SERIAL}x`, state: 'device' }] },
]

for (const c of BAD_DEVICE_ROWS) {
  test(`live start: device ${c.name} gives DEVICE_DISCONNECTED with the fixed message`, async () => {
    const r = new Rig({ devices: c.rows })
    const got = await r.ctrl.start(OPTS(), CTX, KEY)
    const e = errorOf(got)
    assert.equal(e.code, 'DEVICE_DISCONNECTED')
    assert.equal(e.message, 'The selected phone is not connected.')
    assert.equal(r.spy.count('start'), 0)
    assert.equal(r.h.identityCalls.length, 0)
    assert.equal(r.h.spawnCalls.length, 0)
    assertNoEcho(got)
  })
}

for (const fault of ['reject', 'throw'] as const) {
  test(`live start: listDevices ${fault} gives DEVICE_DISCONNECTED and never rejects`, async () => {
    const r = new Rig()
    r.listFault = fault
    const got = await r.ctrl.start(OPTS(), CTX, KEY)
    assert.equal(errorOf(got).code, 'DEVICE_DISCONNECTED')
    assert.equal(r.spy.count('start'), 0)
    assertNoEcho(got)
  })
}

test('live start: the serial may sit among other non-ready phones and still matches', async () => {
  // Addendum A item 3: a second row in state device is ambiguous and refused; non-ready extras do not block.
  const r = new Rig({ devices: [{ serial: 'a', state: 'offline' }, { serial: SECRET_SERIAL, state: 'device' }, { serial: 'b', state: 'unauthorized' }] })
  const { result: p } = await r.startToPreflight()
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  expectOk(await p)
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: the manager step
// ---------------------------------------------------------------------------------------------------------------

test('live start: the manager receives exactly options, the context serial and the trusted key', async () => {
  const r = new Rig()
  const { status } = await r.startRunning()
  assert.equal(r.spy.startRequests.length, 1)
  assert.deepEqual(r.spy.startRequests[0], { options: OPTS(), serial: SECRET_SERIAL, expectedDeviceKey: KEY })
  assert.equal(status.state, 'starting', 'the manager answers at spawn time')
  assert.equal(r.ctrl.status().state, 'running')
  assert.equal(r.h.identityCalls[0].serial, SECRET_SERIAL)
  assert.equal(r.h.spawnCalls.length, 1)
})

test('live start: the manager result is returned unchanged', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  const got = await p
  const direct = expectOk(got)
  assert.deepEqual(direct, r.h.manager.status())
})

test('live start: a different phone behind the connection is DEVICE_IDENTITY_CHANGED, nothing spawned', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  r.h.resolveIdentity({ ...DEFAULT_IDENTITY, deviceKey: 'b'.repeat(32) })
  await flush()
  const got = await p
  expectErr(got, 'DEVICE_IDENTITY_CHANGED')
  assert.equal(r.h.spawnCalls.length, 0)
  assertNoEcho(got)
  assert.ok(!JSON.stringify(got).includes('b'.repeat(32)))
})

test('live start: a Wi-Fi phone without a trusted identity is refused by the manager and returned unchanged', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  const wifi: TrustedIdentity = { label: 'x', deviceKey: null, trust: 'unverified', connection: 'wifi' }
  r.h.resolveIdentity(wifi)
  await flush()
  expectErr(await p, 'IDENTITY_UNVERIFIED')
  assert.equal(r.h.spawnCalls.length, 0)
})

test('live start: the manager refuses a missing helper (probe says bad) with its own code', async () => {
  const bad: HelperAvailability = { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper is not included in this build.' }
  const r = new Rig()
  r.probeResult = bad
  const got = await r.ctrl.start(OPTS(), CTX, KEY)
  expectErr(got, 'HELPER_MISSING')
  assert.equal(errorOf(got).message, bad.reason)
  assert.equal(r.h.identityCalls.length, 0)
  assert.equal(r.h.spawnCalls.length, 0)
})

test('live start: a version mismatch from the probe surfaces as HELPER_VERSION', async () => {
  const r = new Rig()
  r.probeResult = { ok: false, code: 'HELPER_VERSION', reason: 'The mirror helper does not match the version Droidwire was tested with.' }
  expectErr(await r.ctrl.start(OPTS(), CTX, KEY), 'HELPER_VERSION')
  assert.equal(r.h.spawnCalls.length, 0)
})

const UNSUPPORTED: (keyof MirrorOptions)[] = ['audio', 'clipboard', 'screenOff', 'alwaysOnTop', 'record']
for (const flag of UNSUPPORTED) {
  test(`live start: option ${flag} is refused as UNIMPLEMENTED with no spawn and no identity lookup`, async () => {
    const r = new Rig()
    const got = await r.ctrl.start({ ...OPTS(), [flag]: true }, CTX, KEY)
    expectErr(got, 'UNIMPLEMENTED')
    assert.equal(r.h.spawnCalls.length, 0)
    assert.equal(r.h.identityCalls.length, 0)
    assert.equal(r.ctrl.status().state, 'idle')
    assertNoEcho(got)
  })
}

test('live start: a second start while one is active is BUSY and spawns nothing', async () => {
  const r = new Rig()
  await r.startRunning()
  const second = await r.ctrl.start(OPTS(), CTX, KEY)
  expectErr(second, 'BUSY')
  assert.equal(r.h.spawnCalls.length, 1)
  assert.equal(r.h.children.length, 1)
  assertNoEcho(second)
})

test('live start: a second start while the first is still in preflight is BUSY', async () => {
  const r = new Rig()
  const { result: first } = await r.startToPreflight()
  expectErr(await r.ctrl.start(OPTS(), CTX, KEY), 'BUSY')
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  expectOk(await first)
  assert.equal(r.h.spawnCalls.length, 1)
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: thrown errors never become rejections
// ---------------------------------------------------------------------------------------------------------------

for (const fault of ['throw', 'reject'] as const) {
  test(`live start: manager.start ${fault} becomes HELPER_EXITED with the fixed message`, async () => {
    const r = new Rig()
    r.spy.startFault = fault
    const got = await r.ctrl.start(OPTS(), CTX, KEY)
    const e = errorOf(got)
    assert.equal(e.code, 'HELPER_EXITED')
    assert.equal(e.message, 'The mirror could not be started.')
    assertNoEcho(got)
  })
}

test('live: no start path ever rejects, whatever the fakes do', async () => {
  const faults: ((r: Rig) => void)[] = [
    r => { r.probeFault = 'throw' }, r => { r.probeFault = 'reject' }, r => { r.listFault = 'throw' }, r => { r.listFault = 'reject' },
    r => { r.spy.startFault = 'throw' }, r => { r.spy.startFault = 'reject' },
  ]
  for (const f of faults) {
    const r = new Rig()
    f(r)
    const got = await r.ctrl.start(OPTS(), CTX, KEY)
    assert.equal(got.ok, false)
    assertNoEcho(got)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: stop
// ---------------------------------------------------------------------------------------------------------------

for (const bad of [123, '', 'a b', 'x'.repeat(65), null, undefined, {}, ['s1'], '../x', 's1\n']) {
  test(`live stop: malformed id ${JSON.stringify(bad)} returns the status and never calls manager.stop`, async () => {
    const r = new Rig()
    const { child } = await r.startRunning()
    const got = await r.ctrl.stop(bad)
    assert.equal(got.state, 'running')
    assert.deepEqual(got, r.h.manager.status())
    assert.equal(r.spy.count('stop'), 0)
    assert.equal(r.spy.count('stopCurrent'), 0)
    assert.deepEqual(child.kills, [])
  })
}

test('live stop: a stale valid id reaches the manager but signals nothing', async () => {
  const r = new Rig()
  const { child } = await r.startRunning()
  const got = await r.ctrl.stop('stale-id')
  assert.equal(got.state, 'running')
  assert.deepEqual(child.kills, [])
  assert.equal(r.spy.count('stopCurrent'), 0)
})

test('live stop: the explicit owned id stops the session', async () => {
  const r = new Rig()
  const { child } = await r.startRunning()
  const id = r.h.manager.status().sessionId
  assert.ok(id)
  const got = await r.ctrl.stop(id)
  assert.deepEqual(r.spy.stopIds, [id])
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(got.state, 'idle')
  assert.equal(r.spy.count('stopCurrent'), 0)
})

test('live stop: with nothing running a valid id returns the idle status', async () => {
  const r = new Rig()
  const got = await r.ctrl.stop('s1')
  assert.equal(got.state, 'idle')
})

test('live stop: during the manager identity preflight the owned id cancels the start and nothing spawns', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  const id = r.h.manager.status().sessionId
  assert.ok(id)
  await r.ctrl.stop(id)
  expectErr(await p, 'CANCELLED')
  assert.equal(r.h.spawnCalls.length, 0)
})

test('live stop: an explicit stop during the controller probe wait (no session yet) does not cancel the start', async () => {
  const r = new Rig()
  r.probeGate = deferred<void>()
  const p = track(r.ctrl.start(OPTS(), CTX, KEY))
  await flush()
  const status = await r.ctrl.stop('s1')
  assert.equal(status.state, 'idle')
  r.probeGate.resolve()
  await flush()
  assert.equal(r.spy.count('start'), 1, 'the start went on to the manager')
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  await flush()
  assert.equal(p.value?.ok, true)
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: last window
// ---------------------------------------------------------------------------------------------------------------

test('last window: stops the running session through stopCurrent and does not mark shutdown', async () => {
  const r = new Rig()
  const { child } = await r.startRunning()
  await r.ctrl.stopForLastWindow()
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(r.h.manager.status().state, 'idle')
  assert.equal(r.spy.count('stopCurrent'), 1)
  assert.equal(r.spy.count('shutdown'), 0)
})

test('last window: with nothing running it resolves', async () => {
  const r = new Rig()
  assert.equal(await r.ctrl.stopForLastWindow(), undefined)
  assert.equal(r.spy.count('shutdown'), 0)
})

test('last window: a new start works afterwards and spawns a second helper', async () => {
  const r = new Rig()
  await r.startRunning()
  await r.ctrl.stopForLastWindow()
  await r.startRunning()
  assert.equal(r.ctrl.status().state, 'running')
  assert.equal(r.h.spawnCalls.length, 2)
  assert.equal(r.h.children.length, 2)
  assert.equal(r.ctrl.mode, 'live')
})

test('last window: repeated calls are harmless and still allow a start', async () => {
  const r = new Rig()
  await r.ctrl.stopForLastWindow()
  await r.ctrl.stopForLastWindow()
  await r.startRunning()
  assert.equal(r.h.spawnCalls.length, 1)
})

for (const gate of ['probe', 'list'] as const) {
  test(`last window during the ${gate} wait cancels the start before the manager`, async () => {
    const r = new Rig()
    const g = deferred<void>()
    if (gate === 'probe') r.probeGate = g
    else r.listGate = g
    const p = track(r.ctrl.start(OPTS(), CTX, KEY))
    await flush()
    assert.equal(p.settled, false)
    await r.ctrl.stopForLastWindow()
    g.resolve()
    await flush()
    assert.equal(p.settled, true)
    const got = p.value as PhoneResult<MirrorSessionStatus>
    const e = errorOf(got)
    assert.equal(e.code, 'CANCELLED')
    assert.equal(e.message, 'The mirror start was cancelled.')
    assert.equal(r.spy.count('start'), 0)
    assert.equal(r.h.identityCalls.length, 0)
    assert.equal(r.h.spawnCalls.length, 0)
    assertNoEcho(got)
  })
}

test('last window after a cancelled start: the next start uses a fresh epoch and succeeds', async () => {
  const r = new Rig()
  r.probeGate = deferred<void>()
  const first = track(r.ctrl.start(OPTS(), CTX, KEY))
  await flush()
  await r.ctrl.stopForLastWindow()
  r.probeGate.resolve()
  await flush()
  assert.equal(first.value?.ok, false)
  r.probeGate = null
  await r.startRunning()
  assert.equal(r.h.spawnCalls.length, 1)
})

test('last window during the manager identity preflight cancels through stopCurrent', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  await r.ctrl.stopForLastWindow()
  expectErr(await p, 'CANCELLED')
  assert.equal(r.h.spawnCalls.length, 0)
  assert.equal(r.spy.count('stopCurrent'), 1)
})

test('last window never rejects when stopCurrent throws or rejects', async () => {
  for (const fault of ['throw', 'reject'] as const) {
    const r = new Rig()
    r.spy.stopCurrentFault = fault
    assert.equal(await r.ctrl.stopForLastWindow(), undefined)
    // not marked shutdown: a start still reaches the manager
    r.spy.stopCurrentFault = 'none'
    await r.startRunning()
  }
})

test('last window with a helper that ignores SIGINT: bounded by the manager ladder, controller resolves after close', async () => {
  const r = new Rig()
  r.h.queueChild(FakeHelper.ignoring('SIGINT'))
  const { child } = await r.startRunning()
  const done = track(r.ctrl.stopForLastWindow())
  await flush()
  assert.equal(done.settled, false)
  r.h.clock.advance(3000)
  await flush()
  assert.equal(done.settled, true)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM'])
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: shutdown
// ---------------------------------------------------------------------------------------------------------------

test('shutdown: stops the running session via manager.shutdown', async () => {
  const r = new Rig()
  const { child } = await r.startRunning()
  await r.ctrl.shutdown()
  assert.equal(r.spy.count('shutdown'), 1)
  assert.deepEqual(child.kills, ['SIGINT'])
  assert.equal(r.h.manager.status().state, 'idle')
})

test('shutdown: idempotent, the same promise is returned and the manager is asked once', async () => {
  const r = new Rig()
  await r.startRunning()
  const a = r.ctrl.shutdown()
  const b = r.ctrl.shutdown()
  assert.equal(a, b, 'the same promise')
  await a
  await r.ctrl.shutdown()
  assert.equal(r.spy.count('shutdown'), 1)
  assert.equal(r.h.children[0].kills.length, 1)
})

test('shutdown: with nothing running resolves', async () => {
  const r = new Rig()
  assert.equal(await r.ctrl.shutdown(), undefined)
})

test('shutdown: a start afterwards is BUSY (Droidwire is closing) with no probe, list or manager call', async () => {
  const r = new Rig()
  await r.ctrl.shutdown()
  const got = await r.ctrl.start(OPTS(), CTX, KEY)
  const e = errorOf(got)
  assert.equal(e.code, 'BUSY')
  assert.equal(e.message, 'Droidwire is closing.')
  assert.equal(r.probeCalls, 0)
  assert.equal(r.listCalls, 0)
  assert.equal(r.spy.count('start'), 0)
  assertNoEcho(got)
})

test('shutdown: invalid input is still reported as invalid before BUSY, and a null key as IDENTITY_UNVERIFIED', async () => {
  const r = new Rig()
  await r.ctrl.shutdown()
  expectErr(await r.ctrl.start(null, CTX, KEY), 'INVALID_REQUEST')
  expectErr(await r.ctrl.start(OPTS(), CTX, null), 'IDENTITY_UNVERIFIED')
  assert.equal(r.effectCount(), 0)
})

for (const gate of ['probe', 'list'] as const) {
  test(`shutdown during the ${gate} wait makes the start BUSY without calling the manager`, async () => {
    const r = new Rig()
    const g = deferred<void>()
    if (gate === 'probe') r.probeGate = g
    else r.listGate = g
    const p = track(r.ctrl.start(OPTS(), CTX, KEY))
    await flush()
    const down = r.ctrl.shutdown()
    g.resolve()
    await down
    await flush()
    assert.equal(p.settled, true)
    const got = p.value as PhoneResult<MirrorSessionStatus>
    expectErr(got, 'BUSY')
    assert.equal(r.spy.count('start'), 0)
    assert.equal(r.h.spawnCalls.length, 0)
  })
}

test('shutdown during the manager identity preflight spawns nothing and the start does not succeed', async () => {
  const r = new Rig()
  const { result: p } = await r.startToPreflight()
  await r.ctrl.shutdown()
  const got = await p
  assert.equal(got.ok, false)
  assert.equal(r.h.spawnCalls.length, 0)
})

test('shutdown never rejects when manager.shutdown throws or rejects, and later starts stay BUSY', async () => {
  for (const fault of ['throw', 'reject'] as const) {
    const r = new Rig()
    r.spy.shutdownFault = fault
    assert.equal(await r.ctrl.shutdown(), undefined)
    expectErr(await r.ctrl.start(OPTS(), CTX, KEY), 'BUSY')
  }
})

test('shutdown after last window: both complete, shutdown still marks closing', async () => {
  const r = new Rig()
  await r.startRunning()
  await r.ctrl.stopForLastWindow()
  await r.ctrl.shutdown()
  expectErr(await r.ctrl.start(OPTS(), CTX, KEY), 'BUSY')
})

test('shutdown with a stubborn helper is bounded by the manager ladder', async () => {
  const r = new Rig()
  r.h.queueChild(FakeHelper.immortal())
  const { child } = await r.startRunning()
  const down = track(r.ctrl.shutdown())
  await flush()
  assert.equal(down.settled, false)
  r.h.clock.advance(3000)
  await flush()
  r.h.clock.advance(3000)
  await flush()
  r.h.clock.advance(3000)
  await flush()
  assert.equal(down.settled, true)
  assert.deepEqual(child.kills, ['SIGINT', 'SIGTERM', 'SIGKILL'])
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: messages never echo input
// ---------------------------------------------------------------------------------------------------------------

test('no failure result echoes the serial, key, path or a thrown error text', async () => {
  const scenarios: ((r: Rig) => Promise<unknown>)[] = [
    r => r.ctrl.start(OPTS(), CTX, null),
    r => r.ctrl.start(OPTS(), CTX, SECRET_SERIAL),
    r => r.ctrl.start(OPTS(), { transport: 'mtp', serial: SECRET_SERIAL }, SECRET_KEY),
    r => r.ctrl.start({ ...OPTS(), quality: SECRET_PATH }, CTX, SECRET_KEY),
    async r => { r.probeFault = 'reject'; return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    async r => { r.listFault = 'reject'; return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    async r => { r.devices = []; return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    async r => { r.spy.startFault = 'throw'; return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    r => r.ctrl.start({ ...OPTS(), audio: true }, CTX, SECRET_KEY),
    async r => {
      const { result: p } = await r.startToPreflight(SECRET_KEY)
      r.h.resolveIdentity()
      await flush()
      return p
    },
    async r => { r.h.availability = { ok: false, code: 'HELPER_MISSING', reason: 'gone' }; r.probeResult = r.h.availability; return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    async r => { await r.ctrl.shutdown(); return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    async r => { await r.startRunning(); return r.ctrl.start(OPTS(), CTX, SECRET_KEY) },
    async r => { r.probeFault = 'reject'; return r.ctrl.capabilities({ transport: 'adb', serial: SECRET_SERIAL }) },
    r => r.ctrl.capabilities(SECRET_PATH),
  ]
  for (const s of scenarios) {
    const r = new Rig()
    const out = await s(r)
    assertNoEcho(out)
  }
})

test('status and published statuses never carry the serial after a full run and stop', async () => {
  const r = new Rig()
  await r.startRunning()
  assert.ok(!JSON.stringify(r.ctrl.status()).includes(SECRET_SERIAL))
  await r.ctrl.stop(r.h.manager.status().sessionId)
  assert.ok(!JSON.stringify(r.ctrl.status()).includes(SECRET_SERIAL))
  assert.ok(!JSON.stringify(r.h.published).includes(SECRET_SERIAL))
})

// ---------------------------------------------------------------------------------------------------------------
// Live mode: capabilities
// ---------------------------------------------------------------------------------------------------------------

function entry(caps: { capabilities: Capability[] }, id: CapabilityId): Capability {
  const e = caps.capabilities.find(c => c.id === id)
  assert.ok(e, `capability ${id} present`)
  return e
}

test('live capabilities: invalid context is INVALID_REQUEST with no probe', async () => {
  const r = new Rig()
  for (const bad of ['x', 5, { transport: 'usb', serial: 'a' }, { transport: 'adb', serial: '' }]) {
    expectErr(await r.ctrl.capabilities(bad), 'INVALID_REQUEST')
  }
  assert.equal(r.probeCalls, 0)
})

test('live capabilities: null, undefined and mtp contexts are NO_DEVICE with no probe', async () => {
  const r = new Rig()
  expectErr(await r.ctrl.capabilities(null), 'NO_DEVICE')
  expectErr(await r.ctrl.capabilities(undefined), 'NO_DEVICE')
  expectErr(await r.ctrl.capabilities({ transport: 'mtp', serial: 'a' }), 'NO_DEVICE')
  assert.equal(r.probeCalls, 0)
})

test('live capabilities: good helper gives experimental/assumed view-only mirror, lists devices, reads identity and never starts', async () => {
  const r = new Rig()
  r.h.clock.advance(777)
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  const m = entry(caps, 'mirror')
  assert.equal(m.state, 'experimental')
  assert.equal(m.evidence, 'assumed')
  assert.ok(/view-only/.test(m.reason))
  assert.equal(r.probeCalls, 1)
  assert.equal(r.listCalls, 1)
  assert.deepEqual(r.identityReads, [SECRET_SERIAL])
  assert.equal(r.spy.count('start'), 0)
  assert.equal(r.h.identityCalls.length, 0)
  assert.equal(r.h.spawnCalls.length, 0)
  assert.equal(caps.generatedAt, 777)
  assert.equal(caps.helperVersion, '3.0')
  assert.equal(caps.helperServerVerified, true)
  assert.deepEqual(caps.device, READ_IDENTITY)
  assertNoEcho(caps)
})

test('live capabilities: each call re-probes', async () => {
  const r = new Rig()
  await r.ctrl.capabilities(CTX)
  await r.ctrl.capabilities(CTX)
  assert.equal(r.probeCalls, 2)
})

test('live capabilities: a probe that now fails flips the mirror entry to unavailable', async () => {
  const r = new Rig()
  r.probeResult = { ok: false, code: 'HELPER_VERSION', reason: 'The mirror helper reports an unexpected version.' }
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  const m = entry(caps, 'mirror')
  assert.equal(m.state, 'unavailable')
  assert.equal(m.evidence, 'probed')
  assert.equal(m.reason, 'The mirror helper reports an unexpected version.')
  assert.equal(caps.helperVersion, null)
  assert.equal(caps.helperServerVerified, false)
})

for (const fault of ['reject', 'throw'] as const) {
  test(`live capabilities: refreshProbe ${fault} is swallowed and the previous result is used`, async () => {
    const r = new Rig()
    expectOk(await r.ctrl.capabilities(CTX))
    r.probeFault = fault
    r.probeResult = { ok: false, code: 'HELPER_MISSING', reason: 'never adopted' }
    const caps = expectOk(await r.ctrl.capabilities(CTX))
    assert.equal(entry(caps, 'mirror').state, 'experimental', 'previous good availability retained')
    assertNoEcho(caps)
  })
}

test('live capabilities: refresh rejection with a previously bad helper stays unavailable', async () => {
  const bad: HelperAvailability = { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper is not included in this build.' }
  const r = new Rig({ availability: bad })
  r.probeFault = 'reject'
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  assert.equal(entry(caps, 'mirror').state, 'unavailable')
})

test('live capabilities: unsupported options and controls keep their honest states', async () => {
  const r = new Rig()
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  for (const id of ['mirror.audio', 'mirror.clipboard', 'mirror.screenOff', 'mirror.alwaysOnTop', 'mirror.record'] as const) {
    assert.equal(entry(caps, id).state, 'unavailable', id)
    assert.equal(entry(caps, id).evidence, 'none', id)
  }
  for (const id of ['controls.media', 'controls.navigation', 'apps.launch'] as const) {
    assert.equal(entry(caps, id).state, 'unknown', id)
  }
})

test('live capabilities: the device is the identity read from the selected phone (not the session) and carries no serial', async () => {
  const r = new Rig()
  await r.startRunning()
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  const want: DeviceIdentity = { label: READ_IDENTITY.label, deviceKey: READ_IDENTITY.deviceKey, trust: READ_IDENTITY.trust }
  assert.deepEqual(caps.device, want)
  assert.ok(!JSON.stringify(caps).includes(SECRET_SERIAL))
})

test('live capabilities: a capabilities call does not disturb a running session', async () => {
  const r = new Rig()
  const { child } = await r.startRunning()
  await r.ctrl.capabilities(CTX)
  assert.equal(r.ctrl.status().state, 'running')
  assert.deepEqual(child.kills, [])
})

// ---------------------------------------------------------------------------------------------------------------
// buildDevPreviewCapabilities
// ---------------------------------------------------------------------------------------------------------------

const DEV: DeviceIdentity = { label: 'Pixel Test', deviceKey: KEY, trust: 'verified' }
const AVAIL_TABLE: { name: string; a: HelperAvailability }[] = [
  { name: 'ok', a: GOOD_HELPER },
  { name: 'ok with another version', a: { ok: true, helper: { clientPath: '/x/scrcpy', serverPath: '/x/server' }, version: '3.1.2' } },
  { name: 'missing', a: { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper is not included in this build.' } },
  { name: 'version mismatch', a: { ok: false, code: 'HELPER_VERSION', reason: 'The mirror helper does not match the version Droidwire was tested with.' } },
]

for (const row of AVAIL_TABLE) {
  for (const device of [null, DEV]) {
    test(`buildDevPreviewCapabilities: ${row.name}, device ${device ? 'set' : 'null'}: only the mirror entry differs from buildCapabilities`, () => {
      const base = buildCapabilities(row.a, device, 99)
      const dev = buildDevPreviewCapabilities(row.a, device, 99)
      assert.equal(dev.generatedAt, 99)
      assert.equal(dev.helperVersion, base.helperVersion)
      assert.equal(dev.helperServerVerified, base.helperServerVerified)
      assert.deepEqual(dev.device, base.device)
      assert.deepEqual(dev.capabilities.map(c => c.id), base.capabilities.map(c => c.id), 'same ids in the same order')
      for (const c of dev.capabilities) {
        if (c.id === 'mirror') continue
        assert.deepEqual(c, base.capabilities.find(b => b.id === c.id), c.id)
      }
    })
  }
}

test('buildDevPreviewCapabilities: helper ok gives experimental/assumed with a view-only reason', () => {
  const m = entry(buildDevPreviewCapabilities(GOOD_HELPER, null, 1), 'mirror')
  assert.equal(m.state, 'experimental')
  assert.equal(m.evidence, 'assumed')
  assert.ok(m.reason.length > 0)
  assert.ok(m.reason.includes('view-only'))
  assert.ok(!/record|saved|audio|clipboard/i.test(m.reason), `reason must not mention those words: ${m.reason}`)
})

test('buildDevPreviewCapabilities: helper not ok keeps the unavailable/probed entry with the availability reason', () => {
  for (const row of AVAIL_TABLE.filter(r => !r.a.ok)) {
    const m = entry(buildDevPreviewCapabilities(row.a, null, 1), 'mirror')
    assert.equal(m.state, 'unavailable')
    assert.equal(m.evidence, 'probed')
    assert.equal(m.reason, row.a.ok ? '' : row.a.reason)
    assert.deepEqual(m, entry(buildCapabilities(row.a, null, 1), 'mirror'))
  }
})

test('buildDevPreviewCapabilities: gated options stay unavailable/none and controls stay unknown', () => {
  const caps = buildDevPreviewCapabilities(GOOD_HELPER, DEV, 1)
  for (const id of ['mirror.audio', 'mirror.clipboard', 'mirror.screenOff', 'mirror.alwaysOnTop', 'mirror.record'] as const) {
    assert.equal(entry(caps, id).state, 'unavailable')
    assert.equal(entry(caps, id).evidence, 'none')
  }
  for (const id of ['controls.media', 'controls.navigation', 'apps.launch'] as const) {
    assert.equal(entry(caps, id).state, 'unknown')
  }
  assert.equal(caps.helperVersion, '3.0')
  assert.equal(caps.helperServerVerified, true)
  assert.deepEqual(caps.device, DEV)
})

test('buildDevPreviewCapabilities: pure, deterministic, and does not touch buildCapabilities', () => {
  const frozen = Object.freeze({ ...GOOD_HELPER })
  const before = JSON.stringify(buildCapabilities(GOOD_HELPER, null, 5))
  const a = buildDevPreviewCapabilities(frozen, DEV, 5)
  const b = buildDevPreviewCapabilities(frozen, DEV, 5)
  assert.deepEqual(a, b)
  assert.notEqual(a, b)
  assert.equal(JSON.stringify(buildCapabilities(GOOD_HELPER, null, 5)), before)
  assert.equal(entry(buildCapabilities(GOOD_HELPER, null, 5), 'mirror').state, 'unknown', 'production wording unchanged')
})

test('buildDevPreviewCapabilities: the device object is passed through, not echoed into reasons', () => {
  const caps = buildDevPreviewCapabilities(GOOD_HELPER, DEV, 1)
  assert.ok(!caps.capabilities.some(c => c.reason.includes(KEY) || c.reason.includes('Pixel')))
})

// ---------------------------------------------------------------------------------------------------------------
// Mode selection (decideSupervisorMode is existing code; the glue maps its result structurally)
// ---------------------------------------------------------------------------------------------------------------

test('mode selection: packaged builds refuse the flag, an unset flag is direct, malformed values are refused', () => {
  const fs = validFs()
  const env = { [SUP_DEV_FLAG_ENV]: '1', [SUP_DEV_PATH_ENV]: GOOD_PATH }
  assert.equal(decideSupervisorMode({ packaged: true, env, fs }).mode, 'refused')
  assert.equal(decideSupervisorMode({ packaged: true, env: {}, fs }).mode, 'direct')
  assert.equal(decideSupervisorMode({ packaged: false, env: {}, fs }).mode, 'direct')
  for (const v of ['0', 'true', '', ' 1', '1 ', 'yes']) {
    assert.equal(decideSupervisorMode({ packaged: false, env: { ...env, [SUP_DEV_FLAG_ENV]: v }, fs }).mode, 'refused', JSON.stringify(v))
  }
  assert.equal(decideSupervisorMode({ packaged: false, env: { [SUP_DEV_FLAG_ENV]: '1' }, fs }).mode, 'refused')
  assert.equal(decideSupervisorMode({ packaged: false, env, fs }).mode, 'supervisor')
})
