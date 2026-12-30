import { useEffect, useState } from 'react'
import type { DesktopScale, PhoneWindow } from '@droidwire/shared'
import { useDesk } from '../hooks/useDesk'
import { usePhoneWindows } from '../hooks/usePhoneWindows'
import { readLayouts, type Layout } from '../lib/suite'
import { Group, Notice, Page, Row, Segments, errorText } from '../lib/ui'
import type { PageProps } from './types'

const STATE: Record<PhoneWindow['state'], string> = { starting: 'Opening…', open: 'Open', closing: 'Closing…' }

/** The phone's desktop, its app windows, and sets of them that open together. */
export function Desktop({ context, tell, go }: PageProps) {
  const windows = usePhoneWindows(context)
  const desktop = windows.find(w => !w.pkg)
  const desk = useDesk()
  const [scale, setScale] = useState<DesktopScale>('normal')
  const [layouts, setLayouts] = useState<Layout[]>([])
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { window.droidwire.persistGet('layouts').then(d => setLayouts(readLayouts(d))).catch(e => tell(errorText(e), 'error')) }, [tell])

  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try { await work() } catch (e) { tell(errorText(e), 'error') } finally { setBusy(false) }
  }
  const keep = async (next: Layout[]): Promise<void> => { await window.droidwire.persistSet('layouts', next); setLayouts(next) }
  const start = (): Promise<void> => run(() => window.droidwire.windowOpen({ pkg: null, name: 'Desktop', scale, place: null }, context))
  const save = (): Promise<void> => run(async () => {
    const label = name.trim()
    const places = await window.droidwire.windowPlaces(context)
    if (!places.length) throw new Error('Wait until a window is open, then save the layout.')
    await keep([...layouts.filter(l => l.name !== label), { name: label, windows: places }])
    setName('')
    tell(`Layout "${label}" saved`, 'success')
  })
  const open = (layout: Layout): Promise<void> => run(async () => {
    const failed: string[] = []
    for (const w of layout.windows) {
      try { await window.droidwire.windowOpen(w, context) } catch (e) { failed.push(`${w.name}: ${errorText(e)}`) }
    }
    if (failed.length) throw new Error(failed.join(' '))
  })
  const known = layouts.some(l => l.name === name.trim())

  return (
    <Page title="Desktop" status={desktop ? <span role="status">{desktop.state === 'open' ? 'The desktop is open' : STATE[desktop.state]}</span> : 'Apps in free windows, with a taskbar and launcher'}
      actions={desktop ? <>
        <button type="button" className="btn" disabled={desktop.state !== 'open'} onClick={() => void window.droidwire.windowFocus(desktop.id)}>Show</button>
        <button type="button" className="btn bad" disabled={desktop.state !== 'open'} onClick={() => void window.droidwire.windowClose(desktop.id)}>Close Desktop</button></>
        : <button type="button" className="btn go" disabled={busy} onClick={() => void start()}>Start Desktop</button>}>
      {desk?.free === false && <Notice kind="warn" title="Apps open on full screen only">To get windows, switch on "Enable freeform windows" in the phone's Developer options and restart it.</Notice>}
      <Group title="Options" note="The phone's own screen stays free. Right-click an app in the taskbar for a second window, or to put its window on one half. Closing the desktop closes the apps on it.">
        <Row title="Size of things" sub={desktop && 'Close the desktop to change it'}>
          <Segments<DesktopScale> label="Size of things" value={desktop ? desktop.scale as DesktopScale : scale} disabled={!!desktop} onChange={setScale} options={[['large', 'Large'], ['normal', 'Normal'], ['small', 'Small']]} /></Row>
      </Group>
      <Group title="App Windows" note="Right-click in a window goes back. Sound stays on the phone.">
        {windows.filter(w => w.pkg).map(w => <Row key={w.id} title={w.name} sub={STATE[w.state]}>
          <button type="button" className="btn" disabled={w.state !== 'open'} onClick={() => void window.droidwire.windowFocus(w.id)}>Show</button>
          <button type="button" className="btn" disabled={w.state === 'closing'} aria-label={`Close ${w.name}`} onClick={() => void window.droidwire.windowClose(w.id)}>Close</button>
        </Row>)}
        <Row title={<span className="mute">{windows.some(w => w.pkg) ? 'Another app' : 'No app is open in a window'}</span>}><button type="button" className="btn" onClick={() => go('apps')}>Choose in Apps</button></Row>
      </Group>
      <Group title="Layouts" note="A layout remembers which windows are open, and where. Opening it adds them to what is open already.">
        {layouts.map(l => <Row key={l.name} title={l.name} sub={l.windows.map(w => w.name).join(', ')}>
          <button type="button" className="btn" disabled={busy} aria-label={`Open layout ${l.name}`} onClick={() => void open(l)}>Open</button>
          <button type="button" className="btn" disabled={busy} aria-label={`Delete layout ${l.name}`} onClick={() => void run(() => keep(layouts.filter(o => o !== l)))}>Delete</button>
        </Row>)}
        <form className="row" onSubmit={e => { e.preventDefault(); if (name.trim() && windows.length) void save() }}>
          <input className="field sq grow" aria-label="Layout name" placeholder="Name for the open windows" maxLength={40} value={name} onChange={e => setName(e.target.value)} />
          <button type="submit" className="btn" disabled={busy || !name.trim() || !windows.length}>{known ? 'Replace Layout' : 'Save Layout'}</button>
        </form>
      </Group>
    </Page>
  )
}
