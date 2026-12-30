import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorSessionStatus } from '@droidwire/shared'
import { createMirrorContract, parseSessionId, parseStartRequest } from '../src/main/lib/mirror-contract.ts'
import { acceptStatus, watchMirrorStatus } from '../src/renderer/lib/mirrorStatus.ts'

const ctx = { transport: 'adb', serial: 'SECRET_SERIAL_123' }
const options = { quality: 'balanced', audio: false, clipboard: false, screenOff: false, alwaysOnTop: false, record: false }

function status(generation: number, state: MirrorSessionStatus['state'] = 'idle'): MirrorSessionStatus {
  return { generation, sessionId: null, state, device: null, error: null, reason: null, startedAt: null }
}

test('start validates before any effect and never echoes the payload', () => {
  const bad: [unknown, unknown, unknown][] = [
    [null, ctx, undefined], [undefined, ctx, undefined], ['x', ctx, undefined], [[], ctx, undefined],
    [{ ...options, quality: 'ultra' }, ctx, undefined], [{ ...options, audio: 'yes' }, ctx, undefined],
    [{ ...options, record: undefined }, ctx, undefined],
    [options, { transport: 'adb', serial: '' }, undefined], [options, { transport: 'adb', serial: 'a\0b' }, undefined],
    [options, { transport: 'ssh', serial: 'SECRET_SERIAL_123' }, undefined], [options, 'SECRET_SERIAL_123', undefined],
    [options, ctx, 42], [options, ctx, '../etc'], [options, ctx, 'x'.repeat(65)], [options, ctx, { id: 'a' }],
    [options, ctx, 'A'.repeat(32)], [options, ctx, 'a'.repeat(31)], [options, ctx, 'ABC123.x-y'],
  ]
  for (const [o, c, h] of bad) {
    const r = parseStartRequest(o, c, h)
    assert.equal(r.ok, false)
    if (!r.ok) {
      assert.equal(r.error.code, 'INVALID_REQUEST')
      assert.ok(!JSON.stringify(r).includes('SECRET_SERIAL_123'), 'payload must not be echoed')
    }
  }
})

test('missing or MTP context is NO_DEVICE, not an invalid payload', () => {
  for (const c of [undefined, null, { transport: 'mtp', serial: 'M1' }]) {
    const r = parseStartRequest(options, c, undefined)
    assert.deepEqual(r.ok ? null : r.error.code, 'NO_DEVICE')
  }
})

test('a valid start request is typed and the stub answers UNIMPLEMENTED with no effect', () => {
  const parsed = parseStartRequest(options, ctx, 'abcdef0123456789abcdef0123456789')
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.value.expectedDeviceKey, 'abcdef0123456789abcdef0123456789')
  const published: MirrorSessionStatus[] = []
  const c = createMirrorContract(s => published.push(s))
  const before = c.status()
  const r = c.start(options, ctx, undefined)
  assert.equal(r.ok, false)
  assert.deepEqual(r.ok ? null : r.error.code, 'UNIMPLEMENTED')
  assert.deepEqual(c.status(), before, 'a refused start changes nothing')
  assert.equal(published.length, 0)
  assert.equal(c.status().state, 'unavailable')
  assert.equal(c.status().sessionId, null)
})

test('stop with a missing, malformed or mismatched session id signals nothing and returns current status', () => {
  const c = createMirrorContract(() => {})
  const before = c.status()
  for (const id of [undefined, null, '', 42, {}, '../x', 'a b', 'x'.repeat(65), 'some-session-id']) {
    assert.deepEqual(c.stop(id), before)
  }
  assert.equal(parseSessionId('Abc_123-x'), 'Abc_123-x')
  assert.equal(parseSessionId('a/b'), null)
})

test('status snapshots are copies: a caller cannot mutate the owner state', () => {
  const c = createMirrorContract(() => {})
  const s = c.status()
  s.state = 'running'
  s.generation = 99
  assert.equal(c.status().state, 'unavailable')
  assert.equal(c.status().generation, 0)
})

test('capabilities stub is honest: nothing advertised working, evidence none, unknown vs unavailable kept apart', () => {
  const c = createMirrorContract(() => {}, () => 1234)
  const r = c.capabilities(ctx)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.value.generatedAt, 1234)
  assert.equal(r.value.helperVersion, null)
  assert.equal(r.value.helperServerVerified, null)
  assert.equal(r.value.device, null)
  const byId = Object.fromEntries(r.value.capabilities.map(x => [x.id, x]))
  for (const cap of r.value.capabilities) {
    assert.notEqual(cap.state, 'available')
    assert.equal(cap.evidence, 'none')
    assert.ok(cap.reason.length > 0)
  }
  assert.equal(byId['mirror'].state, 'unavailable')
  assert.equal(byId['mirror.record'].state, 'unavailable')
  assert.equal(byId['mirror.audio'].state, 'unavailable')
  assert.equal(byId['controls.media'].state, 'unknown')
  assert.equal(byId['apps.launch'].state, 'unknown')
  assert.ok(!JSON.stringify(r.value).includes('SECRET_SERIAL_123'))
  assert.equal(c.capabilities({ transport: 'mtp', serial: 'x' }).ok, false)
  assert.equal(c.capabilities('junk').ok, false)
})

test('stale generations are dropped, newer ones accepted', () => {
  assert.equal(acceptStatus(null, status(3))?.generation, 3)
  assert.equal(acceptStatus(status(5), status(4)), null)
  assert.equal(acceptStatus(status(5), status(5)), null)
  assert.equal(acceptStatus(status(5), status(6))?.generation, 6)
})

test('watch: pushes during the snapshot read win over a stale snapshot, and cleanup unsubscribes', async () => {
  let push: (s: MirrorSessionStatus) => void = () => {}
  let subscribed = 0
  let unsubscribed = 0
  let resolveSnapshot: (s: MirrorSessionStatus) => void = () => {}
  const api = {
    mirrorStatus: () => new Promise<MirrorSessionStatus>(res => { resolveSnapshot = res }),
    onMirrorStatus: (cb: (s: MirrorSessionStatus) => void) => { subscribed++; push = cb; return () => { unsubscribed++ } },
  }
  const seen: number[] = []
  const stop = watchMirrorStatus(api, s => seen.push(s.generation), () => assert.fail('no error expected'))
  assert.equal(subscribed, 1)
  push(status(7, 'running'))
  resolveSnapshot(status(2))
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(seen, [7])
  stop()
  assert.equal(unsubscribed, 1)
  push(status(8))
  assert.deepEqual(seen, [7], 'nothing is delivered after cleanup')
})

test('watch: a snapshot that resolves after cleanup is ignored, and a failed snapshot reports once', async () => {
  let resolveSnapshot: (s: MirrorSessionStatus) => void = () => {}
  const seen: number[] = []
  const stop = watchMirrorStatus(
    { mirrorStatus: () => new Promise(res => { resolveSnapshot = res }), onMirrorStatus: () => () => {} },
    s => seen.push(s.generation), () => assert.fail('no error expected'))
  stop()
  resolveSnapshot(status(1))
  await Promise.resolve()
  assert.deepEqual(seen, [])
  let errors = 0
  watchMirrorStatus({ mirrorStatus: () => Promise.reject(new Error('x')), onMirrorStatus: () => () => {} }, () => {}, () => { errors++ })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(errors, 1)
})
