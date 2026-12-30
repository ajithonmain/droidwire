import { useCallback, useEffect, useRef, useState } from 'react'
import type { DeviceContext, PhoneText } from '@droidwire/shared'
import { IconButton, Popover, Row, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import { appName } from '../lib/suite'
import { useAppFaces } from '../lib/appFaces'
import { AppIcon } from './AppIcon'

const KEY = 'droidwire.notices'
const wanted = (): boolean => { try { return localStorage.getItem(KEY) === '1' } catch { return false } }

/** Reads the phone's notifications while the user has switched that on. Nothing is stored and nothing is sent back. */
export function NotificationMenu({ context }: { context: DeviceContext }) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [on, setOn] = useState(wanted)
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const { value, error } = usePhone(on ? context : null, ctx => window.droidwire.notices(ctx), 12_000)
  const list = on ? value ?? [] : []
  const faceOf = useAppFaces(open ? list.map(n => n.pkg) : undefined, context)
  const nameOf = (pkg: string): string => faceOf(pkg)?.name ?? appName(pkg)
  const idOf = (n: { key: string; when: number }): string => `${n.key}|${n.when}`
  useEffect(() => { if (open && value) setSeen(new Set(value.map(idOf))) }, [open, value])
  const close = useCallback(() => setOpen(false), [])
  const change = (next: boolean): void => {
    setOn(next)
    try { localStorage.setItem(KEY, next ? '1' : '0') } catch { /* asked again next time */ }
  }
  return <>
    <IconButton innerRef={button} icon="bell" label="Notifications" expanded={open} onClick={() => setOpen(o => !o)} badge={list.filter(n => !seen.has(idOf(n))).length} />
    {open && <Popover anchor={button} label="Notifications" onClose={close}>
      <div style={{ display: 'flex' }}><h2 className="grow">Notifications</h2>{on && <span className="sub">Read only</span>}</div>
      {on && <div className="list" tabIndex={0} aria-label="Phone notifications">
        {error && !value ? <Row title={<span className="bad-text">{error}</span>} />
          : !value ? <Row title={<span className="mute">Reading…</span>} />
          : !list.length ? <Row title={<span className="mute">No notifications</span>} />
          : list.map(n => <div className="row" key={idOf(n)} style={{ alignItems: 'flex-start' }}>
            <AppIcon pkg={n.pkg} name={nameOf(n.pkg)} face={faceOf(n.pkg)} size={26} />
            <div className="grow"><div className="sub">{nameOf(n.pkg)}</div><b style={{ fontWeight: 600 }}>{n.title}</b><div className="second" style={{ overflowWrap: 'anywhere' }}>{n.text.slice(0, 300)}</div></div>
            {n.when > 0 && <span className="sub num">{new Date(n.when).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
          </div>)}
      </div>}
      <label className="row" style={on ? { borderTop: '1px solid var(--line)' } : undefined}>
        <span className="grow">Show phone notifications{!on && <span className="sub" style={{ display: 'block' }}>Shown in this window only, never saved</span>}</span>
        <input className="sw" type="checkbox" role="switch" checked={on} onChange={e => change(e.target.checked)} />
      </label>
    </Popover>}
  </>
}

const SYNC = 'droidwire.clipsync'
const synced = (): boolean => { try { return localStorage.getItem(SYNC) === '1' } catch { return false } }

/** Text to and from the phone's clipboard, by hand or by itself. Needs no mirror. */
export function ClipboardMenu({ context }: { context: DeviceContext }) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [on, setOn] = useState(synced)
  const [phone, setPhone] = useState<PhoneText | null>(null)
  const [said, setSaid] = useState<{ text: string; bad?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const { serial, transport } = context

  useEffect(() => {
    if (!on) return
    void window.droidwire.clipSync(true, { serial, transport }).catch(() => { /* the phone went away; it starts again with the next one */ })
  }, [on, serial, transport])
  useEffect(() => {
    if (!open) return
    let current = true
    setPhone(null)
    setSaid(null)
    window.droidwire.clipPhone({ serial, transport }).then(p => { if (current) setPhone(p) }).catch(e => { if (current) setSaid({ text: errorText(e), bad: true }) })
    return () => { current = false }
  }, [open, serial, transport])

  const change = (next: boolean): void => {
    setOn(next)
    if (!next) void window.droidwire.clipSync(false, context).catch(() => {})
    try { localStorage.setItem(SYNC, next ? '1' : '0') } catch { /* asked again next time */ }
  }
  const copy = async (work: () => Promise<void>, done: string): Promise<void> => {
    setBusy(true)
    setSaid(null)
    try { await work(); setSaid({ text: done }) } catch (e) { setSaid({ text: errorText(e), bad: true }) } finally { setBusy(false) }
  }
  const has = phone?.kind === 'text' || phone?.kind === 'secret'
  return <>
    <IconButton innerRef={button} icon="clip" label="Clipboard" expanded={open} onClick={() => setOpen(o => !o)} />
    {open && <Popover anchor={button} label="Clipboard" onClose={close}>
      <h2>Clipboard</h2>
      <div className="sub" style={{ marginTop: 8 }}>On the phone</div>
      <div className="clip" tabIndex={0} aria-label="Text on the phone's clipboard" aria-live="polite">
        {phone?.kind === 'text' ? phone.text.slice(0, 500)
          : <span className="mute">{phone === null ? (said?.bad ? 'Could not be read' : 'Reading…') : phone.kind === 'secret' ? 'Hidden: marked as secret' : phone.kind === 'locked' ? 'Unlock the phone to see it' : 'No text'}</span>}
      </div>
      <div style={{ display: 'flex', gap: 8, margin: '10px 0' }}>
        <button type="button" className="btn grow" style={{ justifyContent: 'center' }} disabled={busy || !has} onClick={() => void copy(() => window.droidwire.clipToMac(context), 'Copied to the Mac')}>Copy to Mac</button>
        <button type="button" className="btn grow" style={{ justifyContent: 'center' }} disabled={busy} onClick={() => void copy(async () => { await window.droidwire.clipToPhone(context); setPhone(await window.droidwire.clipPhone(context)) }, 'Copied to the phone')}>Send to Phone</button>
      </div>
      {said && <p className={said.bad ? 'note bad-text' : 'note'} role="status" style={{ margin: '0 0 8px' }}>{said.text}</p>}
      <label className="row" style={{ borderTop: '1px solid var(--line)' }}>
        <span className="grow">Keep both in sync<span className="sub" style={{ display: 'block' }}>Text only. Passwords marked as secret are left out.</span></span>
        <input className="sw" type="checkbox" role="switch" checked={on} onChange={e => change(e.target.checked)} />
      </label>
    </Popover>}
  </>
}
