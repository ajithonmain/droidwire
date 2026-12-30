// Wave 51: session-bound Back/Home/Recents for the running interactive mirror. Fakes only: no electron, adb, phone or process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { DeviceIdentity, MirrorNavAction, MirrorSessionStatus } from '@droidwire/shared'
import { createMirrorController, parseNavAction } from '../src/main/lib/mirror-ipc.ts'
import type { LiveMirrorParts } from '../src/main/lib/mirror-ipc.ts'
import { createMirrorContract } from '../src/main/lib/mirror-contract.ts'
import { sendPhoneAction } from '../src/main/lib/phone-actions.ts'

const SERIAL = 'ZZSERIAL1234567890'
const KEY = 'k'.repeat(16)
const DEV: DeviceIdentity = { label: 'Pixel Test', deviceKey: KEY, trust: 'verified' }
const SID = 'm_abcDEF123456'

function statusOf(over: Partial<MirrorSessionStatus> = {}): MirrorSessionStatus {
  return { generation: 5, sessionId: SID, state: 'running', device: DEV, error: null, reason: null, startedAt: 1, stopOutcome: null, ...over }
}

function rig(o: { status?: Partial<MirrorSessionStatus>; interactive?: boolean | undefined; identity?: () => Promise<DeviceIdentity>; sendKey?: LiveMirrorParts['sendKey'] | null; noBound?: boolean; afterIdentity?: () => void } = {}) {
  const calls: Array<[string, MirrorNavAction]> = []
  let reads = 0
  let current = statusOf(o.status)
  const live: LiveMirrorParts = {
    manager: {
      status: () => ({ ...current }),
      ...(o.noBound ? {} : { boundSerial: (id: unknown) => (id === current.sessionId ? SERIAL : null) }),
    } as never,
    refreshProbe: async () => undefined, availability: () => ({ ok: false, code: 'HELPER_MISSING', reason: 'x' }) as never,
    listDevices: async () => [], interactive: o.interactive === undefined ? true : o.interactive,
    readIdentity: async () => { reads++; const r = await (o.identity ? o.identity() : Promise.resolve(DEV)); o.afterIdentity?.(); return r },
    ...(o.sendKey === null ? {} : { sendKey: o.sendKey ?? (async (s: string, a: MirrorNavAction) => { calls.push([s, a]) }) }),
  }
  const c = createMirrorController({ stub: createMirrorContract(() => undefined), live, now: () => 1 })
  return { c, calls, reads: () => reads, set: (p: Partial<MirrorSessionStatus>) => { current = { ...current, ...p } } }
}
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error!.code)
const noLeak = (r: { ok: boolean; error?: { message: string } }) => { if (!r.ok) { assert.ok(!r.error!.message.includes(SERIAL)); assert.ok(!r.error!.message.includes(KEY)) } }

for (const action of ['back', 'home', 'recents'] as const) {
  test(`nav ${action}: running interactive session sends exactly that action to the bound serial and acknowledges it`, async () => {
    const t = rig(); const r = await t.c.nav(SID, action)
    assert.deepEqual(r, { ok: true, value: { action } })
    assert.deepEqual(t.calls, [[SERIAL, action]])
    assert.equal(t.reads(), 1)
  })
}

test('nav: invalid session ids and actions are refused before any read or key', async () => {
  const bad: unknown[] = [undefined, null, '', 5, {}, [], 'x'.repeat(200), 'a/b', '../x']
  for (const id of bad) { const t = rig(); const r = await t.c.nav(id, 'home'); assert.equal(code(r), 'INVALID_REQUEST', String(id)); assert.equal(t.calls.length + t.reads(), 0) }
  for (const a of [undefined, null, '', 'menu', 'power', 'volumeUp', 'wake', 'sleep', 'overview', 'BACK', 'back ', 'input keyevent 26', 5, {}, ['back']]) {
    const t = rig(); const r = await t.c.nav(SID, a); assert.equal(code(r), 'INVALID_REQUEST', String(a)); assert.equal(t.calls.length + t.reads(), 0)
  }
})

