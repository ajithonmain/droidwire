import { useEffect, useState, type ReactNode } from 'react'
import type { DeviceContext, FileNode } from '@droidwire/shared'
import { Sheet, IconButton } from '../lib/ui'
import { formatDate, formatSize } from '../lib/format'
import { folderLabel } from '../lib/suite'

const LIMIT = 25 * 1024 * 1024
type Look = { kind: 'busy' } | { kind: 'none'; why: string } | { kind: 'image' | 'audio' | 'still'; src: string } | { kind: 'text'; text: string }

function useLook(file: FileNode, context: DeviceContext): Look {
  const [look, setLook] = useState<Look>({ kind: 'busy' })
  useEffect(() => {
    let current = true
    const show = (l: Look): void => { if (current) setLook(l) }
    const none = (): void => show({ kind: 'none', why: 'No preview for this file' })
    setLook({ kind: 'busy' })
    if (file.mimeType?.startsWith('video/')) {
      window.droidwire.videoThumb(file.path, file.size, context).then(src => (src ? show({ kind: 'still', src }) : none())).catch(none)
    } else if (file.size > LIMIT) {
      show({ kind: 'none', why: 'Too large to preview here. Open it on the Mac instead.' })
    } else {
      window.droidwire.previewFile(file.path, file.name, context).then(r => {
        if (!r) none()
        else if (r.kind === 'text') show({ kind: 'text', text: r.text + (r.truncated ? '\n…' : '') })
        else show({ kind: r.kind, src: r.dataUrl })
      }).catch(none)
    }
    return () => { current = false }
  }, [file.path, file.size, file.name, file.mimeType, context])
  return look
}

interface Props {
  files: FileNode[]
  path: string
  context: DeviceContext
  onMove: (path: string) => void
  onClose: () => void
  onOpen: (f: FileNode) => void
  /** Buttons that depend on where the preview was opened. */
  actions?: (f: FileNode) => ReactNode
}

/** Large preview with the arrow keys to move on, like Quick Look in Finder. */
export function QuickLook({ files, path, context, onMove, onClose, onOpen, actions }: Props) {
  const at = files.findIndex(f => f.path === path)
  const gone = at < 0
  useEffect(() => { if (gone) onClose() }, [gone, onClose])
  if (gone) return null
  return <Shown {...{ files, at, context, onMove, onClose, onOpen, actions }} />
}

function Shown({ files, at, context, onMove, onClose, onOpen, actions }: Omit<Props, 'path'> & { at: number }) {
  const file = files[at]
  const look = useLook(file, context)
  const step = (by: number): void => { const f = files[at + by]; if (f) onMove(f.path) }
  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
      const control = e.target instanceof HTMLElement && e.target.closest('button, audio, pre')
      if (by && !(e.target instanceof HTMLElement && e.target.closest('audio, pre'))) { e.preventDefault(); e.stopPropagation(); step(by) }
      else if (e.key === ' ' && !control) { e.preventDefault(); e.stopPropagation(); onClose() }
    }
    document.addEventListener('keydown', key, true)
    return () => document.removeEventListener('keydown', key, true)
  })
  return (
    <Sheet label={`Preview of ${file.name}`} className="look" onClose={onClose}>
      <div className="look-in" tabIndex={-1} autoFocus style={{ outline: 'none' }}>
        <div className="look-top">
          <IconButton icon="x" label="Close preview" onClick={onClose} />
          <IconButton icon="back" label="Previous file" onClick={() => step(-1)} disabled={at === 0} />
          <IconButton icon="chev" label="Next file" onClick={() => step(1)} disabled={at === files.length - 1} />
          <b className="grow cut">{file.name}</b>
          <span className="mute num">{at + 1} of {files.length}</span>
        </div>
        <div className="look-body">
          {look.kind === 'busy' && <span className="mute" role="status">Loading preview…</span>}
          {look.kind === 'none' && <span className="mute">{look.why}</span>}
          {(look.kind === 'image' || look.kind === 'still') && <img src={look.src} alt={file.name} />}
          {look.kind === 'audio' && <audio controls src={look.src} />}
          {look.kind === 'text' && <pre tabIndex={0}>{look.text}</pre>}
        </div>
        <div className="look-end">
          <div className="grow">
            <div className="num">{formatSize(file.size)}, {formatDate(file.modified)}</div>
            <div className="sub cut">{folderLabel(file.path)}{look.kind === 'still' && '. Still picture; open the file to play it'}</div>
          </div>
          <button type="button" className="btn" onClick={() => onOpen(file)}>Open on Mac</button>
          {actions?.(file)}
        </div>
      </div>
    </Sheet>
  )
}
