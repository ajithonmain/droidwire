import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DeskAct, DeviceContext } from '@droidwire/shared'
import { useDesk, useDeskMenu } from '../hooks/useDesk'
import { useAppFaces } from '../lib/appFaces'
import { LAUNCHER, menuSize, readPins, tasks, type Task } from '../lib/desk'
import { Icon } from '../lib/icons'
import { useTheme } from '../lib/ThemeContext'
import { usePhone } from '../lib/usePhone'
import { AppIcon } from './AppIcon'

const centre = (e: { currentTarget: HTMLElement }): number => { const r = e.currentTarget.getBoundingClientRect(); return r.left + r.width / 2 }

function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 5000); return () => clearInterval(t) }, [])
  return <span className="num">{now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>
}

function Battery({ context }: { context: DeviceContext }) {
  const { value } = usePhone(context, ctx => window.droidwire.batteryDetail(ctx), 60_000)
  return value?.level === undefined ? null : <span className="num" title="Phone battery">{value.level}%</span>
}

/** The taskbar of the phone's desktop, in a panel of its own (src-tauri/src/desk.rs). */
export function DeskBar() {
  const desk = useDesk()
  const menu = useDeskMenu()
  const [pins, setPins] = useState<string[]>([])
  const [notice, setNotice] = useState('')
  const serial = desk?.serial
  const context = useMemo(() => (serial ? { transport: 'adb' as const, serial } : null), [serial])
  // The menu may have changed them
  useEffect(() => { window.droidwire.persistGet('desk-pins').then(p => setPins(readPins(p))).catch(() => setPins(readPins(null))) }, [menu])
  const news = desk?.notice.id ?? 0
  const text = desk?.notice.text ?? ''
  useEffect(() => {
    if (!news) return
    setNotice(text)
    const t = setTimeout(() => setNotice(''), 5000)
    return () => clearTimeout(t)
  }, [news, text])
  const say = useCallback((e: unknown) => setNotice(e instanceof Error ? e.message : String(e)), [])
  const act = (a: DeskAct): void => { void window.droidwire.deskDo(a).catch(say) }
  const { mode } = useTheme()
  const ready = desk?.ready ?? false
  // The title bars are drawn by the phone
  useEffect(() => { if (ready) void window.droidwire.deskDo({ kind: 'theme', dark: mode === 'dark' }).catch(() => {}) }, [ready, mode])
  if (!desk || !context) return null
  return <Bar key={context.serial} context={context} list={tasks(desk.apps, desk.windows, pins)} ready={desk.ready} menu={menu?.pkg} act={act} notice={notice}
    ask={(pkg, x, size) => void window.droidwire.deskMenu({ pkg, x, ...size }).catch(say)} />
}

function Bar({ context, list, ready, menu, act, ask, notice }: {
  context: DeviceContext; list: Task[]; ready: boolean; menu: string | null | undefined; act: (a: DeskAct) => void; notice: string
  ask: (pkg: string | null, x: number, size: { w: number; h: number }) => void
}) {
  const faceOf = useAppFaces(list.map(t => t.app.pkg), context)
  const press = (t: Task, x: number): void => {
    const [only, more] = t.windows
    if (!only) act({ kind: 'start', app: t.app.id, another: false })
    else if (more) ask(t.app.pkg, x, menuSize(t.app, t.windows.length))
    else act({ kind: only.focused && only.visible ? 'back' : 'front', id: only.id })
  }
  return (
    <div className="desk" onContextMenu={e => e.preventDefault()}>
      <button type="button" className="desk-b" aria-label="All Apps" aria-expanded={menu === null} title="All Apps" disabled={!ready} onClick={e => ask(null, centre(e), LAUNCHER)}><Icon name="apps" size={18} /></button>
      <div className="desk-tasks" role="toolbar" aria-label="Apps">
        {list.map(t => {
          const name = faceOf(t.app.pkg)?.name ?? t.app.name
          const front = t.windows.some(w => w.focused && w.visible)
          return (
            <button key={t.app.pkg} type="button" className="desk-b" aria-label={t.windows.length ? `${name}, ${t.windows.length} open` : name} title={name} aria-pressed={front}
              aria-expanded={menu === t.app.pkg} disabled={!ready} onClick={e => press(t, centre(e))}
              onContextMenu={e => { e.preventDefault(); ask(t.app.pkg, centre(e), menuSize(t.app, t.windows.length)) }}>
              <AppIcon pkg={t.app.pkg} name={name} face={faceOf(t.app.pkg)} size={24} />
              <span className="desk-dots" aria-hidden="true">{t.windows.slice(0, 4).map(w => <i key={w.id} />)}</span>
            </button>
          )
        })}
      </div>
      <span className="desk-say cut" role="status">{notice || (ready ? '' : 'Starting…')}</span>
      <button type="button" className="desk-b" aria-label="Back" title="Back" onClick={() => act({ kind: 'return' })}><Icon name="back" size={17} /></button>
      <button type="button" className="desk-b" aria-label="Show Desktop" title="Show Desktop" disabled={!ready} onClick={() => act({ kind: 'home' })}><Icon name="desktop" size={17} /></button>
      <div className="desk-end"><Battery context={context} /><Clock /></div>
    </div>
  )
}