test('parseNavAction accepts exactly back, home, recents', () => {
  for (const a of ['back', 'home', 'recents']) assert.equal(parseNavAction(a), a)
  for (const a of ['overview', 'menu', 'power', 'Back', '', null, undefined, 3]) assert.equal(parseNavAction(a), null)
})

test('nav: refused when the preview is not interactive, has no key sender, or the manager cannot name the serial', async () => {
  for (const t of [rig({ interactive: false }), rig({ interactive: undefined as never, sendKey: null }), rig({ sendKey: null }), rig({ noBound: true })]) {
    if (t.reads() !== 0) assert.fail('read before refusal')
    const r = await t.c.nav(SID, 'home'); assert.equal(code(r), 'UNIMPLEMENTED'); assert.equal(t.calls.length, 0); assert.equal(t.reads(), 0)
  }
})

test('nav: the stub controller refuses', async () => {
  const c = createMirrorController({ stub: createMirrorContract(() => undefined), live: null, now: () => 1 })
  assert.equal(code(await c.nav(SID, 'home')), 'UNIMPLEMENTED')
})

test('nav: only a running session with the same id is accepted', async () => {
  for (const state of ['starting', 'stopping', 'idle', 'failed', 'unavailable'] as const) {
    const t = rig({ status: { state } }); assert.equal(code(await t.c.nav(SID, 'home')), 'NOT_FOUND', state); assert.equal(t.calls.length + t.reads(), 0)
  }
  const t = rig(); assert.equal(code(await t.c.nav('m_otherSession1', 'home')), 'NOT_FOUND'); assert.equal(t.calls.length + t.reads(), 0)
  const n = rig({ status: { device: null } }); assert.equal(code(await n.c.nav(SID, 'home')), 'NOT_FOUND')
})

test('nav: identity must still match the bound phone; unreadable and unverified phones are refused', async () => {
  const changed = rig({ identity: async () => ({ ...DEV, deviceKey: 'z'.repeat(16) }) })
  const r1 = await changed.c.nav(SID, 'back'); assert.equal(code(r1), 'DEVICE_IDENTITY_CHANGED'); assert.equal(changed.calls.length, 0); noLeak(r1)
  const nullKey = rig({ identity: async () => ({ ...DEV, deviceKey: null }) })
  assert.equal(code(await nullKey.c.nav(SID, 'back')), 'DEVICE_IDENTITY_CHANGED'); assert.equal(nullKey.calls.length, 0)
  const gone = rig({ identity: async () => { throw new Error(`adb failed for ${SERIAL}`) } })
  const r2 = await gone.c.nav(SID, 'back'); assert.equal(code(r2), 'DEVICE_DISCONNECTED'); assert.equal(gone.calls.length, 0); noLeak(r2)
  const unverified = rig({ status: { device: { ...DEV, deviceKey: null } } })
  assert.equal(code(await unverified.c.nav(SID, 'back')), 'IDENTITY_UNVERIFIED'); assert.equal(unverified.calls.length, 0)
})

test('nav: a session that stops while the identity is being read gets no key', async () => {
  let t!: ReturnType<typeof rig>
  t = rig({ afterIdentity: () => t.set({ state: 'stopping' }) })
  assert.equal(code(await t.c.nav(SID, 'home')), 'NOT_FOUND'); assert.equal(t.calls.length, 0)
  let u!: ReturnType<typeof rig>
  u = rig({ afterIdentity: () => u.set({ sessionId: 'm_nextSession12' }) })
  assert.equal(code(await u.c.nav(SID, 'home')), 'NOT_FOUND'); assert.equal(u.calls.length, 0)
})

test('nav: a key sender failure becomes a safe REFUSED_BY_ANDROID without serial or raw text', async () => {
  const t = rig({ sendKey: async () => { throw new Error(`Exception on ${SERIAL}: injectEvents`) } })
  const r = await t.c.nav(SID, 'home'); assert.equal(code(r), 'REFUSED_BY_ANDROID'); noLeak(r)
  if (!r.ok) assert.doesNotMatch(r.error.message, /Exception|inject/i)
})

