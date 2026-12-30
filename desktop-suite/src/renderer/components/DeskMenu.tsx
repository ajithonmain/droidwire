import { useEffect, useMemo, useRef, useState } from 'react'
import type { DeskAct, DeskMenu as Menu, DeskState } from '@droidwire/shared'
import { useDesk, useDeskMenu } from '../hooks/useDesk'
import { useAppFaces } from '../lib/appFaces'
import { findApps, menuSize, readPins, tasks } from '../lib/desk'
import { Icon } from '../lib/icons'
import { AppIcon } from './AppIcon'

const close = (): Promise<void> => window.droidwire.deskMenu(null)

/** What opens above the taskbar: every app, or the windows of one. A panel of its own, so that it can take the keyboard. */
export function DeskMenu() {
  const desk = useDesk()
  const menu = useDeskMenu()
  const open = menu !== null
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent): void => { if (e.key === 'Escape') { e.preventDefault(); void close() } }
    const away = (): void => { void close() }
    document.addEventListener('keydown', key)
    window.addEventListener('blur', away)
    return () => { document.removeEventListener('keydown', key); window.removeEventListener('blur', away) }
  }, [open])
  // Before it is opened, so that the icons are there by then
  const context = useMemo(() => ({ transport: 'adb' as const, serial: desk?.serial ?? '' }), [desk?.serial])
  useAppFaces(desk?.ready ? desk.apps.map(a => a.pkg) : undefined, context)
  if (!desk || !menu) return null
  return <div className="page desk-menu" onContextMenu={e => e.preventDefault()}>{menu.pkg === null ? <Launcher desk={desk} /> : <OfApp key={menu.pkg} desk={desk} menu={menu} pkg={menu.pkg} />}</div>
}

/** Closes first, so that the keyboard goes back to the desktop. */
const act = (a: DeskAct): void => { void close().then(() => window.droidwire.deskDo(a)).catch(() => {}) }

function useFaces(desk: DeskState, pkgs: string[]) {
  const context = useMemo(() => ({ transport: 'adb' as const, serial: desk.serial }), [desk.serial])
  return useAppFaces(pkgs, context)
}

function Launcher({ desk }: { desk: DeskState }) {
  const [query, setQuery] = useState('')
  const faceOf = useFaces(desk, desk.apps.map(a => a.pkg))
  const found = findApps(desk.apps, query)
  const start = (app: string, another: boolean): void => act({ kind: 'start', app, another })
  return (
    <>
      <form className="desk-find" onSubmit={e => { e.preventDefault(); if (found[0]) start(found[0].id, false) }}>
        <input autoFocus className="field grow" type="search" aria-label="Find an app" placeholder="Find an app" value={query} onChange={e => setQuery(e.target.value)} />
      </form>
      <div className="scroll desk-apps">
        {found.map(a => (
          <button key={a.id} type="button" className="app" aria-label={a.name} onClick={e => start(a.id, e.metaKey || e.altKey)}
            onContextMenu={e => {
              e.preventDefault()
              const n = desk.windows.filter(w => w.pkg === a.pkg).length
              void window.droidwire.deskMenu({ pkg: a.pkg, x: e.clientX, ...menuSize(a, n) })
            }}>
            <AppIcon pkg={a.pkg} name={a.name} face={faceOf(a.pkg)} size={44} />
            <span className="cut">{a.name}</span>
          </button>
        ))}
        {!found.length && <div className="empty">No app with that name</div>}
      </div>
    </>
  )
}

function OfApp({ desk, menu, pkg }: { desk: DeskState; menu: Menu; pkg: string }) {
  const [pins, setPins] = useState<string[] | null>(null)
  const faceOf = useFaces(desk, [pkg])
  const first = useRef<HTMLDivElement>(null)
  useEffect(() => { window.droidwire.persistGet('desk-pins').then(p => setPins(readPins(p))).catch(() => {}) }, [menu])
  useEffect(() => first.current?.querySelector('button')?.focus({ preventScroll: true }), [])
  const task = tasks(desk.apps, desk.windows, [pkg]).find(t => t.app.pkg === pkg)
  const gone = !task
  useEffect(() => { if (gone) void close() }, [gone])
  if (!task) return null
  const { app, windows } = task
  const name = faceOf(pkg)?.name ?? app.name
  // The list of the phone is from front to back
  const front = desk.windows.find(w => w.pkg === pkg)
  const pinned = pins?.includes(pkg)
  const pin = async (): Promise<void> => {
    if (pins) await window.droidwire.persistSet('desk-pins', pinned ? pins.filter(p => p !== pkg) : [...pins, pkg])
    await close()
  }
  const closeAll = async (): Promise<void> => { await close(); for (const w of windows) await window.droidwire.deskDo({ kind: 'close', id: w.id }).catch(() => {}) }
  return (
    <div ref={first} className="scroll desk-list">
      <div className="desk-item head"><AppIcon pkg={pkg} name={name} face={faceOf(pkg)} size={18} /><span className="cut">{name}</span></div>
      {windows.map((w, i) => {
        const label = w.title && w.title !== name ? w.title : `Window ${i + 1}`
        return (
          <div key={w.id} className="desk-item">
            <button type="button" className="grow cut" aria-label={`Show ${label}`} onClick={() => act({ kind: 'front', id: w.id })}>{label}{!w.visible && <span className="mute"> (minimised)</span>}</button>
            <button type="button" className="icb" aria-label={`Close ${label}`} onClick={() => void window.droidwire.deskDo({ kind: 'close', id: w.id }).catch(() => {})}><Icon name="x" size={13} /></button>
          </div>
        )
      })}
      {front && <div className="desk-snap" role="group" aria-label="Place the front window">
        {([['left', 'Left Half', 'snapl'], ['right', 'Right Half', 'snapr'], ['full', 'Fill', 'snapf'], ['window', 'Window', 'snapw']] as const).map(([side, label, icon]) =>
          <button key={side} type="button" aria-label={label} title={label} onClick={() => act({ kind: 'snap', id: front.id, side })}><Icon name={icon} size={20} /></button>)}
      </div>}
      {!(windows.length && app.single) && <button type="button" className="desk-item" onClick={() => act({ kind: 'start', app: app.id, another: windows.length > 0 })}>{windows.length ? 'New Window' : 'Open'}</button>}
      {app.id && <button type="button" className="desk-item" disabled={!pins} onClick={() => void pin()}>{pinned ? 'Remove from Taskbar' : 'Keep in Taskbar'}</button>}
      {windows.length > 1 && <button type="button" className="desk-item" onClick={() => void closeAll()}>Close All Windows</button>}
    </div>
  )
}
