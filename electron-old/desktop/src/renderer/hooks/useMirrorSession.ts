import { useState, useEffect, useCallback, useRef } from 'react'
import type {
  Capability,
  CapabilityId,
  CapabilitySnapshot,
  DeviceContext,
  DeviceIdentity,
  MirrorOptions,
  MirrorSessionStatus,
  PhoneError,
} from '@droidwire/shared'
import { watchMirrorStatus } from '../lib/mirrorStatus.ts'
import { getDeviceContext } from '../lib/deviceContext.ts'

export const DEFAULT_MIRROR_OPTIONS: MirrorOptions = {
  quality: 'balanced',
  audio: false,
  clipboard: false,
  screenOff: false,
  alwaysOnTop: false,
  record: false,
}

export type SessionDeviceRelation =
  | 'no-session'
  | 'same-device'
  | 'another-device'
  | 'unknown-device'

/**
 * Compares the bound session identity (`status.device`) against the currently
 * probed selection identity (`selectedDevice`) using ONLY opaque `deviceKey`
 * equality. Null identity keys are NEVER proof of equality: if either side has
 * a null `deviceKey` (or `trust !== 'verified'`), the relation is `'unknown-device'`,
 * never `'same-device'`.
 */
export function resolveSessionDeviceRelation(
  status: MirrorSessionStatus | null,
  selectedDevice: DeviceIdentity | null,
): SessionDeviceRelation {
  if (!status || !['starting', 'running', 'stopping'].includes(status.state)) {
    return 'no-session'
  }
  const sessionKey = status.device?.deviceKey ?? null
  const selectedKey = selectedDevice?.deviceKey ?? null
  if (!sessionKey || !selectedKey) {
    return 'unknown-device'
  }
  return sessionKey === selectedKey ? 'same-device' : 'another-device'
}

export function getCapability(snapshot: CapabilitySnapshot | null, id: CapabilityId): Capability {
  const found = snapshot?.capabilities.find(c => c.id === id)
  if (found) return found
  return {
    id,
    state: 'unknown',
    reason: 'Capability has not been verified for this phone yet.',
    evidence: 'none',
  }
}

/**
 * Only explicitly `available` capabilities are enabled for user activation in
 * Milestone 1 (`U02`). `unavailable`, `unknown`, and `experimental` are strictly
 * rejected; advanced Milestone 2 options (`audio`, `clipboard`, `screenOff`,
 * `record`) remain gated off until their dedicated capability & safety gates land.
 */
export function isCapabilityEnabled(snapshot: CapabilitySnapshot | null, id: CapabilityId): boolean {
  const cap = getCapability(snapshot, id)
  return cap.state === 'available'
}

export type MirrorStartMode = 'available' | 'development-preview' | 'blocked'

/**
 * Start affordance for the `mirror` capability only. `available` starts normally;
 * `experimental` (main's explicit development preview: view-only unless main also advertises controls.navigation, ends by force) gets
 * its own clearly labelled start path and is NEVER relabelled as available.
 * `unavailable`, `unknown` and a missing snapshot are always `blocked`.
 * Other capabilities still use the strict `isCapabilityEnabled` (available only).
 */
export function resolveMirrorStartMode(snapshot: CapabilitySnapshot | null): MirrorStartMode {
  const state = getCapability(snapshot, 'mirror').state
  if (state === 'available') return 'available'
  if (state === 'experimental') return 'development-preview'
  return 'blocked'
}

/**
 * Options that may actually be sent to main. Quality passes through; audio, clipboard, screenOff and record are always
 * off; alwaysOnTop only when the mirror is plainly `available` and its own capability is available. The development
 * preview (`experimental`) sends no audio, clipboard, screen-off, record or always-on-top whatever other capabilities claim; control is decided by main alone.
 */
export function buildSafeMirrorOptions(options: MirrorOptions, snapshot: CapabilitySnapshot | null): MirrorOptions {
  return {
    quality: options.quality,
    alwaysOnTop: resolveMirrorStartMode(snapshot) === 'available' && isCapabilityEnabled(snapshot, 'mirror.alwaysOnTop') ? options.alwaysOnTop : false,
    audio: false,
    clipboard: false,
    screenOff: false,
    record: false,
  }
}

