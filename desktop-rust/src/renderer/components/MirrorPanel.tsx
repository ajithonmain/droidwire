import { useState } from 'react'
import type { CapabilityId, DeviceContext, MirrorOptions } from '@droidwire/shared'
import { MirrorNavBar } from './MirrorNavBar'
import { useTheme } from '../lib/ThemeContext'
import {
  DEFAULT_MIRROR_OPTIONS,
  getCapability,
  hasVerifiedDeviceKey,
  isCapabilityEnabled,
  mirrorStopOutcomeMessage,
  useMirrorSession,
} from '../hooks/useMirrorSession'

const OPTION_ROWS: { key: Exclude<keyof MirrorOptions, 'quality'>; capabilityId: CapabilityId; label: string; note?: string }[] = [
  { key: 'alwaysOnTop', capabilityId: 'mirror.alwaysOnTop', label: 'Keep the mirror window on top' },
  { key: 'audio', capabilityId: 'mirror.audio', label: 'Play the phone\'s sound on this Mac', note: 'The phone itself is silent meanwhile. Calls are not included.' },
  { key: 'clipboard', capabilityId: 'mirror.clipboard', label: 'Share the clipboard', note: 'What you copy on one side can be pasted on the other.' },
  { key: 'screenOff', capabilityId: 'mirror.screenOff', label: 'Turn the phone\'s screen off while mirroring' },
  { key: 'record', capabilityId: 'mirror.record', label: 'Record to the Droidwire downloads folder', note: 'Saved as a video when the mirror ends.' },
]

