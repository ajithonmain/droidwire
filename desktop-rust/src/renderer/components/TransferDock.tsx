import { useEffect, useRef, useState } from 'react'
import type { JobRestartOptions, JobsStatus, JobSummary, TransferProgress } from '@droidwire/shared'
import { formatLeft, formatPercent, formatSpeed } from '../lib/format'
import { shortReason, detailText } from '../lib/transferText'
import { useTheme } from '../lib/ThemeContext'
import { CHECKING_LABEL, CHECKING_STATUS_TEXT, CHECK_AGAIN_LABEL, DISCARD_NOTE_TEXT, RECHECK_NEEDED_TEXT, isRecheckInFlight, jobChecksumStatusProps, jobHasRetainedOriginal, jobNeedsRecheck, jobRestartable, scrubHashes } from '../lib/checksumStatus'
import { ChecksumStatus, RetainedOriginalNotice } from './ChecksumStatus'

// One floating pill for everything about transfers. It overlays the window's bottom-right corner, so the file list keeps
// the whole window. The pill changes colour with what needs the user (active, failed, unfinished); opened, it becomes a
// compact card with one-line rows: needs attention, in progress, finished.

interface Props {
  transfers: TransferProgress[]
  unfinished: JobSummary[]
  status: JobsStatus | null
  errors: Record<string, string>
  onDismiss: (id: string) => void
  onCancel: (id: string) => void
  onPause: (id: string) => void
  onResume: (id: string) => void
  canPause: (t: TransferProgress) => boolean
  onReorder: (id: string, dir: 'up' | 'down') => void
  onRetry: (t: TransferProgress) => void
  onRestart: (id: string, options?: JobRestartOptions) => void
  /** May return a promise; the control stays disabled until it settles. */
  onDiscard: (id: string) => void | Promise<void>
  /** Check the kept file again (no phone). May return a promise; the control stays busy until it settles. */
  onRecheck: (id: string) => void | Promise<void>
  onOpenDownloads: () => void
  onReveal: (filePath: string) => void
}

const OPEN_KEY = 'droidwire.transferDock.open'
const readOpen = (): boolean => { try { return localStorage.getItem(OPEN_KEY) === '1' } catch { return false } }
const writeOpen = (v: boolean): void => { try { localStorage.setItem(OPEN_KEY, v ? '1' : '0') } catch { /* optional convenience */ } }

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 120ms' }}>
      <path d="M4 2l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function XIcon() {
  return <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
}

function StopIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

function PauseIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><rect x="4.5" y="3.5" width="2.4" height="9" rx="0.8" /><rect x="9.1" y="3.5" width="2.4" height="9" rx="0.8" /></svg>
}

function PlayIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M5.2 3.6v8.8c0 .5.5.8.9.5l6.6-4.4c.4-.3.4-.8 0-1L6.1 3.1c-.4-.3-.9 0-.9.5z" /></svg>
}

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
      <path d="M1.8 4.6c0-.8.6-1.4 1.4-1.4h2.6l1.3 1.5h5.7c.8 0 1.4.6 1.4 1.4v5.3c0 .8-.6 1.4-1.4 1.4H3.2c-.8 0-1.4-.6-1.4-1.4V4.6z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  )
}