/**
 * Checks whether the selected phone has a main-issued verified non-null opaque
 * `deviceKey`. In Milestone 1 (`U02`), renderer must refuse to start a mirror
 * session without a verified non-null `deviceKey` so the wrong-phone guard
 * (`expectedDeviceKey`) is never bypassed.
 */
export function hasVerifiedDeviceKey(device: DeviceIdentity | null | undefined): device is DeviceIdentity & {
  deviceKey: string
  trust: 'verified'
} {
  return (
    !!device &&
    device.trust === 'verified' &&
    typeof device.deviceKey === 'string' &&
    device.deviceKey.trim().length > 0
  )
}

export interface MirrorClientStopFailureDetail {
  sessionId: string
  deviceLabel: string
  message: string
}

export const MIRROR_CLIENT_STOP_FAILURE_EVENT = 'droidwire:mirror-client-stop-failure'

export function dispatchMirrorClientStopFailure(detail: MirrorClientStopFailureDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(new CustomEvent<MirrorClientStopFailureDetail>(MIRROR_CLIENT_STOP_FAILURE_EVENT, { detail }))
}

/**
 * Checks whether the session returned by `mirrorStop(targetSessionId)` proves
 * that the targeted session `targetSessionId` itself is still active.
 * Because main's `stop(id)` returns the current status when `id` is not the
 * active session, a newer session `B` (`next.sessionId !== targetSessionId`)
 * being `starting` or `running` must NOT be treated as a stop failure for `A`.
 */
export function isStopTargetStillActive(
  targetSessionId: string,
  next: MirrorSessionStatus | null | undefined,
): boolean {
  if (!targetSessionId || !next) return false
  return (
    (next.state === 'starting' || next.state === 'running') &&
    next.sessionId === targetSessionId
  )
}

export interface MirrorClientStartFailureDetail {
  requestId: number
  serial: string
  deviceKey: string
  deviceLabel: string
  message: string
  error: PhoneError
  baseGeneration: number
}

export const MIRROR_CLIENT_START_FAILURE_EVENT = 'droidwire:mirror-client-start-failure'

let clientStartRequestSeq = 0
let latestClientStartFailure: MirrorClientStartFailureDetail | null = null

export function emitMirrorClientStartFailureChange(detail: MirrorClientStartFailureDetail | null): void {
  latestClientStartFailure = detail
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(
    new CustomEvent<MirrorClientStartFailureDetail | null>(MIRROR_CLIENT_START_FAILURE_EVENT, { detail }),
  )
}

export function beginMirrorClientStartAttempt(): number {
  const requestId = ++clientStartRequestSeq
  if (latestClientStartFailure !== null) {
    emitMirrorClientStartFailureChange(null)
  }
  return requestId
}

export function clearMirrorClientStartFailure(): void {
  if (latestClientStartFailure !== null) {
    emitMirrorClientStartFailureChange(null)
  }
}

export function clearMirrorClientStartFailureIfPhoneChanged(currentSerial: string | null): void {
  if (latestClientStartFailure && latestClientStartFailure.serial !== currentSerial) {
    emitMirrorClientStartFailureChange(null)
  }
}

export function clearMirrorClientStartFailureIfSessionAdvanced(next: MirrorSessionStatus | null): void {
  if (!latestClientStartFailure || !next) return
  if (
    next.state === 'starting' ||
    next.state === 'running' ||
    next.state === 'stopping' ||
    next.state === 'failed' ||
    next.generation > latestClientStartFailure.baseGeneration
  ) {
    emitMirrorClientStartFailureChange(null)
  }
}

export function recordMirrorClientStartFailure(
  candidate: MirrorClientStartFailureDetail,
  activeSerial: string | null,
  currentStatus: MirrorSessionStatus | null,
): boolean {
  // 1. Superseded by a newer start request
  if (candidate.requestId !== clientStartRequestSeq) return false
  // 2. Selected phone changed away from the request's phone (never leak to another selected phone)
  if (!activeSerial || activeSerial !== candidate.serial) return false
  // 3. A newer session or status generation has already superseded the request
  if (
    currentStatus &&
    (currentStatus.state === 'starting' ||
      currentStatus.state === 'running' ||
      currentStatus.state === 'stopping' ||
      currentStatus.state === 'failed' ||
      currentStatus.generation > candidate.baseGeneration)
  ) {
    return false
  }
  emitMirrorClientStartFailureChange(candidate)
  return true
}

