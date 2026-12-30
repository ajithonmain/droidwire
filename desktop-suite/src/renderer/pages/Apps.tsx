import { useState } from 'react'
import { AppIcon } from '../components/AppIcon'
import { usePhoneWindows } from '../hooks/usePhoneWindows'
import { forgetFaces, useAppFaces } from '../lib/appFaces'
import { appName } from '../lib/suite'
import { Segments, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import type { PageProps } from './types'

export function Apps({ context, tell, onExport }: PageProps & { onExport: (apkPath: string, fileName: string) => void }) {
  const [system, setSystem] = useState(false)
  return <List key={String(system)} {...{ context, tell, onExport, system, setSystem }} />
}

function List({ context, tell, onExport, system, setSystem }: Pick<PageProps, 'context' | 'tell'> & { onExport: (a: string, f: string) => void; system: boolean; setSystem: (s: boolean) => void }) {
  const { value: apps, error, reload } = usePhone(context, ctx => window.droidwire.listApps(system, ctx))
  const faceOf = useAppFaces(apps?.map(a => a.pkg), context)
  const nameOf = (pkg: string): string => faceOf(pkg)?.name ?? appName(pkg)
  const windows = usePhoneWindows(context)
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const shown = (() => {
    const q = query.trim().toLowerCase()
    return (apps ?? []).map(a => ({ ...a, name: nameOf(a.pkg) })).filter(a => !q || a.pkg.toLowerCase().includes(q) || a.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name))
  })()
  const app = shown.find(a => a.pkg === chosen)

  const run = async (what: string, work: () => Promise<string | null>): Promise<void> => {
    setBusy(what)
    try { const said = await work(); if (said) tell(said, 'success') } catch (e) { tell(errorText(e), 'error') } finally { setBusy(null) }
  }
  const open = (pkg: string): Promise<void> => run('open', async () => { await window.droidwire.launchApp(pkg, context); return `${nameOf(pkg)} opened on the phone` })
  const openWindow = (pkg: string): Promise<void> => run('window', async () => { await window.droidwire.windowOpen({ pkg, name: nameOf(pkg), scale: 'normal', place: null }, context); return null })
  const openDesktop = (pkg: string): Promise<void> => run('desktop', async () => { await window.droidwire.windowOnDesktop(pkg, context); return null })
  const install = (): Promise<void> => run('install', async () => {
    const files = await window.droidwire.pickFiles('Choose APK files to install on the phone')
    for (const f of files) await window.droidwire.installApk(f, context)
    if (!files.length) return null
    forgetFaces()
    await reload()
    return files.length === 1 ? 'App installed' : `${files.length} apps installed`
  })
  const step = (e: React.KeyboardEvent): void => {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    if (by) {
      e.preventDefault()
      const to = shown[Math.min(shown.length - 1, Math.max(0, shown.findIndex(a => a.pkg === chosen) + by))]
      if (to) { setChosen(to.pkg); document.getElementById(`app-${to.pkg}`)?.scrollIntoView({ block: 'nearest' }) }
    } else if (e.key === 'Enter' && app) void open(app.pkg)
  }

  return (
    <div className="page">
      <div className="bar">
        <button type="button" className="btn" disabled={!app || !!busy} onClick={() => app && void open(app.pkg)}>{busy === 'open' ? 'Opening…' : 'Open on Phone'}</button>
        <button type="button" className="btn" disabled={!app || !!busy} onClick={() => app && void openWindow(app.pkg)}>{busy === 'window' ? 'Opening…' : 'Open in Window'}</button>
        {windows.some(w => !w.pkg && w.state === 'open') && <button type="button" className="btn" disabled={!app || !!busy} onClick={() => app && void openDesktop(app.pkg)}>Open on Desktop</button>}
        <button type="button" className="btn" disabled={!app} onClick={() => app && onExport(app.apkPath, `${app.pkg}.apk`)}>Export APK</button>
        <button type="button" className="btn" disabled={!!busy} onClick={() => void install()}>{busy === 'install' ? 'Installing…' : 'Install APK…'}</button>
        <span className="grow" />
        <Segments label="Which apps" value={system ? 'all' : 'own'} options={[['own', 'Installed'], ['all', 'All']]} onChange={v => setSystem(v === 'all')} />
        <input className="field" type="search" placeholder="Search" aria-label="Search apps" value={query} onChange={e => setQuery(e.target.value)} style={{ width: 160 }} />
      </div>
      <div className="scroll" tabIndex={0} role="listbox" aria-label="Apps" aria-activedescendant={app ? `app-${app.pkg}` : undefined} onKeyDown={step}>
        {error && !apps ? <div className="empty" role="alert">{error}<br /><button type="button" className="btn" onClick={() => void reload()}>Try Again</button></div>
          : !apps ? <div className="empty" role="status">Reading apps…</div>
          : !shown.length ? <div className="empty">{query ? 'No matching apps' : 'No installed apps'}</div>
          : <div className="apps">{shown.map(a => (
            <div key={a.pkg} id={`app-${a.pkg}`} className="app" role="option" aria-selected={a.pkg === chosen} title={a.pkg} onClick={() => setChosen(a.pkg)} onDoubleClick={() => void open(a.pkg)}>
              <AppIcon pkg={a.pkg} name={a.name} face={faceOf(a.pkg)} size={54} />
              <div className="cut">{a.name}</div>
              <div className="sub cut">{a.pkg}</div>
            </div>))}</div>}
      </div>
    </div>
  )
}