test('nav: after shutdown the controller refuses with BUSY and sends nothing', async () => {
  const shutdownLive = createMirrorController({
    stub: createMirrorContract(() => undefined),
    live: { manager: { status: () => statusOf(), boundSerial: () => SERIAL, shutdown: async () => undefined } as never, refreshProbe: async () => undefined, availability: () => ({ ok: false }) as never, listDevices: async () => [], readIdentity: async () => DEV, interactive: true, sendKey: async () => assert.fail('sent after shutdown') },
    now: () => 1,
  })
  await shutdownLive.shutdown()
  assert.equal(code(await shutdownLive.nav(SID, 'home')), 'BUSY')
})

// ---- the fixed key table behind the action names ----
test('the action names map to BACK 4, HOME 3 and APP_SWITCH 187 and run only `input keyevent <n>`', async () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/ipc/mirror.ts'), 'utf8')
  assert.match(src, /NAV_KEY: Record<MirrorNavAction, PhoneAction> = \{ back: 'back', home: 'home', recents: 'overview' \}/)
  const seen: string[] = []
  for (const a of ['back', 'home', 'overview'] as const) await sendPhoneAction(a, { transport: 'adb', serial: SERIAL }, async (_s, cmd) => { seen.push(cmd); return '' })
  assert.deepEqual(seen, ['input keyevent 4', 'input keyevent 3', 'input keyevent 187'])
})

// ---- structural: surface and UI ----
const read = (p: string): string => fs.readFileSync(path.resolve(import.meta.dirname, '..', p), 'utf8')

test('surface: one new channel, one preload method, session-bound handler, no arbitrary key or shell parameter', () => {
  assert.match(read('src/main/ipc/mirror.ts'), /handle\('mirror:nav', \(_e, sessionId, action\) => controller\.nav\(sessionId, action\)\)/)
  assert.match(read('src/preload/index.ts'), /mirrorNav: \(sessionId, action\) => invoke\('mirror:nav', sessionId, action\)/)
  assert.match(read('../shared/api.ts'), /mirrorNav\(sessionId: string, action: MirrorNavAction\)/)
  assert.match(read('../shared/types.ts'), /export type MirrorNavAction = 'back' \| 'home' \| 'recents'/)
  assert.match(read('src/main/mirror-session.ts'), /boundSerial\(sessionId: unknown\): string \| null/)
  assert.doesNotMatch(read('src/main/ipc/mirror.ts'), /keycode|keyevent|execFile|spawn\(/i)
  assert.match(read('src/main/ipc/mirror.ts'), /sendKey: interactive \?/)
})

test('MirrorNavBar: exactly Back, Home, Recents with accessible names, SVG icons, session-bound call, and an honest location note', () => {
  const src = read('src/renderer/components/MirrorNavBar.tsx')
  for (const l of ["label: 'Back'", "label: 'Home'", "label: 'Recents'"]) assert.ok(src.includes(l), l)
  assert.equal((src.match(/action: '/g) ?? []).length, 3)
  assert.match(src, /role="toolbar" aria-label="Phone navigation"/)
  assert.match(src, /aria-label=\{item\.label\}/)
  assert.match(src, /window\.droidwire\.mirrorNav\(sessionId, action\)/)
  assert.match(src, /in Droidwire, not in the mirror window/)
  assert.match(src, /role="alert"/)
  assert.doesNotMatch(src, /phoneAction|launchApp|power|volume|keyevent|<img|lucide|fontawesome/i)
})

test('MirrorPanel: the bar renders only for a running, interactive session with a session id and a matching phone', () => {
  const src = read('src/renderer/components/MirrorPanel.tsx')
  assert.match(src, /state === 'running' && isInteractivePreview && status\?\.sessionId && !isAnotherDeviceActive && !isUnknownSessionDevice/)
  assert.match(src, /<MirrorNavBar sessionId=\{status\.sessionId\} \/>/)
})