export function getActiveMirrorClientStartFailure(
  activeSerial: string | null,
  currentStatus?: MirrorSessionStatus | null,
): MirrorClientStartFailureDetail | null {
  if (!latestClientStartFailure) return null
  if (!activeSerial || latestClientStartFailure.serial !== activeSerial) return null
  if (
    currentStatus &&
    (currentStatus.state === 'starting' ||
      currentStatus.state === 'running' ||
      currentStatus.state === 'stopping' ||
      currentStatus.state === 'failed' ||
      currentStatus.generation > latestClientStartFailure.baseGeneration)
  ) {
    return null
  }
  return latestClientStartFailure
}

export function resetMirrorClientStartStateForTests(): void {
  clientStartRequestSeq = 0
  latestClientStartFailure = null
}

export type MirrorStopOutcomeKind = 'force-killed' | 'terminated'

export interface MirrorStopOutcome {
  sessionId: string
  /** Generation of the idle status that ended the session. */
  generation: number
  kind: MirrorStopOutcomeKind
  /** Label of the phone the session was bound to, when main ever reported one. */
  label: string | null
  /** Selected-phone serial when the session was observed; the notice clears when the selection moves off it. */
  serial: string
}

export const MIRROR_STOP_OUTCOME_EVENT = 'droidwire:mirror-stop-outcome'

/**
 * A stop that ended by force is the only post-stop outcome worth surfacing. Main states it in the structured
 * `stopOutcome` of the idle status that confirms the close; `reason` is user text and is never parsed. An absent,
 * null or unrecognised value yields null. Needs a bound sessionId so a boot-time idle snapshot never matches.
 */
export function classifyForcedStop(status: MirrorSessionStatus | null | undefined): MirrorStopOutcomeKind | null {
  if (!status || status.state !== 'idle' || !status.sessionId) return null
  const outcome: unknown = status.stopOutcome
  return outcome === 'force-killed' || outcome === 'terminated' ? outcome : null
}

export function mirrorStopOutcomeMessage(outcome: Pick<MirrorStopOutcome, 'kind' | 'label'>): string {
  const subject = outcome.label ? `Mirror on ${outcome.label}` : 'The mirror'
  return `${subject} did not stop cleanly: it had to be ${outcome.kind === 'force-killed' ? 'force-killed' : 'terminated'}.`
}

let trackedSession: { sessionId: string; label: string | null; serial: string | null } | null = null
let latestStopOutcome: MirrorStopOutcome | null = null
let lastObservedGeneration = -1

function emitMirrorStopOutcomeChange(next: MirrorStopOutcome | null): void {
  latestStopOutcome = next
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(new CustomEvent<MirrorStopOutcome | null>(MIRROR_STOP_OUTCOME_EVENT, { detail: next }))
}

/**
 * Feed every mirror status here (idempotent per generation). Tracks the active session's label and the selection it
 * started under, records a forced-stop outcome when that same session ends, and clears the outcome as soon as any newer
 * session starts, a failure appears, or a different session reports.
 */
export function observeMirrorStatusForStopOutcome(next: MirrorSessionStatus, currentSerial: string | null): void {
  if (next.generation <= lastObservedGeneration) return
  lastObservedGeneration = next.generation
  if (next.state === 'starting' || next.state === 'running' || next.state === 'stopping') {
    if (latestStopOutcome) emitMirrorStopOutcomeChange(null)
    const same = trackedSession && trackedSession.sessionId === next.sessionId
    trackedSession = next.sessionId
      ? {
          sessionId: next.sessionId,
          label: next.device?.label ?? (same ? trackedSession!.label : null),
          serial: same ? trackedSession!.serial : currentSerial,
        }
      : null
    return
  }
  if (next.state === 'failed') {
    trackedSession = null
    if (latestStopOutcome) emitMirrorStopOutcomeChange(null)
    return
  }
  if (next.state === 'idle' && next.sessionId) {
    const kind = classifyForcedStop(next)
    const tracked = trackedSession
    trackedSession = null
    if (kind && tracked && tracked.sessionId === next.sessionId && tracked.serial && tracked.serial === currentSerial) {
      emitMirrorStopOutcomeChange({
        sessionId: next.sessionId,
        generation: next.generation,
        kind,
        label: tracked.label,
        serial: tracked.serial,
      })
    } else if (latestStopOutcome && latestStopOutcome.sessionId !== next.sessionId) {
      emitMirrorStopOutcomeChange(null)
    }
  }
}

