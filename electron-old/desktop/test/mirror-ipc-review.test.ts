// Wave 19 addendum A regression tests: capabilities read the selected phone's identity, start counts only rows in
// state `device`, and refused starts make zero manager calls and settle promptly. Uses the mirror-ipc rig; no electron,
// adb, process or network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Capability, CapabilityId, CapabilitySnapshot, DeviceIdentity, PhoneResult } from '@droidwire/shared'
import { DEFAULT_IDENTITY, DEFAULT_OPTIONS, expectErr, expectOk, flush, track } from './mirror-harness.ts'
import { READ_IDENTITY, Rig, SECRET, SECRET_KEY, SECRET_PATH, SECRET_SERIAL, deferred } from './fixtures/mirror-ipc-rig.ts'
import type { DeviceRow } from './fixtures/mirror-ipc-rig.ts'

const KEY = DEFAULT_IDENTITY.deviceKey as string
const CTX = { transport: 'adb', serial: SECRET_SERIAL }
const OTHER_SERIAL = `ser-${SECRET}-9999`
const OTHER_CTX = { transport: 'adb', serial: OTHER_SERIAL }
const OTHER_IDENTITY: DeviceIdentity = { label: 'Galaxy Other', deviceKey: 'f0e1d2c3'.repeat(4), trust: 'verified' }

const DISCONNECTED = 'The selected phone is not connected.'
const UNREADABLE = 'The selected phone could not be read.'
const AMBIGUOUS = 'More than one phone is connected. The development mirror preview supports one phone at a time; disconnect the others.'

function errorOf<T>(r: PhoneResult<T>): { code: string; message: string } {
  assert.equal(r.ok, false, 'expected a failure result')
  if (r.ok) throw new Error('unreachable')
  return r.error
}

function entry(caps: CapabilitySnapshot, id: CapabilityId): Capability {
  const e = caps.capabilities.find(c => c.id === id)
  assert.ok(e, `capability ${id} present`)
  return e
}

function assertNoEcho(value: unknown): void {
  const text = JSON.stringify(value)
  for (const needle of [SECRET, SECRET_SERIAL, OTHER_SERIAL, SECRET_KEY, SECRET_PATH]) {
    assert.ok(!text.includes(needle), `result must not echo ${needle}: ${text}`)
  }
}

/** Runs a controller call and requires it to settle after microtasks alone (no timers advanced, no timeout reliance). */
async function settlePromptly<T>(p: Promise<T>, what: string): Promise<T> {
  const t = track(p)
  await flush()
  assert.ok(t.settled, `${what} must settle promptly without any timer`)
  assert.ok(t.ok, `${what} must not reject`)
  return t.value as T
}

/** A refused start: zero manager calls, zero spawns, zero manager identity lookups, and a prompt typed result. */
async function assertRefusedStart(r: Rig, ctx: unknown, key: string | null, code: string, message?: string): Promise<void> {
  const got = await settlePromptly(r.ctrl.start({ ...DEFAULT_OPTIONS }, ctx, key), 'refused start')
  const err = errorOf(got)
  assert.equal(err.code, code)
  if (message !== undefined) assert.equal(err.message, message)
  assert.equal(r.spy.count('start'), 0, 'manager.start must not be called')
  assert.deepEqual(r.spy.startRequests, [])
  assert.equal(r.h.spawnCalls.length, 0, 'nothing spawned')
  assert.equal(r.h.identityCalls.length, 0, 'manager identity preflight not reached')
  assertNoEcho(got)
}

// ---------------------------------------------------------------------------------------------------------------
// capabilities: the selected phone's identity
// ---------------------------------------------------------------------------------------------------------------

test('capabilities on a fresh app (no session) carry the selected phone verified non-null key', async () => {
  const r = new Rig()
  assert.equal(r.ctrl.status().state, 'idle')
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  assert.deepEqual(caps.device, READ_IDENTITY)
  assert.equal(caps.device?.trust, 'verified')
  assert.ok(caps.device?.deviceKey !== null && /^[0-9a-f]{32}$/.test(caps.device?.deviceKey ?? ''), '32-hex key')
  assert.deepEqual(r.identityReads, [SECRET_SERIAL])
  assert.equal(r.spy.count('start'), 0)
  assert.equal(r.h.spawnCalls.length, 0)
  assert.equal(entry(caps, 'mirror').state, 'experimental')
  assertNoEcho(caps)
})

