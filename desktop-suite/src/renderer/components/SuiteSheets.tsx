import { useEffect, useMemo, useRef, useState } from 'react'
import type { DeviceContext, FileNode, SuiteSettings } from '@droidwire/shared'
import { formatSize } from '../lib/format'
import { Icon, type IconName } from '../lib/icons'
import { ROOT, folderLabel, numbered } from '../lib/suite'
import { hasPicture } from '../lib/thumbs'
import { Row, Segments, Sheet, SwitchRow, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import { useMacCopies } from '../lib/useMacCopies'
import { useTheme } from '../lib/ThemeContext'

export function ImportSheet({ context, downloadDir, finished, onImport, onClose }: {
  context: DeviceContext; downloadDir: string; finished: number; onImport: (files: FileNode[]) => void; onClose: () => void
}) {
  const { value, error } = usePhone(context, ctx => window.droidwire.photos(ctx))
  const copies = useMacCopies(value, finished)
  const [videos, setVideos] = useState(true)
  const files = copies && value ? value.filter(f => hasPicture(f) && !copies.get(f.path) && (videos || !f.mimeType?.startsWith('video/'))) : null
  return (
    <Sheet label="Import photos" onClose={onClose}>
      <h2>Import Photos</h2>
      <div className="grp">
        <Row title={error ? <span className="bad-text">{error}</span> : !files ? <span className="mute">Comparing with this Mac…</span> : files.length ? `${files.length} not on this Mac` : 'Everything is on this Mac'}>
          {!!files?.length && <span className="second num">{formatSize(files.reduce((n, f) => n + f.size, 0))}</span>}
        </Row>
        <SwitchRow title="Include videos" checked={videos} onChange={setVideos} />
        <Row title="Save to"><span className="second cut" title={downloadDir}>{downloadDir.split('/').pop()}</span></Row>
      </div>
      <p className="note">Photos stay on the phone. A photo counts as present when a file of the same name and size is in this folder, or Droidwire saved it before.</p>
      <div className="end"><button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn go" disabled={!files?.length} onClick={() => files && onImport(files)}>Import{files?.length ? ` ${files.length}` : ''}</button></div>
    </Sheet>
  )
}

export function SettingsSheet({ downloadDir, onPickDir, onClose }: { downloadDir: string; onPickDir: () => void; onClose: () => void }) {
  const { mode, toggle } = useTheme()
  const [settings, setSettings] = useState<SuiteSettings | null>(null)
  const [error, setError] = useState('')
  useEffect(() => { window.droidwire.getSettings().then(setSettings).catch(e => setError(errorText(e))) }, [])
  const change = (part: Partial<SuiteSettings>): void => { window.droidwire.setSettings(part).then(setSettings).catch(e => setError(errorText(e))) }
  return (
    <Sheet label="Settings" onClose={onClose}>
      <h2>Settings</h2>
      <div className="grp">
        <Row title="Save to" sub={downloadDir}><button type="button" className="btn" onClick={onPickDir}>Choose…</button></Row>
        <SwitchRow title="Verify with checksum" sub="Compares both copies after every transfer" disabled={!settings} checked={settings?.verifyTransfers ?? false} onChange={on => change({ verifyTransfers: on })} />
        <SwitchRow title="Import new photos when the phone connects" sub="From now on, into a folder per month. Photos stay on the phone." disabled={!settings} checked={settings?.autoImport ?? false} onChange={on => change({ autoImport: on })} />
        <SwitchRow title="Check for updates automatically" disabled={!settings} checked={settings?.checkForUpdates ?? false} onChange={on => change({ checkForUpdates: on })} />
        <Row title="Appearance"><Segments label="Appearance" value={mode} options={[['dark', 'Dark'], ['light', 'Light']]} onChange={m => { if (m !== mode) toggle() }} /></Row>
      </div>
      {error && <p className="note bad-text" role="alert">{error}</p>}
      <div className="end"><button type="button" className="btn go" onClick={onClose}>Done</button></div>
    </Sheet>
  )
}

export function BatchRenameSheet({ files, context, onClose, onDone }: { context: DeviceContext; files: FileNode[]; onClose: () => void; onDone: (failed: string[]) => void }) {
  const [base, setBase] = useState('')
  const [start, setStart] = useState(1)
  const [busy, setBusy] = useState(false)
  const names = numbered(files, base || 'Name', start)
  const rename = async (): Promise<void> => {
    setBusy(true)
    const failed: string[] = []
    for (const [i, f] of files.entries()) {
      try { await window.droidwire.renameFile(f.path, f.path.replace(/[^/]+$/, () => names[i]), context) } catch (e) { failed.push(`${f.name}: ${errorText(e)}`) }
    }
    onDone(failed)
  }
  return (
    <Sheet label="Rename items" onClose={() => { if (!busy) onClose() }}>
      <form onSubmit={e => { e.preventDefault(); if (base.trim() && !busy) void rename() }}>
        <h2>Rename {files.length} Items</h2>
        <div className="grp">
          <label className="row"><span className="grow">Name</span><input className="field sq" autoFocus value={base} onChange={e => setBase(e.target.value.replace(/\//g, ''))} /></label>
          <label className="row"><span className="grow">Start at</span><input className="field sq num" type="number" min={0} max={99999} value={start} style={{ width: 90 }} onChange={e => setStart(Math.min(99999, Math.max(0, Math.floor(Number(e.target.value)) || 0)))} /></label>
        </div>
        <p className="note">{names.slice(0, 2).join(', ')}{names.length > 2 && ' …'}</p>
        <div className="end"><button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn go" disabled={busy || !base.trim()}>{busy ? 'Renaming…' : 'Rename'}</button></div>
      </form>
    </Sheet>
  )
}

export interface Command { label: string; icon: IconName; run: () => void }

/** Cmd+K: every page and action by name, and files on the phone. */
export function FindSheet({ commands, context, onFile, onClose }: { commands: Command[]; context: DeviceContext | null; onFile: (f: FileNode) => void; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [files, setFiles] = useState<FileNode[]>([])
  const [busy, setBusy] = useState(false)
  const [at, setAt] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const q = query.trim()
  useEffect(() => {
    setFiles([])
    if (q.length < 2 || !context) { setBusy(false); return }
    let current = true
    setBusy(true)
    const t = setTimeout(() => {
      window.droidwire.findFiles(ROOT, q, context).then(f => { if (current) setFiles(f.slice(0, 40)) }).catch(() => {}).finally(() => { if (current) setBusy(false) })
    }, 300)
    return () => { current = false; clearTimeout(t) }
  }, [q, context])
  const hits = useMemo(() => [
    ...commands.filter(c => c.label.toLowerCase().includes(q.toLowerCase())).map(c => ({ key: c.label, label: c.label, sub: '', icon: c.icon, run: c.run })),
    ...files.map(f => ({ key: f.path, label: f.name, sub: folderLabel(f.path), icon: 'files' as IconName, run: () => onFile(f) })),
  ], [commands, files, q, onFile])
  const now = Math.min(at, Math.max(0, hits.length - 1))
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }) }, [now])
  const run = (i: number): void => { const h = hits[i]; if (h) { onClose(); h.run() } }
  return (
    <Sheet label="Find or run" className="find" onClose={onClose}>
      <input className="field" autoFocus placeholder="Find files or run a command" role="combobox" aria-expanded="true" aria-controls="find-hits" aria-activedescendant={hits.length ? `hit-${now}` : undefined}
        value={query} onChange={e => { setQuery(e.target.value); setAt(0) }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setAt(Math.min(hits.length - 1, now + 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setAt(Math.max(0, now - 1)) }
          else if (e.key === 'Enter') { e.preventDefault(); run(now) }
        }} />
      <div className="hits" id="find-hits" role="listbox" aria-label="Results" ref={list}>
        {hits.map((h, i) => <button key={h.key} id={`hit-${i}`} type="button" role="option" tabIndex={-1} aria-selected={i === now} onMouseMove={() => setAt(i)} onClick={() => run(i)}>
          <Icon name={h.icon} size={15} /><span className="grow cut">{h.label}</span><span className="sub cut" style={{ maxWidth: 220 }}>{h.sub}</span></button>)}
        {(busy || (!hits.length && q)) && <p className="note" role="status" style={{ padding: '4px 0 8px' }}>{busy ? 'Searching the phone…' : 'Nothing found'}</p>}
      </div>
    </Sheet>
  )
}