export function getMirrorStopOutcome(currentSerial: string | null): MirrorStopOutcome | null {
  if (!latestStopOutcome || !currentSerial || latestStopOutcome.serial !== currentSerial) return null
  return latestStopOutcome
}

export function dismissMirrorStopOutcome(): void {
  if (latestStopOutcome) emitMirrorStopOutcomeChange(null)
}

export function clearMirrorStopOutcomeIfPhoneChanged(currentSerial: string | null): void {
  if (latestStopOutcome && latestStopOutcome.serial !== currentSerial) emitMirrorStopOutcomeChange(null)
}

export function resetMirrorStopOutcomeForTests(): void {
  trackedSession = null
  latestStopOutcome = null
  lastObservedGeneration = -1
}

export interface UseMirrorSessionResult {
  status: MirrorSessionStatus | null
  stopOutcome: MirrorStopOutcome | null
  dismissStopOutcome: () => void
  statusError: string
  capabilitySnapshot: CapabilitySnapshot | null
  capabilityLoading: boolean
  capabilityError: PhoneError | null
  relation: SessionDeviceRelation
  startBusy: boolean
  stopBusy: boolean
  actionError: PhoneError | null
  clearActionError: () => void
  startMirror: (options: MirrorOptions) => Promise<void>
  stopMirror: () => Promise<void>
}