test('capabilities: call order is probe, list, identity', async () => {
  const r = new Rig()
  expectOk(await r.ctrl.capabilities(CTX))
  assert.deepEqual(r.order, ['probe', 'list', 'identity'])
})

test('capabilities: a running session on phone A never leaks into the snapshot for phone B', async () => {
  const r = new Rig({ devices: [{ serial: SECRET_SERIAL, state: 'device' }] })
  r.identities.set(SECRET_SERIAL, READ_IDENTITY)
  r.identities.set(OTHER_SERIAL, OTHER_IDENTITY)
  await r.startRunning()
  assert.equal(r.ctrl.status().state, 'running')
  // Phone A has gone from the adb list; only B is ready, so capabilities for B are not ambiguous.
  r.devices = [{ serial: OTHER_SERIAL, state: 'device' }]
  const caps = expectOk(await r.ctrl.capabilities(OTHER_CTX))
  assert.deepEqual(caps.device, OTHER_IDENTITY)
  assert.notEqual(caps.device?.deviceKey, DEFAULT_IDENTITY.deviceKey, 'session identity not reused')
  assert.notEqual(caps.device?.label, DEFAULT_IDENTITY.label)
  assert.equal(r.identityReads[r.identityReads.length - 1], OTHER_SERIAL)
  assert.equal(r.ctrl.status().state, 'running', 'running session undisturbed')
  assertNoEcho(caps)
})

test('capabilities: running session on A, B and A both ready, device is still B and mirror is unavailable', async () => {
  const r = new Rig()
  r.identities.set(OTHER_SERIAL, OTHER_IDENTITY)
  await r.startRunning()
  r.devices = [{ serial: SECRET_SERIAL, state: 'device' }, { serial: OTHER_SERIAL, state: 'device' }]
  const caps = expectOk(await r.ctrl.capabilities(OTHER_CTX))
  assert.deepEqual(caps.device, OTHER_IDENTITY)
  const m = entry(caps, 'mirror')
  assert.equal(m.state, 'unavailable')
  assert.equal(m.reason, AMBIGUOUS)
  assertNoEcho(caps)
})

test('capabilities: an unverified identity passes through with a null key', async () => {
  const unverified: DeviceIdentity = { label: 'Wi-Fi Phone', deviceKey: null, trust: 'unverified' }
  const r = new Rig({ identity: unverified })
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  assert.deepEqual(caps.device, unverified)
  assert.equal(caps.device?.deviceKey, null)
  assert.equal(caps.device?.trust, 'unverified')
  assertNoEcho(caps)
})

test('capabilities: the snapshot device is a copy of the identity fields, not the fake object', async () => {
  const r = new Rig()
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  assert.deepEqual(Object.keys(caps.device ?? {}).sort(), ['deviceKey', 'label', 'trust'])
})

for (const fault of ['reject', 'throw'] as const) {
  test(`capabilities: readIdentity ${fault} is DEVICE_DISCONNECTED with the could-not-be-read message, no echo`, async () => {
    const r = new Rig()
    r.identityFault = fault
    const got = await settlePromptly(r.ctrl.capabilities(CTX), 'capabilities')
    const err = errorOf(got)
    assert.equal(err.code, 'DEVICE_DISCONNECTED')
    assert.equal(err.message, UNREADABLE)
    assert.equal(r.identityReads.length, 1)
    assert.equal(r.spy.count('start'), 0)
    assertNoEcho(got)
  })
}

test('capabilities: listDevices rejection is DEVICE_DISCONNECTED and identity is never read', async () => {
  for (const fault of ['reject', 'throw'] as const) {
    const r = new Rig()
    r.listFault = fault
    const got = await settlePromptly(r.ctrl.capabilities(CTX), 'capabilities')
    assert.equal(errorOf(got).code, 'DEVICE_DISCONNECTED')
    assert.equal(errorOf(got).message, DISCONNECTED)
    assert.deepEqual(r.identityReads, [])
    assertNoEcho(got)
  }
})

