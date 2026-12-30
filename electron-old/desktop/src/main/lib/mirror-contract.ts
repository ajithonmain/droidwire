import type {
  Capability, CapabilityId, CapabilitySnapshot, DeviceContext, MirrorOptions, MirrorSessionStatus, PhoneError, PhoneResult,
} from '@droidwire/shared'
import { parseDeviceContext } from './ipc-validate.ts'
import { parseMirrorOptions } from './mirror-options.ts'

// B04 contract surface for mirroring. Every effect-free: no helper is located, no adb command is run, no phone is
// touched. C02 replaces the stub body behind the same IPC schemas; the validators here stay.

const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/
// Opaque device key as issued by deriveIdentity: 32 lowercase hex characters. The renderer never holds a hardware id.
const DEVICE_KEY = /^[a-f0-9]{32}$/

const fail = (code: PhoneError['code'], message: string): { ok: false; error: PhoneError } => ({ ok: false, error: { code, message } })

export interface MirrorStartRequest {
  options: MirrorOptions
  context: DeviceContext
  expectedDeviceKey: string | null
}

/**
 * Validates before any effect. Messages are fixed strings: nothing from the payload is echoed back, because the
 * payload is untrusted renderer input.
 */
export function parseStartRequest(rawOptions: unknown, rawContext: unknown, rawExpectedId: unknown): PhoneResult<MirrorStartRequest> {
  let context: DeviceContext | null
  try { context = parseDeviceContext(rawContext) } catch { return fail('INVALID_REQUEST', 'The selected phone could not be understood.') }
  if (!context || context.transport !== 'adb') return fail('NO_DEVICE', 'Select a phone connected over ADB to mirror.')
  let options: MirrorOptions
  try { options = parseMirrorOptions(rawOptions) } catch { return fail('INVALID_REQUEST', 'The mirror options could not be understood.') }
  let expectedDeviceKey: string | null = null
  if (rawExpectedId !== undefined && rawExpectedId !== null) {
    if (typeof rawExpectedId !== 'string' || !DEVICE_KEY.test(rawExpectedId)) return fail('INVALID_REQUEST', 'The expected phone identity could not be understood.')
    expectedDeviceKey = rawExpectedId
  }
  return { ok: true, value: { options, context, expectedDeviceKey } }
}

/** A malformed id is treated like a mismatched one: nothing is signalled. */
export function parseSessionId(raw: unknown): string | null {
  return typeof raw === 'string' && SESSION_ID.test(raw) ? raw : null
}

const UNAVAILABLE_REASON = 'Mirroring is not available in this build yet.'

/**
 * Honest capability stubs. Options that depend on gates that do not exist yet are unavailable, not unknown;
 * the controls are unknown until V01 probes them. Nothing is advertised working because an executable exists.
 */
export function stubCapabilities(now: number): CapabilitySnapshot {
  const entry = (id: CapabilityId, state: Capability['state'], reason: string): Capability => ({ id, state, reason, evidence: 'none' })
  return {
    generatedAt: now,
    helperVersion: null,
    helperServerVerified: null,
    device: null,
    capabilities: [
      entry('mirror', 'unavailable', UNAVAILABLE_REASON),
      entry('mirror.audio', 'unavailable', UNAVAILABLE_REASON),
      entry('mirror.clipboard', 'unavailable', UNAVAILABLE_REASON),
      entry('mirror.screenOff', 'unavailable', UNAVAILABLE_REASON),
      entry('mirror.alwaysOnTop', 'unavailable', UNAVAILABLE_REASON),
      entry('mirror.record', 'unavailable', UNAVAILABLE_REASON),
      entry('controls.media', 'unknown', 'Not probed yet.'),
      entry('controls.navigation', 'unknown', 'Not probed yet.'),
      entry('apps.launch', 'unknown', 'Not probed yet.'),
    ],
  }
}

export interface MirrorContract {
  status(): MirrorSessionStatus
  start(rawOptions: unknown, rawContext: unknown, rawExpectedId: unknown): PhoneResult<MirrorSessionStatus>
  stop(rawSessionId: unknown): MirrorSessionStatus
  capabilities(rawContext: unknown): PhoneResult<CapabilitySnapshot>
}

/**
 * The B04 stub. It owns the generation counter so the stale-event contract is real from the start, and it publishes
 * every status it changes (none change in B04 apart from the initial snapshot). It never reads the clock except through
 * the injected function.
 */
export function createMirrorContract(publish: (status: MirrorSessionStatus) => void, now: () => number = Date.now): MirrorContract {
  const current: MirrorSessionStatus = {
    generation: 0, sessionId: null, state: 'unavailable', device: null, error: null, reason: UNAVAILABLE_REASON, startedAt: null,
  }
  void publish // reserved for C02: the stub never changes state, so there is nothing to push
  return {
    status: () => ({ ...current }),
    start(rawOptions, rawContext, rawExpectedId) {
      const parsed = parseStartRequest(rawOptions, rawContext, rawExpectedId)
      if (!parsed.ok) return parsed
      return fail('UNIMPLEMENTED', UNAVAILABLE_REASON)
    },
    stop(rawSessionId) {
      // No session can exist in B04, so every id (valid or not) is a mismatch: signal nothing, return the truth.
      void parseSessionId(rawSessionId)
      return { ...current }
    },
    capabilities(rawContext) {
      let context: DeviceContext | null
      try { context = parseDeviceContext(rawContext) } catch { return fail('INVALID_REQUEST', 'The selected phone could not be understood.') }
      if (!context || context.transport !== 'adb') return fail('NO_DEVICE', 'Select a phone connected over ADB.')
      return { ok: true, value: stubCapabilities(now()) }
    },
  }
}