export function useMirrorSession(context: DeviceContext | null): UseMirrorSessionResult {
  const [status, setStatus] = useState<MirrorSessionStatus | null>(null)
  const [statusError, setStatusError] = useState('')
  const [capabilitySnapshot, setCapabilitySnapshot] = useState<CapabilitySnapshot | null>(null)
  const [capabilityLoading, setCapabilityLoading] = useState(false)
  const [capabilityError, setCapabilityError] = useState<PhoneError | null>(null)
  const [startBusy, setStartBusy] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const [actionError, setActionError] = useState<PhoneError | null>(null)
  const [stopOutcome, setStopOutcome] = useState<MirrorStopOutcome | null>(() =>
    getMirrorStopOutcome(getDeviceContext()?.serial ?? null),
  )

  // Separate start and stop exclusion so a user can cancel a pending start
  // as soon as main pushes a `starting` status with a valid `sessionId`.
  const startLockRef = useRef(false)
  const stopLockRef = useRef(false)
  const mountedRef = useRef(true)
  const latestStatusRef = useRef<MirrorSessionStatus | null>(null)
  // Monotonic selection generation incremented whenever the selected phone context changes.
  // Used to discard both stale capability responses and stale start/stop action errors.
  const selectionSeqRef = useRef(0)

  // Subscribe to mirror status push events + initial snapshot via watchMirrorStatus
  useEffect(() => {
    mountedRef.current = true
    const unsubscribe = watchMirrorStatus(
      window.droidwire,
      next => {
        latestStatusRef.current = next
        clearMirrorClientStartFailureIfSessionAdvanced(next)
        observeMirrorStatusForStopOutcome(next, getDeviceContext()?.serial ?? null)
        if (!mountedRef.current) return
        setStatus(next)
        setStatusError('')
      },
      () => {
        if (!mountedRef.current) return
        setStatusError('Could not read mirror session status.')
      },
    )
    const handleStopOutcome = (e: Event) => {
      if (!mountedRef.current) return
      setStopOutcome((e as CustomEvent<MirrorStopOutcome | null>).detail ?? null)
    }
    window.addEventListener(MIRROR_STOP_OUTCOME_EVENT, handleStopOutcome)
    return () => {
      mountedRef.current = false
      window.removeEventListener(MIRROR_STOP_OUTCOME_EVENT, handleStopOutcome)
      unsubscribe()
    }
  }, [])

  const contextTransport = context?.transport ?? null
  const contextSerial = context?.serial ?? null

  useEffect(() => {
    const seq = ++selectionSeqRef.current
    // Clear any stored client start failure that belonged to a different phone selection
    clearMirrorClientStartFailureIfPhoneChanged(contextSerial)
    clearMirrorStopOutcomeIfPhoneChanged(contextSerial)
    setStopOutcome(getMirrorStopOutcome(contextSerial))
    const pendingFailure = getActiveMirrorClientStartFailure(contextSerial, latestStatusRef.current)
    // Reset selection-scoped state and clear any in-flight start lock for the previous selection
    startLockRef.current = false
    setStartBusy(false)
    setCapabilitySnapshot(null)
    setCapabilityError(null)
    setActionError(pendingFailure ? pendingFailure.error : null)

    if (!contextTransport || !contextSerial || contextTransport !== 'adb') {
      setCapabilityLoading(false)
      return
    }

    setCapabilityLoading(true)
    const reqContext: DeviceContext = { transport: contextTransport, serial: contextSerial }

    window.droidwire
      .capabilities(reqContext)
      .then(res => {
        if (!mountedRef.current || selectionSeqRef.current !== seq) return
        if (res.ok) {
          setCapabilitySnapshot(res.value)
          setCapabilityError(null)
        } else {
          setCapabilitySnapshot(null)
          setCapabilityError(res.error)
        }
      })
      .catch(() => {
        if (!mountedRef.current || selectionSeqRef.current !== seq) return
        setCapabilitySnapshot(null)
        setCapabilityError({
          code: 'INVALID_REQUEST',
          message: 'Could not read phone capabilities.',
        })
      })
      .finally(() => {
        if (mountedRef.current && selectionSeqRef.current === seq) {
          setCapabilityLoading(false)
        }
      })
    const handleClientStartFailure = (e: Event) => {
      if (!mountedRef.current) return
      const detail = (e as CustomEvent<MirrorClientStartFailureDetail | null>).detail
      if (!detail) {
        setActionError(null)
        return
      }
      const activeSerial = getDeviceContext()?.serial ?? null
      if (!activeSerial || detail.serial !== activeSerial || detail.serial !== contextSerial) return
      setActionError(detail.error)
    }

    window.addEventListener(MIRROR_CLIENT_START_FAILURE_EVENT, handleClientStartFailure)
    return () => {
      window.removeEventListener(MIRROR_CLIENT_START_FAILURE_EVENT, handleClientStartFailure)
    }
  }, [contextTransport, contextSerial])

  const selectedDevice = capabilitySnapshot?.device ?? null
  const relation = resolveSessionDeviceRelation(status, selectedDevice)

  const startMirror = useCallback(
    async (options: MirrorOptions) => {
      if (startLockRef.current || !context || context.transport !== 'adb') return
      const seqAtStart = selectionSeqRef.current
      const mirrorCap = getCapability(capabilitySnapshot, 'mirror')
      if (resolveMirrorStartMode(capabilitySnapshot) === 'blocked') {
        setActionError({
          code: 'UNIMPLEMENTED',
          message: mirrorCap.reason || 'Mirroring is not available for this phone yet.',
        })
        return
      }

      const verifiedDevice = capabilitySnapshot?.device
      if (!hasVerifiedDeviceKey(verifiedDevice)) {
        setActionError({
          code: 'IDENTITY_UNVERIFIED',
          message:
            'Cannot start mirror because the selected phone hardware identity is unverified (deviceKey unavailable). Reconnect or verify the phone before starting.',
        })
        return
      }

      const safeOptions = buildSafeMirrorOptions(options, capabilitySnapshot)

      const expectedDeviceKey = verifiedDevice.deviceKey
      const reqSerial = context.serial
      const reqDeviceLabel = verifiedDevice.label || 'Selected phone'
      const baseGeneration = latestStatusRef.current?.generation ?? status?.generation ?? 0
      const requestId = beginMirrorClientStartAttempt()

      startLockRef.current = true
      setStartBusy(true)
      setActionError(null)
      try {
        const res = await window.droidwire.mirrorStart(safeOptions, context, expectedDeviceKey)
        if (res.ok) {
          latestStatusRef.current =
            !latestStatusRef.current || res.value.generation > latestStatusRef.current.generation
              ? res.value
              : latestStatusRef.current
          clearMirrorClientStartFailureIfSessionAdvanced(res.value)
          observeMirrorStatusForStopOutcome(res.value, getDeviceContext()?.serial ?? null)
          if (!mountedRef.current) return
          // Status remains globally generation-guarded
          setStatus(prev => (!prev || res.value.generation > prev.generation ? res.value : prev))
        } else {
          if (!mountedRef.current) {
            // Dialog closed before start settled: surface persistent request/session-bound header feedback
            // only if still on the same phone and not superseded by a newer request/session.
            const activeSerial = getDeviceContext()?.serial ?? null
            recordMirrorClientStartFailure(
              {
                requestId,
                serial: reqSerial,
                deviceKey: expectedDeviceKey,
                deviceLabel: reqDeviceLabel,
                message: `Could not start mirror on ${reqDeviceLabel}`,
                error: res.error,
                baseGeneration,
              },
              activeSerial,
              latestStatusRef.current,
            )
            return
          }
          if (selectionSeqRef.current === seqAtStart) {
            // Only show start action error if the user is still viewing the same phone selection
            setActionError(res.error)
          }
        }
      } catch {
        const fallbackError: PhoneError = {
          code: 'INVALID_REQUEST',
          message: 'Mirror start request failed.',
        }
        if (!mountedRef.current) {
          const activeSerial = getDeviceContext()?.serial ?? null
          recordMirrorClientStartFailure(
            {
              requestId,
              serial: reqSerial,
              deviceKey: expectedDeviceKey,
              deviceLabel: reqDeviceLabel,
              message: `Could not start mirror on ${reqDeviceLabel}`,
              error: fallbackError,
              baseGeneration,
            },
            activeSerial,
            latestStatusRef.current,
          )
          return
        }
        if (selectionSeqRef.current === seqAtStart) {
          setActionError(fallbackError)
        }
      } finally {
        if (selectionSeqRef.current === seqAtStart) {
          startLockRef.current = false
          if (mountedRef.current) setStartBusy(false)
        }
      }
    },
    [context, capabilitySnapshot, status?.generation],
  )

  const stopMirror = useCallback(async () => {
    // Deliberately independent of startLockRef so a pushed `starting` status with
    // a main-assigned `sessionId` can be cancelled while `mirrorStart` is still pending.
    if (stopLockRef.current || !status?.sessionId) return
    const seqAtStop = selectionSeqRef.current
    const targetSessionId = status.sessionId
    const targetLabel = status.device?.label
      ? `${status.device.label}${!status.device.deviceKey || status.device.trust === 'unverified' ? ' (unverified)' : ''}`
      : null
    const failureSuffix = targetLabel ? ` on ${targetLabel}` : ''
    stopLockRef.current = true
    setStopBusy(true)
    setActionError(null)
    try {
      const next = await window.droidwire.mirrorStop(targetSessionId)
      const stillActive = isStopTargetStillActive(targetSessionId, next)
      observeMirrorStatusForStopOutcome(next, getDeviceContext()?.serial ?? null)
      if (!mountedRef.current) {
        if (stillActive) {
          dispatchMirrorClientStopFailure({
            sessionId: targetSessionId,
            deviceLabel: targetLabel ?? '',
            message: `Could not stop mirror${failureSuffix}`,
          })
        }
        return
      }
      setStatus(prev => (!prev || next.generation > prev.generation ? next : prev))
      if (stillActive && selectionSeqRef.current === seqAtStop) {
        setActionError({
          code: 'INVALID_REQUEST',
          message: next.error?.message || `Could not stop mirror${failureSuffix}. The session is still active.`,
        })
      }
      if (stillActive) {
        dispatchMirrorClientStopFailure({
          sessionId: targetSessionId,
          deviceLabel: targetLabel ?? '',
          message: `Could not stop mirror${failureSuffix}`,
        })
      }
    } catch {
      dispatchMirrorClientStopFailure({
        sessionId: targetSessionId,
        deviceLabel: targetLabel ?? '',
        message: `Could not stop mirror${failureSuffix}`,
      })
      if (mountedRef.current && selectionSeqRef.current === seqAtStop) {
        setActionError({
          code: 'INVALID_REQUEST',
          message: `Could not stop mirror${failureSuffix}.`,
        })
      }
    } finally {
      stopLockRef.current = false
      if (mountedRef.current) setStopBusy(false)
    }
  }, [status?.sessionId, status?.device])

  const clearActionError = useCallback(() => {
    setActionError(null)
    clearMirrorClientStartFailure()
  }, [])

  return {
    status,
    statusError,
    capabilitySnapshot,
    capabilityLoading,
    capabilityError,
    relation,
    startBusy,
    stopBusy,
    actionError,
    clearActionError,
    startMirror,
    stopMirror,
    stopOutcome,
    dismissStopOutcome: dismissMirrorStopOutcome,
  }
}