const NOT_READY: DeviceRow[][] = [
  [],
  [{ serial: 'someone-else', state: 'device' }],
  [{ serial: SECRET_SERIAL, state: 'unauthorized' }],
  [{ serial: SECRET_SERIAL, state: 'offline' }],
  [{ serial: SECRET_SERIAL, state: 'recovery' }],
  [{ serial: SECRET_SERIAL, state: 'no permissions' }],
]
for (const rows of NOT_READY) {
  const label = rows.length === 0 ? 'absent from an empty list' : `${rows[0].serial === SECRET_SERIAL ? 'selected' : 'other'} phone state ${rows[0].state}`
  test(`capabilities: ${label} is DEVICE_DISCONNECTED and identity is never read`, async () => {
    const r = new Rig({ devices: rows })
    const got = await settlePromptly(r.ctrl.capabilities(CTX), 'capabilities')
    assert.equal(errorOf(got).code, 'DEVICE_DISCONNECTED')
    assert.equal(errorOf(got).message, DISCONNECTED)
    assert.deepEqual(r.identityReads, [], 'no identity read for a phone that is not ready')
    assert.equal(r.spy.count('start'), 0)
    assertNoEcho(got)
  })
}

test('capabilities: two ready rows make the mirror entry unavailable/probed with the ambiguity reason, others unchanged', async () => {
  const solo = new Rig()
  const base = expectOk(await solo.ctrl.capabilities(CTX))
  const r = new Rig({ devices: [{ serial: SECRET_SERIAL, state: 'device' }, { serial: OTHER_SERIAL, state: 'device' }] })
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  const m = entry(caps, 'mirror')
  assert.equal(m.state, 'unavailable')
  assert.equal(m.evidence, 'probed')
  assert.equal(m.reason, AMBIGUOUS)
  assert.deepEqual(caps.device, READ_IDENTITY, 'device still the selected phone')
  for (const c of caps.capabilities) {
    if (c.id !== 'mirror') assert.deepEqual(c, entry(base, c.id), c.id)
  }
  assert.equal(caps.helperVersion, base.helperVersion)
  assert.equal(caps.helperServerVerified, base.helperServerVerified)
  assertNoEcho(caps)
})

test('capabilities: one ready phone plus unauthorized and offline rows is not ambiguous', async () => {
  const r = new Rig({ devices: [{ serial: 'u', state: 'unauthorized' }, { serial: SECRET_SERIAL, state: 'device' }, { serial: 'o', state: 'offline' }] })
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  assert.equal(entry(caps, 'mirror').state, 'experimental')
  assert.deepEqual(caps.device, READ_IDENTITY)
})

test('capabilities: invalid and non-adb contexts do nothing (no probe, list or identity read)', async () => {
  const r = new Rig()
  expectErr(await r.ctrl.capabilities({ transport: 'adb', serial: '' }), 'INVALID_REQUEST')
  expectErr(await r.ctrl.capabilities(null), 'NO_DEVICE')
  expectErr(await r.ctrl.capabilities({ transport: 'mtp', serial: 'a' }), 'NO_DEVICE')
  assert.equal(r.effectCount(), 0)
})

// ---------------------------------------------------------------------------------------------------------------
// start: only rows in state `device` count
// ---------------------------------------------------------------------------------------------------------------

const BAD_STATES = ['unauthorized', 'offline', 'recovery', 'sideload', 'no permissions', 'bootloader', 'host', 'authorizing', 'connecting', 'DEVICE', 'device ', '']
for (const state of BAD_STATES) {
  test(`start: selected phone in state ${JSON.stringify(state)} is DEVICE_DISCONNECTED with zero manager calls`, async () => {
    const r = new Rig({ devices: [{ serial: SECRET_SERIAL, state }] })
    await assertRefusedStart(r, CTX, KEY, 'DEVICE_DISCONNECTED', DISCONNECTED)
    assert.equal(r.probeCalls, 1)
    assert.equal(r.listCalls, 1)
    assert.deepEqual(r.identityReads, [], 'start never reads identity itself')
  })
}

test('start: selected phone absent (empty list, or only other phones) is DEVICE_DISCONNECTED with zero manager calls', async () => {
  for (const rows of [[], [{ serial: 'other', state: 'device' }]]) {
    const r = new Rig({ devices: rows })
    await assertRefusedStart(r, CTX, KEY, 'DEVICE_DISCONNECTED', DISCONNECTED)
  }
})

test('start: listDevices rejection is DEVICE_DISCONNECTED with zero manager calls', async () => {
  for (const fault of ['reject', 'throw'] as const) {
    const r = new Rig()
    r.listFault = fault
    await assertRefusedStart(r, CTX, KEY, 'DEVICE_DISCONNECTED', DISCONNECTED)
  }
})

