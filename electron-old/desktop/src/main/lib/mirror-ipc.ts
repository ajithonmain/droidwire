import type { CapabilitySnapshot, DeviceIdentity, MirrorNavAction, MirrorNavResult, MirrorSessionStatus, PhoneError, PhoneResult } from '@droidwire/shared'
import type { HelperAvailability, MirrorManagerApi } from './mirror-deps.ts'
import type { MirrorContract } from './mirror-contract.ts'
import { parseSessionId, parseStartRequest } from './mirror-contract.ts'
import { parseDeviceContext } from './ipc-validate.ts'
import { buildDevPreviewCapabilities } from './mirror-probe.ts'

// Controller behind the mirror IPC channels. Pure of electron, adb and child processes: every effect arrives through
// LiveMirrorParts, so the gating and lifecycle rules are testable with fakes. With no live parts it is the unavailable
// stub, which is the behavior of production, packaged, unflagged and refused configurations.

export interface LiveMirrorParts {
  manager: MirrorManagerApi
  /** Re-probes the helper and supervisor; may reject. */
  refreshProbe(): Promise<void>
  /** Latest probe result. */
  availability(): HelperAvailability
  /** Every row adb reports, in any state (unauthorized, offline, ...). The controller filters. */
  listDevices(): Promise<ReadonlyArray<{ serial: string; state: string }>>
  /** Identity of the phone behind this serial, read from the phone itself; independent of any mirror session. May reject. */
  readIdentity(serial: string): Promise<DeviceIdentity>
  /** True when main started the supervised preview with native control enabled. Absent means view-only. */
  interactive?: boolean
  /** Injects one fixed key into the phone behind `serial`. Present only for an interactive preview. May reject. */
  sendKey?(serial: string, action: MirrorNavAction): Promise<void>
}

export const NAV_ACTIONS: readonly MirrorNavAction[] = ['back', 'home', 'recents']
export const parseNavAction = (raw: unknown): MirrorNavAction | null => (typeof raw === 'string' && (NAV_ACTIONS as readonly string[]).includes(raw) ? (raw as MirrorNavAction) : null)

export interface MirrorController {
  readonly mode: 'stub' | 'live'
  status(): MirrorSessionStatus
  start(rawOptions: unknown, rawContext: unknown, rawExpectedId: unknown): Promise<PhoneResult<MirrorSessionStatus>>
  stop(rawSessionId: unknown): Promise<MirrorSessionStatus>
  /** Back, Home or Recents for the running interactive session named by id. Never throws. */
  nav(rawSessionId: unknown, rawAction: unknown): Promise<PhoneResult<MirrorNavResult>>
  capabilities(rawContext: unknown): Promise<PhoneResult<CapabilitySnapshot>>
  /** Stops the owned session; the controller stays usable. Never rejects. */
  stopForLastWindow(): Promise<void>
  /** Ordered quit: idempotent, never rejects, later starts are refused. */
  shutdown(): Promise<void>
}

const AMBIGUOUS = 'More than one phone is connected. The development mirror preview supports one phone at a time; disconnect the others.'

const fail = (code: PhoneError['code'], message: string): { ok: false; error: PhoneError } => ({ ok: false, error: { code, message } })

