import { useRef, useState } from 'react'
import type { DeviceContext, PhoneAction } from '@droidwire/shared'
import { useTheme } from '../lib/ThemeContext'

const groups: { title: string; actions: [PhoneAction, string][] }[] = [
  { title: 'Media', actions: [['previous', 'Previous'], ['playPause', 'Play / pause'], ['next', 'Next']] },
  { title: 'Volume', actions: [['volumeDown', 'Volume down'], ['mute', 'Toggle mute'], ['volumeUp', 'Volume up']] },
  { title: 'Navigation', actions: [['back', 'Back'], ['home', 'Home'], ['overview', 'Recent apps']] },
  { title: 'Display', actions: [['wake', 'Wake screen'], ['sleep', 'Sleep screen']] },
]

export function PhoneControls({ context }: { context: DeviceContext | null }) {
  const { theme } = useTheme()
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  async function send(action: PhoneAction, label: string) {
    if (!context || lock.current) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try {
      await window.droidwire.phoneAction(action, context)
      setError(false)
      setMessage(`${label} sent to the phone.`)
    } catch (e) {
      setError(true)
      setMessage(e instanceof Error ? e.message : 'Could not reach the phone.')
    } finally { lock.current = false; setBusy(false) }
  }
  return <div style={{ padding: '16px 20px', overflowY: 'auto' }}>
    <p style={{ color: theme.textSecondary, fontSize: 13 }}>Control the connected phone. Media commands go to its active player; audio stays on the phone.</p>
    <p style={{ color: theme.textMuted, fontSize: 12 }}>Device: {context?.serial ?? 'No phone selected'}. Some apps or phone settings may ignore these controls.</p>
    {groups.map(group => <section key={group.title} style={{ marginTop: 18 }}>
      <h3 style={{ color: theme.textPrimary, fontSize: 13, marginBottom: 8 }}>{group.title}</h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {group.actions.map(([action, label]) => <button key={action} disabled={busy || !context}
          onClick={() => void send(action, label)} style={{ padding: '8px 12px', borderRadius: 7,
            border: `1px solid ${theme.border}`, background: theme.inputBg, color: theme.textPrimary,
            cursor: busy ? 'wait' : 'pointer', opacity: busy || !context ? 0.5 : 1 }}>{label}</button>)}
      </div>
    </section>)}
    <p role={error ? 'alert' : 'status'} style={{ color: error ? theme.error : theme.textSecondary, fontSize: 13, minHeight: 20 }}>{message}</p>
  </div>
}