function Arrow({ up }: { up: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
      <path d={up ? 'M6 9.5v-7M3 5l3-2.5L9 5' : 'M6 2.5v7M3 7l3 2.5L9 7'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function TransferDock(p: Props) {
  const { theme } = useTheme()
  const [open, setOpen] = useState(readOpen)
  const toggle = () => setOpen(o => { writeOpen(!o); return !o })
  const scheduled = useRef<Set<string>>(new Set())
  const [discarding, setDiscarding] = useState<ReadonlySet<string>>(new Set())
  const rootRef = useRef<HTMLDivElement>(null)
  const focusIndex = useRef<number | null>(null)
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set())
  const checkingRef = useRef<Set<string>>(new Set())
  const recheckFocus = useRef<number | null>(null)
  // The ref answers a second activation in the same tick; the state only drives rendering
  const startRecheck = (id: string, row: Element | null) => {
    if (checkingRef.current.has(id)) return
    checkingRef.current.add(id)
    setChecking(new Set(checkingRef.current))
    const all = [...(rootRef.current?.querySelectorAll('button[data-discard]') ?? [])]
    const mine = row?.querySelector('button[data-discard]') ?? null
    recheckFocus.current = mine ? all.indexOf(mine) : null
    Promise.resolve()
      .then(() => p.onRecheck(id))
      .catch(() => { /* the owner reports a refusal through errors */ })
      .finally(() => { checkingRef.current.delete(id); setChecking(new Set(checkingRef.current)) })
  }
  const startDiscard = (id: string) => {
    if (discarding.has(id)) return
    // Remember where focus was so it can move to a neighbour if this row leaves
    const all = [...(rootRef.current?.querySelectorAll('button[data-discard]') ?? [])]
    focusIndex.current = document.activeElement && all.includes(document.activeElement) ? all.indexOf(document.activeElement) : null
    setDiscarding(prev => new Set(prev).add(id))
    Promise.resolve()
      .then(() => p.onDiscard(id))
      .catch(() => { /* the owner reports a refusal through errors */ })
      .finally(() => setDiscarding(prev => { const next = new Set(prev); next.delete(id); return next }))
  }

  // After a discard the row may be gone and its focused button with it: keep keyboard focus inside the dock
  useEffect(() => {
    const idx = focusIndex.current
    if (idx === null) return
    focusIndex.current = null
    const active = document.activeElement
    if (active && active !== document.body) return
    const all = [...(rootRef.current?.querySelectorAll<HTMLElement>('button[data-discard]') ?? [])]
    const target = all[Math.min(idx, all.length - 1)] ?? rootRef.current?.querySelector<HTMLElement>('button[aria-expanded]')
    target?.focus()
  }, [p.unfinished])

  // The Check again button leaves when the check completes the job: if focus fell to the page, put it back in the row
  useEffect(() => {
    const idx = recheckFocus.current
    if (idx === null || checkingRef.current.size > 0) return
    const active = document.activeElement
    if (!active || active === document.body) {
      const all = [...(rootRef.current?.querySelectorAll<HTMLElement>('button[data-discard]') ?? [])]
      const target = all[Math.min(Math.max(idx, 0), all.length - 1)] ?? rootRef.current?.querySelector<HTMLElement>('button[aria-expanded]')
      target?.focus()
    }
    recheckFocus.current = null
  }, [p.unfinished, checking])

  // Finished and cancelled entries leave the list by themselves
  useEffect(() => {
    for (const t of p.transfers) {
      if ((t.status === 'done' || t.status === 'cancelled') && !scheduled.current.has(t.id)) {
        scheduled.current.add(t.id)
        setTimeout(() => { p.onDismiss(t.id); scheduled.current.delete(t.id) }, 5000)
      }
    }
  }, [p.transfers, p.onDismiss])

  const running = p.transfers.filter(t => t.status === 'active' || t.status === 'pending' || t.status === 'paused' || t.status === 'cancelling')
  const failed = p.transfers.filter(t => t.status === 'error')
  const finished = p.transfers.filter(t => t.status === 'done' || t.status === 'cancelled')
  const active = p.transfers.filter(t => t.status === 'active')
  const attention = failed.length + p.unfinished.length
  const speed = active.reduce((n, t) => n + t.speedBps, 0)
  const totalBytes = active.reduce((n, t) => n + t.totalBytes, 0)
  const doneBytes = active.reduce((n, t) => n + t.transferredBytes, 0)
  // Queued transfers do not know their size until they start, so a whole-queue estimate would be a guess: say how many
  // are waiting instead, and give a time only when every running entry has a known size.
  const sizesKnown = running.length > 0 && running.every(t => t.totalBytes > 0)
  const waiting = running.length - active.length
  const overall = [
    formatSpeed(speed),
    sizesKnown ? formatLeft(running.reduce((n, t) => n + Math.max(0, t.totalBytes - t.transferredBytes), 0), speed) : waiting > 0 ? `${waiting} waiting` : '',
  ].filter(x => x && x !== '-').join('  \u00b7  ')
  const warnOnly = !!p.status?.warning && attention === 0

  if (p.transfers.length === 0 && p.unfinished.length === 0 && !p.status?.warning) return null

  const chip = (text: string, color: string) => (
    <span style={{ fontSize: '12px', color, whiteSpace: 'nowrap' }}>{text}</span>
  )
  // Small bordered push button, like a macOS toolbar/inspector control. `emphasis` only brightens the label.
  const link = (_color: string, disabled = false, emphasis = false) => ({
    fontSize: '11px', lineHeight: '16px', padding: '1px 8px', borderRadius: '5px', whiteSpace: 'nowrap', flexShrink: 0,
    border: `0.5px solid ${theme.border}`, background: theme.surfaceHover,
    color: disabled ? theme.textMuted : emphasis ? theme.textPrimary : theme.textMuted, cursor: disabled ? 'default' : 'pointer',
    fontFamily: 'inherit',
  } as const)

  const rowBase = { display: 'flex', alignItems: 'center', gap: '10px', minHeight: '28px', padding: '2px 0', borderBottom: `0.5px solid ${theme.border}` } as const
  const nameStyle = { fontSize: '13px', color: theme.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '0 1 32%', minWidth: 0 } as const
  const noteStyle = (color: string) => ({ fontSize: '12px', color, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 } as const)
  const kind = (d: string) => <span style={{ fontSize: '11px', color: theme.textMuted, width: '18px', flexShrink: 0 }}>{d}</span>
  // Icon-only control, like a macOS toolbar button: no border until hovered, label and tooltip for accessibility.
  const iconBtn = (icon: React.ReactNode, label: string, onClick: () => void) => (
    <button
      onClick={onClick}
      aria-label={label}
      data-tip={label}
      onMouseEnter={e => { e.currentTarget.style.background = theme.surfaceHover; e.currentTarget.style.color = theme.textPrimary }}
      onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = theme.textMuted }}
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', padding: 0, border: 'none', borderRadius: '5px', background: 'none', color: theme.textMuted, cursor: 'pointer', flexShrink: 0 }}
    >{icon}</button>
  )
  const discard = (onClick: () => void, tip: string) => (
    <button onClick={onClick} aria-label={tip} data-tip={tip} style={{ background: 'none', border: 'none', color: theme.textMuted, cursor: 'pointer', padding: '2px', display: 'flex', flexShrink: 0 }}><XIcon /></button>
  )
  const queueIds = p.transfers.filter(t => t.status === 'pending').map(t => t.id).reverse()

  const transferRow = (t: TransferProgress) => {
    const pct = formatPercent(t.transferredBytes, t.totalBytes)
    const dl = t.direction === 'download'
    const isErr = t.status === 'error'
    const note = isErr ? shortReason(t.failureCode, t.error)
      : t.status === 'active' ? `${pct}%`
      : t.status === 'pending' ? 'Queued'
      : t.status === 'paused' ? 'Paused'
      : t.status === 'cancelling' ? (t.device?.transport === 'mtp' ? 'Waiting for the phone to stop' : 'Stopping...')
      : t.status === 'cancelled' ? 'Cancelled' : t.checksumVerified ? 'Done, checksum verified' : 'Done'
    const color = isErr ? theme.error : t.status === 'done' ? theme.textMuted : theme.textMuted
    const pos = queueIds.indexOf(t.id)
    return (
      <div key={t.id} style={rowBase}>
        {kind(dl ? 'DL' : 'UL')}
        {t.status === 'done' && t.localPath && dl ? (
          <span
            role="button"
            tabIndex={0}
            onClick={() => p.onReveal(t.localPath!)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') p.onReveal(t.localPath!) }}
            style={{ ...nameStyle, cursor: 'pointer' }}
            title="Show in Finder"
          >{t.fileName}</span>
        ) : (
          <span style={nameStyle} title={t.fileName}>{t.fileName}</span>
        )}
        {t.status === 'active' && t.checking ? <span style={noteStyle(theme.textMuted)}>Checking the copy</span> : t.status === 'active' ? (
          <>
            <span style={{ flex: 1 }} />
            {/* Fixed widths: the bar and the percentage never change size as the numbers change */}
            <div style={{ width: '150px', height: '3px', background: theme.border, borderRadius: '2px', overflow: 'hidden', flexShrink: 0 }}>
              <div style={{ width: `${pct}%`, height: '100%', background: theme.accent, borderRadius: '2px', transition: 'width 300ms' }} />
            </div>
            <span style={{ width: '34px', textAlign: 'right', fontSize: '12px', color: theme.textMuted, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{t.totalBytes > 0 ? note : ''}</span>
          </>
        ) : (
          <span style={noteStyle(color)} title={isErr ? detailText(t.error) : undefined}>{note}</span>
        )}
        {t.status === 'pending' && queueIds.length > 1 && (
          <span style={{ display: 'flex', gap: '2px', color: theme.textMuted }}>
            <button disabled={pos === 0} onClick={() => p.onReorder(t.id, 'up')} data-tip="Run sooner" style={{ background: 'none', border: 'none', color: 'inherit', padding: '1px', display: 'flex', opacity: pos === 0 ? 0.3 : 1, cursor: pos === 0 ? 'default' : 'pointer' }}><Arrow up /></button>
            <button disabled={pos === queueIds.length - 1} onClick={() => p.onReorder(t.id, 'down')} data-tip="Run later" style={{ background: 'none', border: 'none', color: 'inherit', padding: '1px', display: 'flex', opacity: pos === queueIds.length - 1 ? 0.3 : 1, cursor: pos === queueIds.length - 1 ? 'default' : 'pointer' }}><Arrow up={false} /></button>
          </span>
        )}
        {p.canPause(t) && iconBtn(<PauseIcon />, 'Pause', () => p.onPause(t.id))}
        {t.status === 'paused' && iconBtn(<PlayIcon />, 'Resume', () => p.onResume(t.id))}
        {(t.status === 'active' || t.status === 'pending' || t.status === 'paused') && iconBtn(<StopIcon />, 'Cancel transfer', () => p.onCancel(t.id))}
        {isErr && <button style={link(theme.accent, false, true)} onClick={() => p.onRetry(t)}>Retry</button>}
                {/* One control per state. Running or waiting rows are cancelled. Done and cancelled rows leave by themselves after 5 s,
            so only a failed row, which stays until acknowledged, gets a dismiss button. */}
        {isErr && discard(() => p.onDismiss(t.id), 'Dismiss')}
      </div>
    )
  }

  const jobRow = (j: JobSummary) => {
    const blocked = !j.deviceIdentified ? 'Phone cannot be identified'
      : !j.deviceConnected ? `Connect ${j.deviceLabel || 'the phone'}` : null
    const blockedFull = !j.deviceIdentified ? 'This phone cannot be identified reliably, so this transfer cannot be restarted. Send it again from the file list.'
      : !j.deviceConnected ? `Connect ${j.deviceLabel || 'the original phone'} to restart. It will not be sent to a different phone.` : ''
    const confirmOpts: JobRestartOptions | undefined = j.needsConfirm === 'source' ? { acceptSourceChange: true } : j.needsConfirm === 'dest' ? { acceptDestChange: true } : undefined
    const label = j.needsConfirm === 'source' ? 'Restart with current file' : j.needsConfirm === 'dest' ? 'Replace and restart' : 'Restart'
    const unenforceable = j.failureCode === 'conflict-unenforceable'
    // Checksum evidence (optional) and a kept original. The warning shows once: inside ChecksumStatus when a summary is
    // present, on its own when it is absent (policy off, queued, requeued).
    const checksumProps = jobChecksumStatusProps(j)
    const retained = jobHasRetainedOriginal(j)
    const completed = j.state === 'completed'
    const recheck = jobNeedsRecheck(j)
    const canRestart = jobRestartable(j)
    const checkingNow = checking.has(j.id) || isRecheckInFlight(j)
    const busy = discarding.has(j.id) || checkingNow
    const failedAction = p.errors[j.id] !== undefined
    const extras = checksumProps !== null || retained || recheck || failedAction
    const noteTitle = scrubHashes(detailText(p.errors[j.id] ?? (blockedFull ? `${j.failureMessage ?? ''} ${blockedFull}` : j.failureMessage)))
    const noteText = p.errors[j.id]
      ? scrubHashes(shortReason(null, p.errors[j.id]))
      : completed ? 'Completed'
      : j.state === 'queued' ? 'Queued'
      : scrubHashes([shortReason(j.state === 'cancelled' ? 'cancelled' : j.failureCode, j.failureMessage), blocked && !unenforceable ? blocked : null].filter(Boolean).join('  \u00b7  '))
    const noteId = `discard-note-${j.id}`
    const recheckId = `recheck-needed-${j.id}`
    const errorId = `job-error-${j.id}`
    const statusId = `recheck-status-${j.id}`
    return (
      <div key={j.id} data-job-row={j.id} style={extras ? { ...rowBase, flexWrap: 'wrap' } : rowBase}>
        {kind(j.kind === 'push' ? 'UL' : 'DL')}
        <span style={nameStyle} title={j.fileName}>{j.fileName}</span>
        <span style={noteStyle(theme.textMuted)} title={noteTitle}>
          {p.errors[j.id] ? <span style={{ color: theme.error }}>{noteText}</span> : noteText}
        </span>
        {recheck && (
          // Local and remote progress read the same: busy keeps the control focusable (aria-disabled), never `disabled`
          <button
            type="button"
            aria-disabled={checkingNow ? 'true' : undefined}
            aria-busy={checkingNow ? 'true' : undefined}
            aria-describedby={checkingNow ? statusId : recheckId}
            data-recheck-action
            data-tip="Checks the file already saved on this Mac. Nothing is copied again."
            onClick={e => { if (!checkingNow) startRecheck(j.id, e.currentTarget.closest('[data-job-row]')) }}
            style={link(theme.accent, checkingNow, true)}
          >{checkingNow ? CHECKING_LABEL : CHECK_AGAIN_LABEL}</button>
        )}
        {!blocked && !unenforceable && canRestart && (
          <button style={link(theme.accent, false, true)} onClick={() => p.onRestart(j.id, confirmOpts)} data-tip={blocked ?? 'Copies the whole file again; partial data is not resumed'}>{label}</button>
        )}
        {/* Discard always reaches the main process, which is the guard. While a kept original is known the reason is
            attached; while a request is pending the control stays focusable (aria-disabled) and does nothing. */}
        <button
          type="button"
          aria-label="Discard this record"
          aria-disabled={busy ? 'true' : undefined}
          aria-busy={busy ? 'true' : undefined}
          aria-describedby={[retained ? noteId : null, failedAction ? errorId : null].filter(Boolean).join(' ') || undefined}
          data-discard
          data-tip="Discard this record"
          onClick={() => { if (!busy) startDiscard(j.id) }}
          style={{ background: 'none', border: 'none', color: theme.textMuted, cursor: busy ? 'progress' : 'pointer', opacity: busy ? 0.45 : 1, padding: '2px', display: 'flex', flexShrink: 0 }}
        ><XIcon /></button>
        {extras && (
          <div style={{ flexBasis: '100%', display: 'flex', flexDirection: 'column', gap: '2px', padding: '0 0 4px 28px' }}>
            {checksumProps !== null ? <ChecksumStatus {...checksumProps} /> : retained ? <RetainedOriginalNotice /> : null}
            {failedAction && <span id={errorId} role="alert" style={{ fontSize: '12px', color: theme.error }}>{scrubHashes(p.errors[j.id])}</span>}
            {/* The live region is mounted before it speaks: text arriving in an existing region is announced reliably */}
            {recheck && <span id={statusId} role="status" data-recheck-status style={{ fontSize: '12px', color: theme.textSecondary }}>{checkingNow ? CHECKING_STATUS_TEXT : ''}</span>}
            {recheck && <span id={recheckId} data-recheck-needed style={{ fontSize: '12px', color: theme.textSecondary }}>{RECHECK_NEEDED_TEXT}</span>}
            {retained && <span id={noteId} style={{ fontSize: '12px', color: theme.textSecondary }}>{DISCARD_NOTE_TEXT}</span>}
          </div>
        )}
      </div>
    )
  }

  const section = (title: string, extra?: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0 2px' }}>
      <span style={{ fontSize: '11px', fontWeight: 600, color: theme.textMuted }}>{title}</span>
      {extra}
    </div>
  )

  const restartable = p.unfinished.filter(j => jobRestartable(j) && j.deviceIdentified && j.deviceConnected && !j.needsConfirm && j.failureCode !== 'conflict-unenforceable')

  const hasActivity = active.length > 0

  return (
    <div ref={rootRef} style={{
      position: 'fixed', right: '14px', bottom: '38px', zIndex: 50,
      width: open ? 'min(500px, calc(100vw - 28px))' : 'auto', maxWidth: 'calc(100vw - 28px)',
      // Translucent material with a hairline edge, like a macOS popover
      background: `color-mix(in srgb, ${theme.surface} 86%, transparent)`,
      backdropFilter: 'blur(24px) saturate(1.6)', WebkitBackdropFilter: 'blur(24px) saturate(1.6)',
      border: `0.5px solid ${theme.border}`, borderRadius: open ? '10px' : '8px',
      boxShadow: '0 10px 30px rgba(0,0,0,0.38), 0 1px 3px rgba(0,0,0,0.3), inset 0 0 0 0.5px rgba(255,255,255,0.05)', overflow: 'hidden',
    }}>
      <button
        onClick={toggle}
        aria-expanded={open}
        style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%', height: '28px', padding: '0 10px', background: 'none', border: 'none', cursor: 'pointer', color: theme.textPrimary, textAlign: 'left', fontFamily: 'inherit' }}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0, color: hasActivity ? theme.accent : theme.textMuted }}>
          <path d="M5 13V3M5 3L2.5 5.5M5 3l2.5 2.5M11 3v10M11 13l-2.5-2.5M11 13l2.5-2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span style={{ fontSize: '12px', fontWeight: 500 }}>Transfers</span>
        {hasActivity && chip(running.length > active.length ? `${active.length} of ${running.length}` : `${active.length}`, theme.textMuted)}
        {failed.length > 0 && <span style={{ fontSize: '11px', fontWeight: 600, lineHeight: '15px', minWidth: '15px', textAlign: 'center', padding: '0 4px', borderRadius: '8px', background: theme.error, color: '#fff' }} title={`${failed.length} failed`}>{failed.length}</span>}
        {p.unfinished.length > 0 && <span style={{ fontSize: '11px', fontWeight: 600, lineHeight: '15px', minWidth: '15px', textAlign: 'center', padding: '0 4px', borderRadius: '8px', background: theme.surfaceHover, color: theme.textPrimary, border: `0.5px solid ${theme.border}` }} title={`${p.unfinished.length} to review`}>{p.unfinished.length}</span>}
        {!hasActivity && failed.length === 0 && p.unfinished.length === 0 && finished.length > 0 && chip('Done', theme.textMuted)}
        {warnOnly && chip('Notice', theme.textMuted)}
        {open && <span style={{ flex: 1 }} />}
        {hasActivity && (
          <>
            <div style={{ width: '64px', height: '3px', background: theme.border, borderRadius: '2px', overflow: 'hidden', flexShrink: 0 }}>
              <div style={{ width: `${formatPercent(doneBytes, totalBytes)}%`, height: '100%', background: theme.accent, transition: 'width 300ms' }} />
            </div>
            <span style={{ fontSize: '11px', color: theme.textMuted, whiteSpace: 'nowrap', textAlign: 'right', width: '168px', fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis' }}>{overall}</span>
          </>
        )}
        {open && <Chevron open />}
      </button>

      {open && (
        <div style={{ maxHeight: 'min(320px, 50vh)', overflowY: 'auto', padding: '0 14px 8px', borderTop: `0.5px solid ${theme.border}` }}>
          {p.status?.warning && <div style={{ fontSize: '12px', color: theme.textMuted, padding: '6px 0 0', lineHeight: 1.4 }}>{p.status.warning}</div>}
          {(failed.length > 0 || p.unfinished.length > 0) && (
            <>
              {section('Needs Attention', restartable.length > 1 && (
                <button style={link(theme.accent, false, true)} onClick={() => restartable.forEach(j => p.onRestart(j.id))} data-tip="Copies each whole file again; partial data is not resumed">Restart all ({restartable.length})</button>
              ))}
              {failed.map(transferRow)}
              {p.unfinished.map(jobRow)}
            </>
          )}
          {running.length > 0 && (<>{section('In Progress')}{running.map(transferRow)}</>)}
          {finished.length > 0 && (<>{section('Finished', iconBtn(<FolderIcon />, 'Open downloads folder', p.onOpenDownloads))}{finished.map(transferRow)}</>)}
        </div>
      )}
    </div>
  )
}
