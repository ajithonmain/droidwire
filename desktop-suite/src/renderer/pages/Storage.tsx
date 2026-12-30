import { useMemo, useState } from 'react'
import type { FileNode, TrashedItem } from '@droidwire/shared'
import { FolderSizes } from '../components/FolderSizes'
import { QuickLook } from '../components/QuickLook'
import { StorageBar } from '../components/StorageBar'
import { Thumb } from '../components/Thumb'
import { formatSize } from '../lib/format'
import { ROOT, folderLabel, storageSlices } from '../lib/suite'
import { IconButton, Page, Row, Sheet, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import { useMacCopies } from '../lib/useMacCopies'
import type { PageProps } from './types'

export function Storage({ context, storage, openFolder, save, openOnMac, tell, finished, onChanged }: PageProps & { onChanged: () => void }) {
  const folders = usePhone(context, ctx => window.droidwire.duChildren(ROOT, ctx)).value
  const large = usePhone(context, ctx => window.droidwire.largeFiles(ctx), 0, finished)
  const trash = usePhone(context, ctx => window.droidwire.trashList(ctx))
  const copies = useMacCopies(large.value, finished)
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [look, setLook] = useState<string | null>(null)
  const [ask, setAsk] = useState<{ remove: FileNode[] } | { empty: TrashedItem[] } | null>(null)
  const [busy, setBusy] = useState('')
  const [sizes, setSizes] = useState(false)
  const files = large.value ?? []
  const copyOf = (f: FileNode): string | null => copies?.get(f.path) ?? null
  const chosen = files.filter(f => ticked.has(f.path) && copyOf(f))
  const slices = useMemo(() => (folders && storage ? storageSlices(folders.entries, storage.used) : []), [folders, storage])

  const remove = async (list: FileNode[]): Promise<void> => {
    const failed: string[] = []
    let freed = 0
    for (const [i, f] of list.entries()) {
      setBusy(`Comparing both copies, ${i + 1} of ${list.length}…`)
      try {
        await window.droidwire.removeCopied({ path: f.path, name: f.name, size: f.size }, context)
        freed += f.size
      } catch (e) { failed.push(`${f.name}: ${errorText(e)}`) }
    }
    setBusy('')
    setAsk(null)
    setTicked(new Set())
    if (failed.length) tell(failed.length === 1 ? failed[0] : `${failed.length} files were kept. ${failed[0]}`, 'error')
    else tell(`${formatSize(freed)} freed on the phone`, 'success')
    onChanged()
    await large.reload()
  }
  const empty = async (items: TrashedItem[]): Promise<void> => {
    setBusy('Emptying…')
    try { await window.droidwire.trashDelete(items.map(i => i.id), context); tell('Trash emptied', 'success') } catch (e) { tell(errorText(e), 'error') }
    setBusy('')
    setAsk(null)
    onChanged()
    await trash.reload()
  }
  const putBack = async (item: TrashedItem): Promise<void> => {
    try { const to = await window.droidwire.trashRestore(item.id, context); tell(`${item.name} is back in ${folderLabel(to)}`, 'success') } catch (e) { tell(errorText(e), 'error') }
    await trash.reload()
  }
  const finder = (path: string): void => { window.droidwire.showInFinder(path).catch(e => tell(errorText(e), 'error')) }

  return (
    <Page title="Storage" status={chosen.length ? `${chosen.length} selected, ${formatSize(chosen.reduce((n, f) => n + f.size, 0))}` : storage && storage.total > 0 ? `${formatSize(storage.free)} available of ${formatSize(storage.total)}` : 'Reading…'}
      actions={<>
        <button type="button" className="btn" aria-expanded={sizes} onClick={() => setSizes(s => !s)}>{sizes ? 'Hide Folder Sizes' : 'Show Folder Sizes'}</button>
        <button type="button" className="btn bad" disabled={!chosen.length} onClick={() => setAsk({ remove: chosen })}>Remove from Phone…</button>
      </>}>
        {storage && storage.total > 0 && <div className="grp" style={{ padding: 12 }}>
          <StorageBar storage={storage} slices={slices} />
          {slices.length > 0 && <div className="key num">{slices.map(s => <span key={s.label}><i style={{ background: s.color }} />{s.label} <span className="mute">{formatSize(s.bytes)}</span></span>)}</div>}
        </div>}
        {sizes && <div className="grp" style={{ marginTop: 10, padding: 0 }}><FolderSizes context={context} /></div>}

        <h2>Free Up Space</h2>
        <div className="grp">
          {large.error && !large.value ? <Row title={<span className="bad-text">{large.error}</span>}><button type="button" className="btn" onClick={() => void large.reload()}>Try Again</button></Row>
            : !large.value ? <Row title={<span className="mute">Looking for large files…</span>} />
            : !files.length ? <Row title={<span className="mute">No files over 20 MB</span>} />
            : files.map(f => {
              const copy = copyOf(f)
              return (
                <div className="row" key={f.path}>
                  <input type="checkbox" aria-label={`Select ${f.name}`} disabled={!copy} checked={ticked.has(f.path) && !!copy} style={{ accentColor: 'var(--accent)' }}
                    onChange={() => setTicked(t => { const n = new Set(t); if (!n.delete(f.path)) n.add(f.path); return n })} />
                  <button type="button" className="openable grow" style={{ display: 'flex', gap: 10, alignItems: 'center' }} aria-label={`Preview ${f.name}`} onClick={() => setLook(f.path)}>
                    <span className="small"><Thumb file={f} context={context} /></span>
                    <span className="grow" style={{ display: 'block' }}>
                      <span className="cut" style={{ display: 'block' }}>{f.name}</span>
                      <span className="sub cut" style={{ display: 'block' }}>{folderLabel(f.path)}. {!copies ? 'Looking on this Mac…' : copy ? 'Copy on this Mac' : 'Not on this Mac'}</span>
                    </span>
                  </button>
                  <span className="second num">{formatSize(f.size)}</span>
                  <IconButton icon="eye" label="Preview" onClick={() => setLook(f.path)} />
                  <IconButton icon="files" label="Show in Files" onClick={() => openFolder(f.path.slice(0, f.path.lastIndexOf('/')))} />
                  {copy ? <IconButton icon="search" label="Show the copy in Finder" onClick={() => finder(copy)} />
                    : <IconButton icon="down" label="Save to Mac" onClick={() => void save([f])} />}
                </div>
              )
            })}
        </div>
        <p className="note">Only files with a copy on this Mac can be selected. Both copies are compared completely before anything is removed. Files of installed apps are not listed.</p>

        <h2>Trash</h2>
        <div className="grp">
          {trash.error && !trash.value ? <Row title={<span className="bad-text">{trash.error}</span>} />
            : !trash.value ? <Row title={<span className="mute">Reading…</span>} />
            : !trash.value.length ? <Row title={<span className="mute">Trash is empty</span>} />
            : trash.value.map(t => <Row key={t.id} title={t.name} sub={`From ${folderLabel(t.origin)}`}><span className="second num">{formatSize(t.bytes)}</span><button type="button" className="btn" onClick={() => void putBack(t)}>Put Back</button></Row>)}
        </div>
        {!!trash.value?.length && <p className="note" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>These still use space on the phone.
          <button type="button" className="btn bad" onClick={() => setAsk({ empty: trash.value ?? [] })}>Empty Trash…</button></p>}

      {look && <QuickLook files={files} path={look} context={context} onMove={setLook} onClose={() => setLook(null)} onOpen={openOnMac}
        actions={f => {
          const copy = copyOf(f)
          return copy ? <><button type="button" className="btn" onClick={() => finder(copy)}>Show Copy in Finder</button>
            <button type="button" className="btn bad" onClick={() => { setLook(null); setAsk({ remove: [f] }) }}>Remove from Phone…</button></>
            : <button type="button" className="btn go" onClick={() => void save([f])}>Save to Mac</button>
        }} />}

      {ask && 'remove' in ask && <Sheet label="Remove from phone" onClose={() => { if (!busy) setAsk(null) }}>
        <h2>Remove {ask.remove.length === 1 ? `"${ask.remove[0].name}"` : `${ask.remove.length} files`} from the phone?</h2>
        <p className="second">Frees {formatSize(ask.remove.reduce((n, f) => n + f.size, 0))}. The copies on this Mac stay. Files that turn out to be different are kept. This cannot be undone on the phone.</p>
        <div className="end"><span className="grow mute" role="status">{busy}</span>
          <button type="button" className="btn" disabled={!!busy} onClick={() => setAsk(null)}>Cancel</button>
          <button type="button" className="btn bad" disabled={!!busy} onClick={() => void remove(ask.remove)}>Remove from Phone</button></div>
      </Sheet>}
      {ask && 'empty' in ask && <Sheet label="Empty trash" onClose={() => { if (!busy) setAsk(null) }}>
        <h2>Delete {ask.empty.length === 1 ? `"${ask.empty[0].name}"` : `these ${ask.empty.length} items`} for good?</h2>
        <p className="second">This cannot be undone.</p>
        <div className="end"><span className="grow mute" role="status">{busy}</span>
          <button type="button" className="btn" disabled={!!busy} onClick={() => setAsk(null)}>Cancel</button>
          <button type="button" className="btn bad" disabled={!!busy} onClick={() => void empty(ask.empty)}>Empty Trash</button></div>
      </Sheet>}
    </Page>
  )
}