test('start: two ready rows are IDENTITY_UNVERIFIED with the ambiguity message, even when the selected phone is among them', async () => {
  const rows: DeviceRow[][] = [
    [{ serial: SECRET_SERIAL, state: 'device' }, { serial: OTHER_SERIAL, state: 'device' }],
    [{ serial: OTHER_SERIAL, state: 'device' }, { serial: SECRET_SERIAL, state: 'device' }],
    [{ serial: SECRET_SERIAL, state: 'device' }, { serial: OTHER_SERIAL, state: 'device' }, { serial: 'x', state: 'unauthorized' }],
  ]
  for (const devices of rows) {
    const r = new Rig({ devices })
    await assertRefusedStart(r, CTX, KEY, 'IDENTITY_UNVERIFIED', AMBIGUOUS)
  }
})

test('start: selected phone not ready while another is ready is DEVICE_DISCONNECTED, not ambiguity', async () => {
  const r = new Rig({ devices: [{ serial: SECRET_SERIAL, state: 'unauthorized' }, { serial: OTHER_SERIAL, state: 'device' }] })
  await assertRefusedStart(r, CTX, KEY, 'DEVICE_DISCONNECTED', DISCONNECTED)
})

test('start: one ready selected phone plus extra unauthorized and offline rows still starts', async () => {
  const r = new Rig({ devices: [{ serial: 'u', state: 'unauthorized' }, { serial: SECRET_SERIAL, state: 'device' }, { serial: 'o', state: 'offline' }, { serial: 'r', state: 'recovery' }] })
  const { result } = await r.startToPreflight()
  assert.equal(r.spy.count('start'), 1, 'manager reached exactly once')
  assert.equal(r.spy.startRequests[0]?.serial, SECRET_SERIAL)
  assert.equal(r.spy.startRequests[0]?.expectedDeviceKey, KEY)
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  r.h.lastChild.out('INFO: 59 fps\n')
  const got = await settlePromptly(result, 'start')
  expectOk(got)
  assert.equal(r.ctrl.status().state, 'running')
})

test('start: a null expected key is refused before any probe, list or manager call', async () => {
  const r = new Rig()
  const got = await settlePromptly(r.ctrl.start({ ...DEFAULT_OPTIONS }, CTX, null), 'start')
  assert.equal(errorOf(got).code, 'IDENTITY_UNVERIFIED')
  assert.equal(r.effectCount(), 0)
  assert.equal(r.spy.calls.filter(c => c === 'start').length, 0)
})