export function createMirrorController(o: { stub: MirrorContract; live: LiveMirrorParts | null; now: () => number }): MirrorController {
  const live = o.live
  if (!live) {
    return {
      mode: 'stub',
      status: () => o.stub.status(),
      start: (opts, ctx, key) => Promise.resolve(o.stub.start(opts, ctx, key)),
      stop: id => Promise.resolve(o.stub.stop(id)),
      nav: () => Promise.resolve(fail('UNIMPLEMENTED', 'Phone navigation is not available in this build.')),
      capabilities: ctx => Promise.resolve(o.stub.capabilities(ctx)),
      stopForLastWindow: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    }
  }

  let closing = false
  let stopEpoch = 0
  let shutdownPromise: Promise<void> | null = null

  const start = async (rawOptions: unknown, rawContext: unknown, rawExpectedId: unknown): Promise<PhoneResult<MirrorSessionStatus>> => {
    const parsed = parseStartRequest(rawOptions, rawContext, rawExpectedId)
    if (!parsed.ok) return parsed
    const { options, context, expectedDeviceKey } = parsed.value
    if (expectedDeviceKey === null) return fail('IDENTITY_UNVERIFIED', 'This phone does not report a verified identity, so it cannot be mirrored.')
    if (closing) return fail('BUSY', 'Droidwire is closing.')
    const epoch = stopEpoch
    try { await live.refreshProbe() } catch { return fail('HELPER_MISSING', 'The mirror helper could not be checked.') }
    let ready: string[]
    try {
      ready = (await live.listDevices()).filter(r => r.state === 'device').map(r => r.serial)
    } catch { return fail('DEVICE_DISCONNECTED', 'The selected phone is not connected.') }
    if (!ready.includes(context.serial)) return fail('DEVICE_DISCONNECTED', 'The selected phone is not connected.')
    // Duplicate hardware ids cannot be ruled out across phones, so the preview refuses instead of guessing.
    if (ready.length > 1) return fail('IDENTITY_UNVERIFIED', AMBIGUOUS)
    if (closing) return fail('BUSY', 'Droidwire is closing.')
    if (stopEpoch !== epoch) return fail('CANCELLED', 'The mirror start was cancelled.')
    try {
      return await live.manager.start({ options, serial: context.serial, expectedDeviceKey })
    } catch {
      return fail('HELPER_EXITED', 'The mirror could not be started.')
    }
  }

  return {
    mode: 'live',
    status: () => live.manager.status(),
    start,
    async stop(rawSessionId) {
      const id = parseSessionId(rawSessionId)
      if (id === null) return live.manager.status()
      return live.manager.stop(id)
    },
    async nav(rawSessionId, rawAction) {
      const id = parseSessionId(rawSessionId)
      const action = parseNavAction(rawAction)
      if (id === null || action === null) return fail('INVALID_REQUEST', 'That navigation request was not understood.')
      if (closing) return fail('BUSY', 'Droidwire is closing.')
      if (live.interactive !== true || !live.sendKey || !live.manager.boundSerial) return fail('UNIMPLEMENTED', 'Phone navigation is available only in the interactive preview.')
      const stillRunning = (): MirrorSessionStatus | null => { const s = live.manager.status(); return s.state === 'running' && s.sessionId === id && s.device !== null ? s : null }
      const before = stillRunning()
      if (!before) return fail('NOT_FOUND', 'The mirror is not running.')
      const serial = live.manager.boundSerial(id)
      if (serial === null) return fail('NOT_FOUND', 'The mirror is not running.')
      const boundKey = before.device?.deviceKey ?? null
      if (boundKey === null) return fail('IDENTITY_UNVERIFIED', 'This phone does not report a verified identity.')
      // The phone behind the serial is read again now and must still be the one the session was bound to
      let now: DeviceIdentity
      try { now = await live.readIdentity(serial) } catch { return fail('DEVICE_DISCONNECTED', 'The phone could not be read.') }
      if (now.deviceKey !== boundKey) return fail('DEVICE_IDENTITY_CHANGED', 'The phone behind this mirror changed.')
      if (closing || !stillRunning()) return fail('NOT_FOUND', 'The mirror is not running.')
      try { await live.sendKey(serial, action) } catch { return fail('REFUSED_BY_ANDROID', 'The phone did not accept that control. Unlock it and try again.') }
      return { ok: true, value: { action } }
    },
    async capabilities(rawContext) {
      let context
      try { context = parseDeviceContext(rawContext) } catch { return fail('INVALID_REQUEST', 'The selected phone could not be understood.') }
      if (!context || context.transport !== 'adb') return fail('NO_DEVICE', 'Select a phone connected over ADB.')
      try { await live.refreshProbe() } catch { /* the previous probe result is used */ }
      // The identity belongs to the phone the renderer selected, read from that phone now; a running session's identity
      // (possibly another phone) is never reused.
      let ready: string[]
      try {
        ready = (await live.listDevices()).filter(r => r.state === 'device').map(r => r.serial)
      } catch { return fail('DEVICE_DISCONNECTED', 'The selected phone is not connected.') }
      if (!ready.includes(context.serial)) return fail('DEVICE_DISCONNECTED', 'The selected phone is not connected.')
      let identity: DeviceIdentity
      try { identity = await live.readIdentity(context.serial) } catch { return fail('DEVICE_DISCONNECTED', 'The selected phone could not be read.') }
      const snapshot = buildDevPreviewCapabilities(live.availability(), { label: identity.label, deviceKey: identity.deviceKey, trust: identity.trust }, o.now(), { interactive: live.interactive === true })
      if (ready.length > 1) {
        snapshot.capabilities = snapshot.capabilities.map(c => c.id === 'mirror' ? { id: c.id, state: 'unavailable' as const, reason: AMBIGUOUS, evidence: 'probed' as const } : c)
      }
      return { ok: true, value: snapshot }
    },
    async stopForLastWindow() {
      stopEpoch++
      try { await live.manager.stopCurrent() } catch { /* a failed stop is reported through the manager's own status */ }
    },
    shutdown() {
      closing = true
      if (!shutdownPromise) {
        shutdownPromise = Promise.resolve().then(() => live.manager.shutdown()).catch(() => undefined)
      }
      return shutdownPromise
    },
  }
}
