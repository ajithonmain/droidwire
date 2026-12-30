import { useEffect, useState } from 'react'
import type { MirrorSessionStatus } from '@droidwire/shared'
import { useTheme } from '../lib/ThemeContext'
import { watchMirrorStatus } from '../lib/mirrorStatus'
import { getDeviceContext } from '../lib/deviceContext'
import {
  clearMirrorClientStartFailure,
  clearMirrorClientStartFailureIfPhoneChanged,
  clearMirrorClientStartFailureIfSessionAdvanced,
  clearMirrorStopOutcomeIfPhoneChanged,
  dismissMirrorStopOutcome,
  getActiveMirrorClientStartFailure,
  getMirrorStopOutcome,
  mirrorStopOutcomeMessage,
  MIRROR_STOP_OUTCOME_EVENT,
  observeMirrorStatusForStopOutcome,
  type MirrorStopOutcome,
  isStopTargetStillActive,
  MIRROR_CLIENT_START_FAILURE_EVENT,
  MIRROR_CLIENT_STOP_FAILURE_EVENT,
  type MirrorClientStartFailureDetail,
  type MirrorClientStopFailureDetail,
} from '../hooks/useMirrorSession'

export interface MirrorStatusPillProps {
  /** Opens Device Tools (preferably on the Mirror tab) so the user can inspect or manage the session. */
  onOpen: () => void
}

/**
 * Persistent top-bar status pill for active or failed mirror sessions and
 * request/session-bound start/stop failures that settle after the dialog closes.
 * Always displays the session's bound `status.device.label` (or the request-bound
 * phone label for an unmounted start failure, never raw serial). Uses `watchMirrorStatus`
 * so late initial snapshots with an older `generation` are ignored.
 */
