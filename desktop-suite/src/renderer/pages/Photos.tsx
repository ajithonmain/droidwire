import { useMemo, useRef, useState } from 'react'
import type { FileNode } from '@droidwire/shared'
import { ChatFiles } from '../components/ChatFiles'
import { QuickLook } from '../components/QuickLook'
import { Thumb } from '../components/Thumb'
import { byMonth, inAlbum, type Album } from '../lib/suite'
import { Icon } from '../lib/icons'
import { Segments } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import { useMacCopies } from '../lib/useMacCopies'
import type { PageProps } from './types'

export function Photos({ context, save, openOnMac, finished, onImport }: PageProps & { onImport: () => void }) {
  const { value: all, error, reload } = usePhone(context, ctx => window.droidwire.photos(ctx), 0, finished)
  const copies = useMacCopies(all, finished)
  const [album, setAlbum] = useState<Album>('all')
  const [chat, setChat] = useState<'media' | 'docs' | 'sound'>('media')
  const files = album === 'chat' && chat !== 'media'
  const [cell, setCell] = useState(132)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [cursor, setCursor] = useState<string | null>(null)
  const [look, setLook] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const shown = useMemo(() => (all ?? []).filter(f => inAlbum(f, album)), [all, album])
  const months = useMemo(() => byMonth(shown), [shown])
  const chosen = shown.filter(f => picked.has(f.path))

  const pick = (f: FileNode, add: boolean, range: boolean): void => {
    if (range && cursor) {
      const [a, b] = [shown.findIndex(s => s.path === cursor), shown.indexOf(f)].sort((x, y) => x - y)
      setPicked(new Set(shown.slice(Math.max(0, a), b + 1).map(s => s.path)))
      return
    }
    setCursor(f.path)
    setPicked(prev => {
      if (!add) return new Set([f.path])
      const next = new Set(prev)
      if (!next.delete(f.path)) next.add(f.path)
      return next
    })
  }
  const keys = (e: React.KeyboardEvent): void => {
    const columns = Math.max(1, Math.floor((list.current?.clientWidth ?? cell) / (cell + 2)))
    const by = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }[e.key]
    if (by) {
      e.preventDefault()
      const at = shown.findIndex(f => f.path === cursor)
      const to = shown[Math.min(shown.length - 1, Math.max(0, at < 0 ? 0 : at + by))]
      if (to) { pick(to, false, false); document.getElementById(`ph-${to.path}`)?.scrollIntoView({ block: 'nearest' }) }
    } else if ((e.key === ' ' || e.key === 'Enter') && cursor) { e.preventDefault(); setLook(cursor) }
    else if (e.key === 'Escape') setPicked(new Set())
    else if (e.key.toLowerCase() === 'a' && e.metaKey) { e.preventDefault(); setPicked(new Set(shown.map(f => f.path))) }
  }

  return (
    <div className="page">
      <div className="bar">
        <Segments<Album> label="Album" value={album} onChange={a => { setAlbum(a); setPicked(new Set()); setCursor(null) }}
          options={[['all', 'All'], ['camera', 'Camera'], ['shots', 'Screenshots'], ['chat', 'WhatsApp']]} />
        {album === 'chat' && <Segments label="Kind" value={chat} onChange={setChat} options={[['media', 'Media'], ['docs', 'Documents'], ['sound', 'Audio']]} />}
        {!files && <input type="range" min={84} max={240} value={cell} onChange={e => setCell(Number(e.target.value))} aria-label="Photo size" style={{ width: 84, accentColor: 'var(--accent)' }} />}
        <span className="grow mute num">{files ? '' : chosen.length ? `${chosen.length} selected` : all ? `${shown.length} ${shown.length === 1 ? 'item' : 'items'}` : ''}</span>
        {files ? null : chosen.length > 0
          ? <button type="button" className="btn go" onClick={() => void save(chosen)}>Save to Mac</button>
          : <button type="button" className="btn" onClick={onImport} disabled={!all?.length}>Import…</button>}
      </div>
      {files ? <div className="scroll"><ChatFiles context={context} sound={chat === 'sound'} finished={finished} save={save} openOnMac={openOnMac} /></div>
      : <div className="scroll" ref={list} tabIndex={0} role="listbox" aria-multiselectable="true" aria-label="Photos and videos"
        aria-activedescendant={cursor ? `ph-${cursor}` : undefined} onKeyDown={keys} style={{ '--cell': `${cell}px` } as React.CSSProperties}>
        {error && !all ? <div className="empty" role="alert">{error}<br /><button type="button" className="btn" onClick={() => void reload()}>Try Again</button></div>
          : !all ? <div className="empty" role="status">Looking for photos…</div>
          : !shown.length ? <div className="empty">{album === 'all' ? 'No photos or videos on this phone' : 'Nothing in this album'}</div>
          : months.map(m => <section key={m.month}>
            <h2 className="month">{m.month}</h2>
            <div className="photos">
              {m.files.map(f => (
                <div key={f.path} id={`ph-${f.path}`} className="cell" role="option" aria-selected={picked.has(f.path)} aria-label={f.name}
                  onClick={e => pick(f, e.metaKey, e.shiftKey)} onDoubleClick={() => setLook(f.path)}>
                  <Thumb file={f} context={context} />
                  {copies && !copies.get(f.path) && <span className="cloud" title="Not on this Mac"><Icon name="cloudd" size={15} /></span>}
                  {f.mimeType?.startsWith('video/') && <span className="kind"><Icon name="play" size={13} /></span>}
                </div>
              ))}
            </div>
          </section>)}
      </div>}
      {look && <QuickLook files={shown} path={look} context={context} onClose={() => setLook(null)} onOpen={openOnMac}
        onMove={p => { setLook(p); setCursor(p); setPicked(new Set([p])) }}
        actions={f => <button type="button" className="btn go" onClick={() => void save([f])}>Save to Mac</button>} />}
    </div>
  )
}
