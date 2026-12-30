import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { MirrorNavAction } from '@droidwire/shared'
import { useTheme } from '../lib/ThemeContext'

// Persistent Back / Home / Recents controls for a RUNNING INTERACTIVE mirror session. They live in the app panel, not inside
// the scrcpy window (a separate native window). Each press sends one fixed key to the session named by `sessionId`; main
// re-validates the session, the interactive mode and the phone identity before anything is sent.

const ITEMS: ReadonlyArray<{ action: MirrorNavAction; label: string; icon: ReactNode }> = [
  { action: 'back', label: 'Back', icon: <path d="M15 5 8 12l7 7" /> },
  { action: 'home', label: 'Home', icon: <circle cx="12" cy="12" r="6" /> },
  { action: 'recents', label: 'Recents', icon: <rect x="6" y="6" width="12" height="12" rx="2" /> },
]

export interface MirrorNavBarProps {
  sessionId: string
}

export function MirrorNavBar({ sessionId }: MirrorNavBarProps) {
  const { theme } = useTheme()
  const [busy, setBusy] = useState<MirrorNavAction | null>(null)
  const [error, setError] = useState('')
  const lock = useRef(false)

  const press = async (action: MirrorNavAction): Promise<void> => {
    if (lock.current) return
    lock.current = true
    setBusy(action)
    setError('')
    try {
      const r = await window.droidwire.mirrorNav(sessionId, action)
      if (!r.ok) setError(r.error.message)
    } catch {
      setError('The control could not be sent.')
    } finally {
      lock.current = false
      setBusy(null)
    }
  }

  return (
    <div data-testid="mirror-nav-bar" role="toolbar" aria-label="Phone navigation" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ display: 'flex', gap: '8px' }}>
        {ITEMS.map(item => (
          <button
            key={item.action}
            type="button"
            data-testid={`mirror-nav-${item.action}`}
            data-nav-action={item.action}
            aria-label={item.label}
            title={item.label}
            disabled={busy !== null}
            onClick={() => void press(item.action)}
            style={{
              flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', padding: '8px 10px',
              borderRadius: '8px', border: `1px solid ${theme.border}`, background: theme.surfaceHover, color: theme.textPrimary,
              fontSize: '12px', cursor: busy !== null ? 'not-allowed' : 'pointer', opacity: busy !== null && busy !== item.action ? 0.6 : 1,
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{item.icon}</svg>
            {item.label}
          </button>
        ))}
      </div>
      <div style={{ fontSize: '11px', color: theme.textMuted }}>These buttons are in Droidwire, not in the mirror window.</div>
      {error && <div role="alert" data-testid="mirror-nav-error" style={{ fontSize: '12px', color: theme.error }}>{error}</div>}
    </div>
  )
}
