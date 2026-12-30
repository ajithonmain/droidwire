import { useState } from 'react'
import type { DeviceContext, PhoneAction } from '@droidwire/shared'
import { IconButton, Row, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'

export function NowPlaying({ context, tell }: { context: DeviceContext; tell: (m: string, kind?: 'error') => void }) {
  const { value, reload } = usePhone(context, ctx => window.droidwire.nowPlaying(ctx), 5000)
  const [busy, setBusy] = useState(false)
  const press = async (action: PhoneAction): Promise<void> => {
    setBusy(true)
    try {
      await window.droidwire.phoneAction(action, context)
      await new Promise(r => setTimeout(r, 400)) // the player needs a moment before it reports the change
      await reload()
    } catch (e) { tell(errorText(e), 'error') } finally { setBusy(false) }
  }
  return (
    <Row title={value?.title ?? <span className="mute">Nothing playing</span>} sub={value?.detail}>
      <IconButton icon="prev" label="Previous track" onClick={() => void press('previous')} disabled={busy} />
      <IconButton icon={value?.playing ? 'pause' : 'play'} label={value?.playing ? 'Pause' : 'Play'} onClick={() => void press('playPause')} disabled={busy} />
      <IconButton icon="next" label="Next track" onClick={() => void press('next')} disabled={busy} />
    </Row>
  )
}