export function MirrorStatusPill({ onOpen }: MirrorStatusPillProps) {
  const { theme } = useTheme()
  const [status, setStatus] = useState<MirrorSessionStatus | null>(null)
  const [stopping, setStopping] = useState(false)
  const [stopFailure, setStopFailure] = useState<{ sessionId: string; message: string } | null>(null)
  const [startFailure, setStartFailure] = useState<MirrorClientStartFailureDetail | null>(() =>
    getActiveMirrorClientStartFailure(getDeviceContext()?.serial ?? null, null),
  )
  const [dismissedGen, setDismissedGen] = useState<number | null>(null)
  const [stopOutcome, setStopOutcome] = useState<MirrorStopOutcome | null>(() =>
    getMirrorStopOutcome(getDeviceContext()?.serial ?? null),
  )

  useEffect(() => {
    const unsubscribe = watchMirrorStatus(
      window.droidwire,
      next => {
        setStatus(next)
        clearMirrorClientStartFailureIfSessionAdvanced(next)
        observeMirrorStatusForStopOutcome(next, getDeviceContext()?.serial ?? null)
        if (next.state !== 'starting' && next.state !== 'running') {
          setStopping(false)
          setStopFailure(null)
        } else {
          setStopFailure(prev => (prev && prev.sessionId === next.sessionId ? prev : null))
        }
        setStartFailure(prev => {
          if (!prev) return null
          if (
            next.state === 'starting' ||
            next.state === 'running' ||
            next.state === 'stopping' ||
            next.state === 'failed' ||
            next.generation > prev.baseGeneration
          ) {
            return null
          }
          return prev
        })
      },
      () => {},
    )

    const handleClientStopFailure = (e: Event) => {
      const detail = (e as CustomEvent<MirrorClientStopFailureDetail>).detail
      if (!detail || typeof detail.sessionId !== 'string' || !detail.sessionId || typeof detail.message !== 'string' || !detail.message) {
        return
      }
      setStopFailure({ sessionId: detail.sessionId, message: detail.message })
    }

    const handleClientStartFailure = (e: Event) => {
      const detail = (e as CustomEvent<MirrorClientStartFailureDetail | null>).detail
      if (!detail) {
        setStartFailure(null)
        return
      }
      if (typeof detail.serial !== 'string' || !detail.serial || typeof detail.message !== 'string' || !detail.message) {
        return
      }
      const currentSerial = getDeviceContext()?.serial ?? null
      if (!currentSerial || detail.serial !== currentSerial) {
        setStartFailure(null)
        return
      }
      setStartFailure(detail)
    }

    const handleStopOutcome = (e: Event) => {
      setStopOutcome((e as CustomEvent<MirrorStopOutcome | null>).detail ?? null)
    }

    window.addEventListener(MIRROR_CLIENT_STOP_FAILURE_EVENT, handleClientStopFailure)
    window.addEventListener(MIRROR_CLIENT_START_FAILURE_EVENT, handleClientStartFailure)
    window.addEventListener(MIRROR_STOP_OUTCOME_EVENT, handleStopOutcome)
    return () => {
      window.removeEventListener(MIRROR_STOP_OUTCOME_EVENT, handleStopOutcome)
      unsubscribe()
      window.removeEventListener(MIRROR_CLIENT_STOP_FAILURE_EVENT, handleClientStopFailure)
      window.removeEventListener(MIRROR_CLIENT_START_FAILURE_EVENT, handleClientStartFailure)
    }
  }, [])

  // Whenever App re-renders on device/transport change, clear any request-bound start failure
  // if the selected phone changed so start failure feedback never leaks to another phone.
  const activeSerial = getDeviceContext()?.serial ?? null
  useEffect(() => {
    clearMirrorStopOutcomeIfPhoneChanged(activeSerial)
    if (activeSerial !== null) {
      clearMirrorClientStartFailureIfPhoneChanged(activeSerial)
    }
    setStartFailure(prev => {
      if (!prev) return null
      if (!activeSerial || prev.serial !== activeSerial) return null
      return prev
    })
  })

  if (!status && !startFailure) return null

  const state = status?.state ?? 'idle'
  const sessionId = status?.sessionId ?? null
  const device = status?.device ?? null
  const generation = status?.generation ?? 0

  const isActive = state === 'starting' || state === 'running' || state === 'stopping'
  const isFailed = state === 'failed' && dismissedGen !== generation
  const activeStopError =
    stopFailure && sessionId && stopFailure.sessionId === sessionId ? stopFailure.message : ''
  const activeStartError =
    !isActive &&
    !isFailed &&
    startFailure &&
    activeSerial &&
    startFailure.serial === activeSerial &&
    generation <= startFailure.baseGeneration
      ? startFailure.message
      : ''

  const outcome =
    !isActive && !isFailed && !activeStopError && !activeStartError && stopOutcome && activeSerial === stopOutcome.serial
      ? stopOutcome
      : null

  if (!isActive && !isFailed && !activeStopError && !activeStartError && !outcome) return null

  // No label until main reports the bound phone: never show a placeholder name that is replaced a moment later.
  const phoneName = device?.label
    ? `${device.label}${!device.deviceKey || device.trust === 'unverified' ? ' (unverified)' : ''}`
    : startFailure?.deviceLabel || null
  const phoneSuffix = phoneName ? ` · ${phoneName}` : ''
  const onPhone = phoneName ? ` on ${phoneName}` : ''

  const showErrorTone = isFailed || !!activeStopError || !!activeStartError

  const labelText = activeStopError
    ? `${activeStopError} · Open Mirror`
    : activeStartError
      ? `${activeStartError} · Open Mirror`
      : outcome
        ? mirrorStopOutcomeMessage(outcome)
        : state === 'starting'
          ? `Starting mirror${phoneSuffix}`
          : state === 'running'
            ? `Mirroring${phoneSuffix}`
            : state === 'stopping'
              ? `Stopping mirror${phoneSuffix}`
              : `Mirror failed${phoneSuffix}`

  const canStop = (state === 'starting' || state === 'running') && !!sessionId && !stopping

  const handleStop = async () => {
    if (!canStop || !sessionId) return
    const targetSessionId = sessionId
    setStopping(true)
    setStopFailure(null)
    try {
      const next = await window.droidwire.mirrorStop(targetSessionId)
      setStatus(prev => (!prev || next.generation > prev.generation ? next : prev))
      if (isStopTargetStillActive(targetSessionId, next)) {
        setStopFailure({
          sessionId: targetSessionId,
          message: `Could not stop mirror${onPhone}`,
        })
      }
    } catch {
      setStopFailure({
        sessionId: targetSessionId,
        message: `Could not stop mirror${onPhone}`,
      })
    } finally {
      setStopping(false)
    }
  }

  return (
    <div
      role={showErrorTone ? 'alert' : 'status'}
      aria-live={showErrorTone ? 'assertive' : 'polite'}
      data-testid="mirror-status-pill"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '26px',
        padding: '0 8px',
        borderRadius: '999px',
        background: showErrorTone ? theme.errorDim : outcome ? theme.surfaceHover : theme.accentDim,
        border: `1px solid ${showErrorTone ? theme.error : outcome ? theme.warning : theme.borderFocus}`,
        color: showErrorTone ? theme.error : outcome ? theme.warning : theme.accent,
        fontSize: '12px',
        fontWeight: 600,
        flexShrink: 0,
      }}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${labelText} — Open Mirror settings`}
        style={{
          background: 'none',
          border: 'none',
          padding: 0,
          color: 'inherit',
          font: 'inherit',
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: '7px',
            height: '7px',
            borderRadius: '50%',
            background: showErrorTone ? theme.error : outcome ? theme.warning : theme.accent,
          }}
        />
        <span>{labelText}</span>
      </button>

      {canStop && (
        <button
          type="button"
          onClick={() => void handleStop()}
          aria-label={state === 'starting' ? `Cancel mirror startup${onPhone}` : `Stop mirror${onPhone}`}
          style={{
            background: theme.surface,
            border: `1px solid ${theme.border}`,
            borderRadius: '999px',
            color: theme.textPrimary,
            fontSize: '11px',
            fontWeight: 600,
            padding: '1px 7px',
            cursor: 'pointer',
          }}
        >
          {state === 'starting' ? 'Cancel' : 'Stop'}
        </button>
      )}

      {outcome && (
        <button
          type="button"
          onClick={() => {
            // The button is about to unmount; hand focus to the header Device tools button so it is not dropped.
            document.querySelector<HTMLElement>('button[data-tip="Device tools"]')?.focus()
            dismissMirrorStopOutcome()
          }}
          aria-label="Dismiss force-stop notice"
          style={{
            background: 'none',
            border: 'none',
            color: 'inherit',
            fontSize: '11px',
            fontWeight: 600,
            padding: '0 2px',
            cursor: 'pointer',
          }}
        >
          ×
        </button>
      )}

      {(isFailed || activeStopError || activeStartError) && (
        <button
          type="button"
          onClick={() => {
            setStopFailure(null)
            if (activeStartError) {
              setStartFailure(null)
              clearMirrorClientStartFailure()
            }
            if (isFailed) setDismissedGen(generation)
          }}
          aria-label="Dismiss mirror failure pill"
          style={{
            background: 'none',
            border: 'none',
            color: 'inherit',
            fontSize: '11px',
            fontWeight: 600,
            padding: '0 2px',
            cursor: 'pointer',
          }}
        >
          ×
        </button>
      )}
    </div>
  )
}