export function MirrorPanel({ context }: { context: DeviceContext | null }) {
  const { theme } = useTheme()
  const [options, setOptions] = useState<MirrorOptions>(DEFAULT_MIRROR_OPTIONS)
  const [dismissedSessionGen, setDismissedSessionGen] = useState<number | null>(null)

  const {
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
    dismissStopOutcome,
  } = useMirrorSession(context)

  const state = status?.state ?? 'unavailable'
  const isSessionActive = state === 'starting' || state === 'running' || state === 'stopping'
  const isAnotherDeviceActive = isSessionActive && relation === 'another-device'
  // A start that main has accepted but not yet bound to a phone: say "Starting mirror" generically instead of flashing
  // an unknown-phone warning that is replaced as soon as the real label arrives.
  const isStartingUnbound = state === 'starting' && !status?.device
  const isUnknownSessionDevice = isSessionActive && relation === 'unknown-device' && !isStartingUnbound
  const mirrorCap = getCapability(capabilitySnapshot, 'mirror')
  const mirrorUsable = isCapabilityEnabled(capabilitySnapshot, 'mirror')
  const selectedIdentityVerified = hasVerifiedDeviceKey(capabilitySnapshot?.device)
  const isSelectedIdentityUnverified =
    !!context &&
    context.transport === 'adb' &&
    !capabilityLoading &&
    !capabilityError &&
    !selectedIdentityVerified

  // Only allow starting when:
  // 1. An ADB context is present and capabilities have finished loading
  // 2. The selected phone has a verified non-null `deviceKey`
  // 3. The `mirror` capability is `available`
  // 4. No mirror session is currently starting, running, or stopping, and no start/stop request is in flight
  const canStart =
    !!context &&
    context.transport === 'adb' &&
    !capabilityLoading &&
    !capabilityError &&
    selectedIdentityVerified &&
    mirrorUsable &&
    !isSessionActive &&
    !startBusy &&
    !stopBusy

  // Allow stopping/cancelling whenever a session with a valid sessionId is in `starting` or `running`,
  // even if the `mirrorStart` promise is still pending (`startBusy === true`)!
  const canStop =
    (state === 'starting' || state === 'running') &&
    !!status?.sessionId &&
    !stopBusy

  // Selected phone label comes ONLY from capabilitySnapshot.device.label (never raw serial or session phone)
  const selectedPhoneLabel = !context
    ? 'No phone selected'
    : capabilityLoading
      ? 'Checking selected phone…'
      : capabilitySnapshot?.device?.label
        ? `${capabilitySnapshot.device.label}${capabilitySnapshot.device.trust === 'unverified' || !capabilitySnapshot.device.deviceKey ? ' (unverified identity)' : ''}`
        : 'Selected ADB phone (identity not verified yet)'

  // Session phone label comes ONLY from status.device.label; explicit when identity is unknown/unverified
  const sessionPhoneLabel = status?.device?.label
    ? `${status.device.label}${!status.device.deviceKey || status.device.trust === 'unverified' ? ' (unverified identity)' : ''}`
    : 'Unknown session phone (unverified identity)'

  const showPersistentSessionError =
    state === 'failed' &&
    !!status?.error &&
    dismissedSessionGen !== status.generation

  const badgeConfig = (() => {
    if (isAnotherDeviceActive || isUnknownSessionDevice) {
      return {
        label: `Active on ${sessionPhoneLabel}`,
        bg: theme.surfaceHover,
        border: theme.warning,
        color: theme.warning,
      }
    }
    switch (state) {
      case 'starting':
        return {
          label: isStartingUnbound ? 'Starting mirror…' : `Starting on ${sessionPhoneLabel}…`,
          bg: theme.accentDim,
          border: theme.borderFocus,
          color: theme.accent,
        }
      case 'running':
        return {
          label: `Mirroring ${sessionPhoneLabel}`,
          bg: theme.accentDim,
          border: theme.borderFocus,
          color: theme.accent,
        }
      case 'stopping':
        return {
          label: `Stopping session on ${sessionPhoneLabel}…`,
          bg: theme.surfaceHover,
          border: theme.border,
          color: theme.textSecondary,
        }
      case 'failed':
        return {
          label: 'Mirror failed',
          bg: theme.errorDim,
          border: theme.error,
          color: theme.error,
        }
      case 'idle':
        if (!mirrorUsable) {
          return {
            label: mirrorCap.state === 'unknown' ? 'Capability unverified' : 'Unavailable',
            bg: theme.surfaceHover,
            border: theme.border,
            color: theme.textMuted,
          }
        }
        if (isSelectedIdentityUnverified) {
          return {
            label: 'Identity unverified',
            bg: theme.surfaceHover,
            border: theme.warning,
            color: theme.warning,
          }
        }
        return {
          label: 'Ready to mirror',
          bg: theme.surfaceHover,
          border: theme.border,
          color: theme.textSecondary,
        }
      case 'unavailable':
      default:
        return {
          label: 'Unavailable',
          bg: theme.surfaceHover,
          border: theme.border,
          color: theme.textMuted,
        }
    }
  })()

  return (
    <div
      style={{
        padding: '16px 20px',
        overflowY: 'auto',
        color: theme.textPrimary,
        fontSize: '13px',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <div>
          <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 600, color: theme.textPrimary }}>
            Screen Mirror
          </h3>
          <p style={{ margin: '4px 0 0', fontSize: '12px', color: theme.textSecondary }}>
            See and control the phone in its own window. No app is installed on the phone; a small helper runs there only while you mirror.
          </p>
      </div>

      {/* State and the one main action, always in view */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
        <span
          role="status"
          aria-live="polite"
          data-testid="mirror-state-badge"
          style={{
            padding: '4px 10px',
            borderRadius: '999px',
            fontSize: '12px',
            fontWeight: 600,
            background: badgeConfig.bg,
            border: `1px solid ${badgeConfig.border}`,
            color: badgeConfig.color,
            whiteSpace: 'nowrap',
          }}
        >
          {badgeConfig.label}
        </span>
        {isSessionActive ? (
          <button
            type="button"
            data-testid="mirror-stop-button"
            disabled={!canStop}
            onClick={() => void stopMirror()}
            style={{
              padding: '8px 16px',
              borderRadius: '7px',
              border: `1px solid ${isAnotherDeviceActive || isUnknownSessionDevice ? theme.warning : theme.borderFocus}`,
              background: theme.surfaceHover,
              color: isAnotherDeviceActive || isUnknownSessionDevice ? theme.warning : theme.textPrimary,
              fontWeight: 600,
              fontSize: '13px',
              cursor: canStop ? 'pointer' : 'not-allowed',
              opacity: canStop ? 1 : 0.6,
            }}
          >
            {stopBusy || state === 'stopping'
              ? 'Stopping…'
              : state === 'starting'
                ? isAnotherDeviceActive || isUnknownSessionDevice
                  ? `Cancel startup on ${sessionPhoneLabel}`
                  : 'Cancel startup'
                : isAnotherDeviceActive || isUnknownSessionDevice
                  ? `Stop mirror on ${sessionPhoneLabel}`
                  : 'Stop mirror'}
          </button>
        ) : (
          <button
            type="button"
            data-testid="mirror-start-button"
            disabled={!canStart}
            onClick={() => void startMirror(options)}
            style={{
              padding: '8px 16px',
              borderRadius: '7px',
              border: `1px solid ${canStart ? theme.borderFocus : theme.border}`,
              background: canStart ? theme.accentDim : theme.inputBg,
              color: canStart ? theme.accent : theme.textMuted,
              fontWeight: 600,
              fontSize: '13px',
              cursor: canStart ? 'pointer' : 'not-allowed',
              opacity: canStart ? 1 : 0.65,
            }}
          >
            {startBusy ? 'Starting…' : 'Start mirror'}
          </button>
        )}
      </div>

      {/* Identity Summary Card */}
      <div
        style={{
          padding: '10px 12px',
          borderRadius: '8px',
          background: theme.surfaceHover,
          border: `1px solid ${theme.border}`,
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
          fontSize: '12px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
          <span style={{ color: theme.textMuted }}>Selected phone</span>
          <span data-testid="mirror-selected-phone" style={{ color: theme.textPrimary, fontWeight: 500 }}>
            {selectedPhoneLabel}
          </span>
        </div>
        {isSessionActive && !isStartingUnbound && (
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ color: theme.textMuted }}>Active mirror session phone</span>
            <span data-testid="mirror-session-phone" style={{ color: theme.textPrimary, fontWeight: 600 }}>
              {sessionPhoneLabel}
            </span>
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
          <span style={{ color: theme.textMuted }}>Mirroring by</span>
          <span style={{ color: theme.textSecondary }}>
            {capabilitySnapshot?.helperVersion
              ? `scrcpy ${capabilitySnapshot.helperVersion}${capabilitySnapshot.helperServerVerified ? ' (verified)' : ''}`
              : 'Not available'}
          </span>
        </div>
      </div>

      {/* Explicit Another-Device-Active or Unverified-Session-Identity Banner */}
      {(isAnotherDeviceActive || isUnknownSessionDevice) && (
        <div
          role="region"
          aria-label={isAnotherDeviceActive ? 'Another phone is currently mirroring' : 'Active session phone identity could not be verified'}
          data-testid="mirror-another-device-banner"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.surfaceHover,
            border: `1px solid ${theme.warning}`,
            color: theme.textPrimary,
            fontSize: '12px',
          }}
        >
          <div style={{ fontWeight: 600, color: theme.warning, marginBottom: '4px' }}>
            {isAnotherDeviceActive
              ? `Another phone is currently mirroring (${sessionPhoneLabel})`
              : `Active mirror session has an unverified phone identity (${sessionPhoneLabel})`}
          </div>
          <div style={{ color: theme.textSecondary }}>
            {isAnotherDeviceActive ? (
              <>
                Only one mirror session can run at a time. Stop the active session on{' '}
                <strong>{sessionPhoneLabel}</strong> before starting a mirror for the currently selected phone.
              </>
            ) : (
              <>
                Droidwire cannot confirm that the running mirror belongs to the selected phone. Stop it before starting a new one.
              </>
            )}
          </div>
        </div>
      )}

      {/* Unavailable / Unknown Capability or Unverified Selected Identity Reason Notice */}
      {!isSessionActive && (state === 'unavailable' || !mirrorUsable || isSelectedIdentityUnverified) && (
        <div
          role="status"
          data-testid="mirror-unavailable-notice"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.surfaceHover,
            border: `1px solid ${state !== 'unavailable' && mirrorUsable && isSelectedIdentityUnverified ? theme.warning : theme.border}`,
            color: theme.textSecondary,
            fontSize: '12px',
          }}
        >
          <div style={{ fontWeight: 600, color: state !== 'unavailable' && mirrorUsable && isSelectedIdentityUnverified ? theme.warning : theme.textPrimary, marginBottom: '2px' }}>
            {state !== 'unavailable' && mirrorUsable && isSelectedIdentityUnverified
              ? 'This phone could not be identified'
              : mirrorCap.state === 'unknown'
                ? 'Checking whether this phone can be mirrored'
                : 'Mirroring is not available right now'}
          </div>
          <div>
            {state !== 'unavailable' && mirrorUsable && isSelectedIdentityUnverified
              ? 'This phone does not report a usable serial number, so Droidwire cannot be sure it would mirror the right phone.'
              : status?.reason || mirrorCap.reason || 'Mirroring is not available for this phone.'}
          </div>
        </div>
      )}

      {/* Post-stop outcome: only for a stop that ended by force; bound to the completed session, never claims a clean stop */}
      {!isSessionActive && stopOutcome && (
        <div
          role="status"
          aria-live="polite"
          data-testid="mirror-stop-outcome"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.surfaceHover,
            border: `1px solid ${theme.warning}`,
            color: theme.textSecondary,
            fontSize: '12px',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '10px',
          }}
        >
          <div>{mirrorStopOutcomeMessage(stopOutcome)}</div>
          <button
            type="button"
            aria-label="Dismiss force-stop notice"
            onClick={() => {
              // The notice unmounts with this click; move focus to the start button (or the active tab) first.
              const start = document.querySelector<HTMLButtonElement>('[data-testid="mirror-start-button"]')
              if (start && !start.disabled) start.focus()
              else document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
              dismissStopOutcome()
            }}
            style={{
              background: 'none',
              border: 'none',
              color: theme.textSecondary,
              cursor: 'pointer',
              fontSize: '11px',
              fontWeight: 600,
              padding: '2px 4px',
              flexShrink: 0,
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Active Session Progress / Status Banner */}
      {state === 'starting' && !isAnotherDeviceActive && !isUnknownSessionDevice && (
        <div
          role="status"
          aria-live="polite"
          data-testid="mirror-starting-banner"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.accentDim,
            border: `1px solid ${theme.borderFocus}`,
            color: theme.textPrimary,
            fontSize: '12px',
          }}
        >
          Starting mirror session{isStartingUnbound ? '' : <> for <strong>{sessionPhoneLabel}</strong></>}… The phone may need to be unlocked.
        </div>
      )}

      {state === 'running' && !isAnotherDeviceActive && !isUnknownSessionDevice && (
        <div
          role="status"
          aria-live="polite"
          data-testid="mirror-running-banner"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.accentDim,
            border: `1px solid ${theme.borderFocus}`,
            color: theme.textPrimary,
            fontSize: '12px',
          }}
        >
          Mirroring is active on <strong>{sessionPhoneLabel}</strong>. Close the mirror window or click <strong>Stop mirror</strong> to end it.
          <div data-testid="mirror-help" style={{ marginTop: '4px', color: theme.textSecondary }}>
            Click to tap, drag to swipe, scroll, and type in the mirror window. Right-click is Back, middle-click is Home. Files dropped
            on that window are copied to the phone, and APKs are installed.
          </div>
        </div>
      )}

      {state === 'stopping' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="mirror-stopping-banner"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.surfaceHover,
            border: `1px solid ${theme.border}`,
            color: theme.textSecondary,
            fontSize: '12px',
          }}
        >
          Stopping mirror session on <strong>{sessionPhoneLabel}</strong>…
        </div>
      )}

      {/* What became of a recording */}
      {(state === 'idle' || state === 'failed') && status?.reason && (
        <div role="status" data-testid="mirror-recording-result" style={{ padding: '10px 12px', borderRadius: '8px', background: theme.surfaceHover, border: `1px solid ${theme.border}`, color: theme.textSecondary, fontSize: '12px' }}>
          {status.reason}
        </div>
      )}

      {/* Navigation for the running session, bound to that session's id */}
      {state === 'running' && status?.sessionId && !isAnotherDeviceActive && !isUnknownSessionDevice && (
        <MirrorNavBar sessionId={status.sessionId} />
      )}

      {/* Persistent Error Banner (Session Failure or Start/Stop/Capability Error) */}
      {(showPersistentSessionError || actionError || capabilityError || statusError) && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="mirror-error-alert"
          style={{
            padding: '10px 12px',
            borderRadius: '8px',
            background: theme.errorDim,
            border: `1px solid ${theme.error}`,
            color: theme.error,
            fontSize: '12px',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '10px',
          }}
        >
          <div>
            <div style={{ fontWeight: 600, marginBottom: '2px' }}>
              {showPersistentSessionError && status?.device?.label
                ? `Mirror session failed on ${status.device.label}`
                : actionError && capabilitySnapshot?.device?.label
                  ? `Mirror error on ${capabilitySnapshot.device.label}`
                  : 'Mirror error'}
            </div>
            <div>
              {actionError?.message ||
                (showPersistentSessionError ? status?.error?.message : '') ||
                capabilityError?.message ||
                statusError}
            </div>
          </div>
          {(actionError || showPersistentSessionError) && (
            <button
              type="button"
              aria-label="Dismiss mirror error"
              onClick={() => {
                clearActionError()
                if (status) setDismissedSessionGen(status.generation)
              }}
              style={{
                background: 'none',
                border: 'none',
                color: theme.error,
                cursor: 'pointer',
                fontSize: '11px',
                fontWeight: 600,
                padding: '2px 4px',
                flexShrink: 0,
              }}
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      {/* Presets & Capability-Gated Options */}
      <fieldset
        disabled={!canStart}
        style={{
          border: `1px solid ${theme.border}`,
          borderRadius: '8px',
          padding: '12px',
          margin: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
        }}
      >
        <legend style={{ fontSize: '12px', fontWeight: 600, color: theme.textSecondary, padding: '0 4px' }}>
          Options
        </legend>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
          <label htmlFor="mirror-quality-select" style={{ fontWeight: 500, color: theme.textPrimary }}>
            Quality preset
          </label>
          <select
            id="mirror-quality-select"
            value={options.quality}
            disabled={!canStart}
            onChange={e => setOptions(o => ({ ...o, quality: e.target.value as MirrorOptions['quality'] }))}
            style={{
              background: theme.inputBg,
              color: theme.textPrimary,
              border: `1px solid ${theme.border}`,
              borderRadius: '6px',
              padding: '5px 8px',
              fontSize: '12px',
            }}
          >
            <option value="low">Low · 1024 px / 30 fps</option>
            <option value="balanced">Balanced · 1600 px / 60 fps</option>
            <option value="high">High · 1920 px / 60 fps</option>
          </select>
        </div>

        {OPTION_ROWS.map(row => {
          const optionSupported = isCapabilityEnabled(capabilitySnapshot, row.capabilityId)
          const rowDisabled = !canStart || !optionSupported
          const checked = optionSupported ? options[row.key] : false
          const reasonText = optionSupported ? row.note : getCapability(capabilitySnapshot, row.capabilityId).reason

          return (
            <div
              key={row.key}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                opacity: optionSupported ? 1 : 0.65,
              }}
            >
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  cursor: rowDisabled ? 'not-allowed' : 'pointer',
                  color: theme.textPrimary,
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={rowDisabled}
                  onChange={e => setOptions(o => ({ ...o, [row.key]: e.target.checked }))}
                />
                <span>{row.label}</span>
              </label>
              {reasonText && (
                <span style={{ fontSize: '11px', color: theme.textMuted, paddingLeft: '22px' }}>
                  {reasonText}
                </span>
              )}
            </div>
          )
        })}
      </fieldset>
    </div>
  )
}
