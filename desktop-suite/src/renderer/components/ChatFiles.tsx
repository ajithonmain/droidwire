import { useState } from 'react'
import type { DeviceContext, FileNode } from '@droidwire/shared'
import { formatSize } from '../lib/format'
import { Icon } from '../lib/icons'
import { isChatSound } from '../lib/suite'
import { usePhone } from '../lib/usePhone'
import { useMacCopies } from '../lib/useMacCopies'
import { Row } from '../lib/ui'
import { QuickLook } from './QuickLook'

/** Documents or sound from WhatsApp chats, newest first. */
export function ChatFiles({ context, sound, finished, save, openOnMac }: {
  context: DeviceContext; sound: boolean; finished: number; save: (files: FileNode[]) => Promise<void>; openOnMac: (f: FileNode) => void
}) {
  const { value, error, reload } = usePhone(context, ctx => window.droidwire.chatFiles(ctx), 0, finished)
  const copies = useMacCopies(value, finished)
  const [look, setLook] = useState<string | null>(null)
  if (error && !value) return <div className="empty" role="alert">{error}<br /><button type="button" className="btn" onClick={() => void reload()}>Try Again</button></div>
  if (!value) return <div className="empty" role="status">Looking for files…</div>
  const shown = value.filter(f => isChatSound(f) === sound)
  if (!shown.length) return <div className="empty">{sound ? 'No WhatsApp audio on this phone' : 'No WhatsApp documents on this phone'}</div>
  return (
    <div className="form"><div className="grp">
      {shown.map(f => <div key={f.path} className="chat-file"><Row title={f.name} lead={<Icon name={sound ? 'volup' : 'doc'} size={18} />}
        sub={`${formatSize(f.size)}, ${new Date(f.modified).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}${copies?.get(f.path) ? ', on this Mac' : ''}`}>
        <button type="button" className="btn" aria-label={`Preview ${f.name}`} onClick={() => setLook(f.path)}>Preview</button>
        <button type="button" className="btn" aria-label={`Save ${f.name} to Mac`} onClick={() => void save([f])}>Save to Mac</button>
      </Row></div>)}</div>
      {look && <QuickLook files={shown} path={look} context={context} onClose={() => setLook(null)} onOpen={openOnMac} onMove={setLook}
        actions={f => <button type="button" className="btn go" onClick={() => void save([f])}>Save to Mac</button>} />}
    </div>
  )
}
