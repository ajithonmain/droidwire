import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { MirrorNavAction, MirrorSessionStatus } from '@droidwire/shared'
import { KeyButton } from '../lib/ui'

// Back, Home, Recents and Record for the running mirror, which is a separate window with the same buttons. Each press names its
// session, and the backend checks that the phone behind it is still the same one.

const ITEMS: ReadonlyArray<{ action: MirrorNavAction; label: string; icon: ReactNode }> = [
  { action: 'back', label: 'Back', icon: <path d="M15 5 8 12l7 7" /> },
  { action: 'home', label: 'Home', icon: <circle cx="12" cy="12" r="6" /> },
  { action: 'recents', label: 'Recents', icon: <rect x="6" y="6" width="12" height="12" rx="2" /> },
]
const RECORD: Record<MirrorSessionStatus['recording'], string> = { off: 'Record', starting: 'Starting…', on: 'Stop Recording', saving: 'Saving…' }

export function MirrorNavBar({ sessionId, recording }: { sessionId: string; recording: MirrorSessionStatus['recording'] }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)

  const press = async (work: () => Promise<{ ok: true } | { ok: false; error: { message: string } }>): Promise<void> => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      const r = await work()
      if (!r.ok) setError(r.error.message)
    } catch {
      setError('The control could not be sent.')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const on = recording === 'on'

  return (
    <>
      <div className="keys" data-testid="mirror-nav-bar" role="toolbar" aria-label="Phone navigation">
        {ITEMS.map(item => <KeyButton key={item.action} testId={`mirror-nav-${item.action}`} label={item.label} disabled={busy}
          onClick={() => void press(() => window.droidwire.mirrorNav(sessionId, item.action))}
          icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{item.icon}</svg>} />)}
        <KeyButton testId="mirror-record" label={RECORD[recording]} disabled={busy || recording === 'starting' || recording === 'saving'} onClick={() => void press(() => window.droidwire.mirrorRecord(sessionId, !on))}
          icon={<svg width="16" height="16" viewBox="0 0 16 16" fill="var(--error)" aria-hidden="true">{on ? <rect x="3" y="3" width="10" height="10" rx="2" /> : <circle cx="8" cy="8" r="5.5" />}</svg>} />
      </div>
      {error && <div className="row bad-text" role="alert" data-testid="mirror-nav-error">{error}</div>}
    </>
  )
}