test('start: refusals made before the manager step never touch it, across the whole refusal set', async () => {
  const cases: { rig: Rig; ctx: unknown; key: string | null }[] = [
    { rig: new Rig({ devices: [] }), ctx: CTX, key: KEY },
    { rig: new Rig({ devices: [{ serial: SECRET_SERIAL, state: 'offline' }] }), ctx: CTX, key: KEY },
    { rig: new Rig({ devices: [{ serial: SECRET_SERIAL, state: 'device' }, { serial: OTHER_SERIAL, state: 'device' }] }), ctx: CTX, key: KEY },
    { rig: new Rig(), ctx: CTX, key: null },
    { rig: new Rig(), ctx: { transport: 'mtp', serial: SECRET_SERIAL }, key: KEY },
  ]
  for (const c of cases) {
    const got = await settlePromptly(c.rig.ctrl.start({ ...DEFAULT_OPTIONS }, c.ctx, c.key), 'refused start')
    assert.equal(got.ok, false)
    assert.equal(c.rig.spy.count('start'), 0)
    assert.equal(c.rig.spy.calls.includes('start'), false)
    assert.equal(c.rig.h.spawnCalls.length, 0)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// A probe hang is not required to refuse
// ---------------------------------------------------------------------------------------------------------------

test('probe hang: refusals decided before the probe settle promptly even while the probe is hung', async () => {
  const r = new Rig()
  r.probeGate = deferred<void>()
  // Hang a first start in its probe wait, then show that pre-probe refusals do not depend on it.
  const hung = track(r.ctrl.start({ ...DEFAULT_OPTIONS }, CTX, KEY))
  await flush()
  assert.equal(hung.settled, false, 'the probe is hung')
  const probesBefore = r.probeCalls
  const nullKey = await settlePromptly(r.ctrl.start({ ...DEFAULT_OPTIONS }, CTX, null), 'null-key start')
  assert.equal(errorOf(nullKey).code, 'IDENTITY_UNVERIFIED')
  const malformed = await settlePromptly(r.ctrl.start('bad', CTX, KEY), 'malformed start')
  assert.equal(errorOf(malformed).code, 'INVALID_REQUEST')
  const mtp = await settlePromptly(r.ctrl.start({ ...DEFAULT_OPTIONS }, { transport: 'mtp', serial: 'a' }, KEY), 'mtp start')
  assert.equal(errorOf(mtp).code, 'NO_DEVICE')
  assert.equal(r.probeCalls, probesBefore, 'refused starts did not touch the probe')
  assert.equal(r.spy.count('start'), 0)
  // Releasing the probe lets the hung start finish its normal path.
  r.probeGate.resolve()
  await flush()
  assert.equal(r.spy.count('start'), 1)
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  r.h.lastChild.out('INFO: 59 fps\n')
  await flush()
  assert.ok(hung.settled && hung.ok, 'the formerly hung start completes once released')
  expectOk(hung.value as PhoneResult<unknown>)
})

test('probe hang: a hung probe leaves the start pending (neither refused nor started) until released', async () => {
  const r = new Rig()
  r.probeGate = deferred<void>()
  const t = track(r.ctrl.start({ ...DEFAULT_OPTIONS }, CTX, KEY))
  await flush()
  assert.equal(t.settled, false, 'the start waits for the probe; it is not refused')
  assert.equal(r.spy.count('start'), 0)
  assert.equal(r.listCalls, 0, 'devices not listed before the probe returns')
  r.probeGate.resolve()
  await flush()
  assert.equal(r.listCalls, 1)
  assert.equal(r.spy.count('start'), 1)
  r.h.resolveIdentity()
  await flush()
  r.h.lastChild.emitSpawn()
  r.h.lastChild.out('INFO: 59 fps\n')
  await flush()
  assert.ok(t.settled && t.ok)
})

test('probe hang: capabilities on a hung probe also does not refuse', async () => {
  const r = new Rig()
  r.probeGate = deferred<void>()
  const t = track(r.ctrl.capabilities(CTX))
  await flush()
  assert.equal(t.settled, false)
  assert.equal(r.listCalls, 0)
  r.probeGate.resolve()
  await flush()
  assert.ok(t.settled && t.ok)
  assert.equal((t.value as PhoneResult<CapabilitySnapshot>).ok, true)
})

// ---------------------------------------------------------------------------------------------------------------
// No echo of secret serial or key in any message
// ---------------------------------------------------------------------------------------------------------------

test('no result message or reason echoes the secret serial, key, path or thrown error text', async () => {
  const secretIdentity: DeviceIdentity = { label: 'Pixel 8', deviceKey: SECRET_KEY, trust: 'verified' }
  const results: unknown[] = []

  // [mutator, whether start refuses before the manager step (identity faults only affect capabilities)]
  const faults: Array<[(r: Rig) => void, boolean]> = [
    [r => { r.devices = [] }, true],
    [r => { r.devices = [{ serial: SECRET_SERIAL, state: 'unauthorized' }] }, true],
    [r => { r.devices = [{ serial: SECRET_SERIAL, state: 'device' }, { serial: OTHER_SERIAL, state: 'device' }] }, true],
    [r => { r.listFault = 'reject' }, true],
    [r => { r.identityFault = 'reject' }, false],
    [r => { r.identityFault = 'throw' }, false],
    [r => { r.probeFault = 'reject' }, true],
  ]
  for (const [apply, startRefuses] of faults) {
    const r = new Rig()
    apply(r)
    if (startRefuses) {
      const got = await settlePromptly(r.ctrl.start({ ...DEFAULT_OPTIONS }, CTX, KEY), 'start')
      assert.equal(got.ok, false)
      assert.equal(r.spy.count('start'), 0)
      results.push(got)
    }
    const caps = await settlePromptly(r.ctrl.capabilities(CTX), 'capabilities')
    if (caps.ok) {
      // The identity key is the device key by design; only messages and reasons are checked here.
      results.push(caps.value.capabilities.map(c => c.reason))
    } else {
      results.push(caps)
    }
  }
  for (const x of results) assertNoEcho(x)

  // The device key legitimately appears in caps.device; messages and reasons must not carry it or the serial.
  const r = new Rig({ identity: secretIdentity })
  const caps = expectOk(await r.ctrl.capabilities(CTX))
  assert.equal(caps.device?.deviceKey, SECRET_KEY)
  const reasons = JSON.stringify(caps.capabilities.map(c => c.reason))
  assert.ok(!reasons.includes(SECRET_KEY))
  assert.ok(!reasons.includes(SECRET_SERIAL))
  assert.ok(!JSON.stringify({ ...caps, device: null }).includes(SECRET_SERIAL))
})
