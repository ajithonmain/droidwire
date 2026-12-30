import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CapabilityId, CapabilitySnapshot, MirrorOptions } from '@droidwire/shared'
import { buildSafeMirrorOptions, hasVerifiedDeviceKey } from '../src/renderer/hooks/useMirrorSession.ts'

const all: MirrorOptions = { quality: 'high', audio: true, clipboard: true, screenOff: true, alwaysOnTop: true, record: true }
const phone = (...can: CapabilityId[]): CapabilitySnapshot => ({
  generatedAt: 0, helperVersion: '1', helperServerVerified: true, device: null,
  capabilities: can.map(id => ({ id, state: 'available', reason: '', evidence: 'probed' })),
})

test('options reach the mirror only when this phone can do them', () => {
  assert.deepEqual(buildSafeMirrorOptions(all, phone('mirror.audio', 'mirror.clipboard', 'mirror.screenOff', 'mirror.alwaysOnTop', 'mirror.record')), all)
  assert.deepEqual(buildSafeMirrorOptions(all, phone('mirror', 'mirror.record')), { ...all, audio: false, clipboard: false, screenOff: false, alwaysOnTop: false })
  assert.equal(buildSafeMirrorOptions(all, null).record, false)
})

test('a phone without a verified key cannot be mirrored', () => {
  assert.equal(hasVerifiedDeviceKey({ label: 'A', deviceKey: 'k', trust: 'verified' }), true)
  assert.equal(hasVerifiedDeviceKey({ label: 'A', deviceKey: null, trust: 'verified' }), false)
  assert.equal(hasVerifiedDeviceKey({ label: 'A', deviceKey: 'k', trust: 'unverified' }), false)
})
