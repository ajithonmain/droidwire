import { useState } from 'react'
import type { CapabilityId, DeviceContext, MirrorOptions } from '@droidwire/shared'
import { MirrorNavBar } from '../components/MirrorNavBar'
import { Group, Notice, Page, Row, Segments, SwitchRow } from '../lib/ui'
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
  { key: 'screenOff', capabilityId: 'mirror.screenOff', label: 'Turn the phone\'s screen off while mirroring' },
]

const QUALITY: Record<MirrorOptions['quality'], string> = { low: '1024 px, 30 fps', balanced: '1600 px, 60 fps', high: '1920 px, 60 fps' }

export function Mirror({ context }: { context: DeviceContext | null }) {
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

  const elsewhere = isAnotherDeviceActive || isUnknownSessionDevice
  const label = (): string => {
    if (elsewhere) return `Active on ${sessionPhoneLabel}`
    switch (state) {
      case 'starting': return isStartingUnbound ? 'Starting mirror…' : `Starting on ${sessionPhoneLabel}…`
      case 'running': return `Mirroring ${sessionPhoneLabel}`
      case 'stopping': return `Stopping on ${sessionPhoneLabel}…`
      case 'failed': return 'Mirror failed'
      case 'idle':
        if (!mirrorUsable) return mirrorCap.state === 'unknown' ? 'Checking…' : 'Unavailable'
        return isSelectedIdentityUnverified ? 'Identity unverified' : 'Ready to mirror'
      default: return 'Unavailable'
    }
  }
  const stopLabel = stopBusy || state === 'stopping' ? 'Stopping…' : `${state === 'starting' ? 'Cancel Startup' : 'Stop Mirror'}${elsewhere ? ` on ${sessionPhoneLabel}` : ''}`

  return (
    <Page title="Mirror" status={<span role="status" data-testid="mirror-state-badge">{label()}</span>}
      actions={isSessionActive
        ? <button type="button" className="btn bad" data-testid="mirror-stop-button" disabled={!canStop} onClick={() => void stopMirror()}>{stopLabel}</button>
        : <button type="button" className="btn go" data-testid="mirror-start-button" disabled={!canStart} onClick={() => void startMirror(options)}>{startBusy ? 'Starting…' : 'Start Mirror'}</button>}>

      {elsewhere && <Notice kind="warn" testId="mirror-another-device-banner"
        title={isAnotherDeviceActive ? `Another phone is currently mirroring (${sessionPhoneLabel})` : `The running mirror belongs to an unverified phone (${sessionPhoneLabel})`}>
        {isAnotherDeviceActive
          ? <>Only one mirror can run at a time. Stop the one on <strong>{sessionPhoneLabel}</strong> before starting another.</>
          : 'Droidwire cannot confirm that the running mirror belongs to the selected phone. Stop it before starting a new one.'}
      </Notice>}

      {!isSessionActive && (state === 'unavailable' || !mirrorUsable || isSelectedIdentityUnverified) && (
        state !== 'unavailable' && mirrorUsable
          ? <Notice kind="warn" testId="mirror-unavailable-notice" title="This phone could not be identified">This phone does not report a usable serial number, so Droidwire cannot be sure it would mirror the right phone.</Notice>
          : <Notice testId="mirror-unavailable-notice" title={mirrorCap.state === 'unknown' ? 'Checking whether this phone can be mirrored' : 'Mirroring is not available right now'}>
            {status?.reason || mirrorCap.reason || 'Mirroring is not available for this phone.'}</Notice>)}

      {/* Only for a stop that ended by force; it never claims a clean stop */}
      {!isSessionActive && stopOutcome && <Notice kind="warn" testId="mirror-stop-outcome" dismissLabel="Dismiss force-stop notice" onDismiss={() => {
        // The notice goes away with this click; the focus moves to the start button first
        document.querySelector<HTMLButtonElement>('[data-testid="mirror-start-button"]')?.focus()
        dismissStopOutcome()
      }}>{mirrorStopOutcomeMessage(stopOutcome)}</Notice>}

      {(showPersistentSessionError || actionError || capabilityError || statusError) && <Notice kind="bad" testId="mirror-error-alert" dismissLabel="Dismiss mirror error"
        title={showPersistentSessionError && status?.device?.label ? `Mirror failed on ${status.device.label}`
          : actionError && capabilitySnapshot?.device?.label ? `Mirror error on ${capabilitySnapshot.device.label}` : 'Mirror error'}
        onDismiss={actionError || showPersistentSessionError ? () => { clearActionError(); if (status) setDismissedSessionGen(status.generation) } : undefined}>
        {actionError?.message || (showPersistentSessionError ? status?.error?.message : '') || capabilityError?.message || statusError}
      </Notice>}

      {state === 'starting' && !elsewhere && <Notice testId="mirror-starting-banner">The phone may need to be unlocked.</Notice>}

      {status?.recorded && <Notice testId="mirror-recording-result">{status.recorded}</Notice>}

      {state === 'running' && !elsewhere && <div data-testid="mirror-running-banner">
        <Group title="Controls" note={<span data-testid="mirror-help">Click to tap, drag to swipe, scroll, and type in the mirror window. Right-click is Back, middle-click is Home. Files dropped
          on that window are copied to the phone, and APKs are installed. A recording goes to the download folder, with sound when it plays on this Mac.</span>}>
          {status?.sessionId && <MirrorNavBar sessionId={status.sessionId} recording={status.recording} />}
        </Group>
      </div>}

      <Group title="Options" note={isSessionActive ? 'Options can be changed while no mirror is running.' : undefined}>
        <Row title="Quality" sub={QUALITY[options.quality]}>
          <Segments<MirrorOptions['quality']> label="Quality" value={options.quality} disabled={!canStart} onChange={quality => setOptions(o => ({ ...o, quality }))} options={[['low', 'Low'], ['balanced', 'Balanced'], ['high', 'High']]} />
        </Row>
        {OPTION_ROWS.map(row => {
          const supported = isCapabilityEnabled(capabilitySnapshot, row.capabilityId)
          return <SwitchRow key={row.key} title={row.label} sub={(supported ? row.note : getCapability(capabilitySnapshot, row.capabilityId).reason) ?? undefined}
            checked={supported && options[row.key]} disabled={!canStart || !supported} onChange={on => setOptions(o => ({ ...o, [row.key]: on }))} />
        })}
      </Group>

      <Group title="About" note="No app is installed on the phone. A small helper runs there only while you mirror.">
        <Row title="Selected phone"><span className="second cut" data-testid="mirror-selected-phone">{selectedPhoneLabel}</span></Row>
        {isSessionActive && !isStartingUnbound && <Row title="Mirrored phone"><span className="second cut" data-testid="mirror-session-phone">{sessionPhoneLabel}</span></Row>}
        <Row title="Mirroring by"><span className="second">{capabilitySnapshot?.helperVersion
          ? `scrcpy ${capabilitySnapshot.helperVersion}${capabilitySnapshot.helperServerVerified ? ' (verified)' : ''}` : 'Not available'}</span></Row>
      </Group>
    </Page>
  )
}
