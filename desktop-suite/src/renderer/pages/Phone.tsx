import { useMemo, useState } from 'react'
import type { CallState } from '@droidwire/shared'
import { findContacts } from '../lib/suite'
import { Page, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import type { PageProps } from './types'

const initials = (name: string): string => name.split(/\s+/).slice(0, 2).map(w => [...w][0] ?? '').join('').toUpperCase()

export function Phone({ context, tell, call, onCall }: PageProps & { call: CallState; onCall: (action: 'dial' | 'answer' | 'end', number?: string) => Promise<void> }) {
  const { value: contacts, error, reload } = usePhone(context, ctx => window.droidwire.contacts(ctx))
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const shown = useMemo(() => findContacts(contacts ?? [], query), [contacts, query])
  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try { await work() } catch (e) { tell(errorText(e), 'error') } finally { setBusy(false) }
  }
  const count = contacts?.length ?? 0
  return (
    <Page title="Calls" status={<span role="status">{call === 'ringing' ? 'Incoming call' : call !== 'idle' ? 'Call in progress. Sound is on the phone.' : contacts ? `${count} ${count === 1 ? 'contact' : 'contacts'} on this phone` : error ? 'Contacts could not be read' : 'Reading contacts…'}</span>}
      actions={<>
        {call === 'ringing' && <button type="button" className="btn go" disabled={busy} onClick={() => void act(() => onCall('answer'))}>Answer</button>}
        {call !== 'idle' && <button type="button" className="btn bad" disabled={busy} onClick={() => void act(() => onCall('end'))}>{call === 'ringing' ? 'Decline' : 'Hang Up'}</button>}
        <input className="field" type="search" placeholder="Search contacts" aria-label="Search contacts" value={query} onChange={e => setQuery(e.target.value)} disabled={!count} style={{ width: 200 }} />
      </>}>
      <h2>Contacts</h2>
      <div className="grp people" tabIndex={0} role="list" aria-label="Contacts">
        {error && !contacts ? <div className="empty" role="alert">{error}<br /><button type="button" className="btn" onClick={() => void reload()}>Try Again</button></div>
          : !contacts ? <div className="empty">Reading contacts…</div>
          : !shown.length ? <div className="empty">{query ? 'No matching contacts' : 'No contacts with a number on this phone'}</div>
          : shown.map((c, i) => c.numbers.map((n, j) => (
            <div className="row person" role="listitem" key={`${i}.${j}.${n.number}`}>
              <span className="face" aria-hidden="true">{initials(c.name)}</span>
              <div className="grow"><div className="cut">{c.name}</div><div className="sub cut num">{n.label} · {n.number}</div></div>
              <button type="button" className="btn" disabled={busy || call !== 'idle'} aria-label={`Call ${c.name}, ${n.label}`} onClick={() => void act(() => onCall('dial', n.number))}>Call</button>
            </div>)))}
      </div>
      <p className="note">You talk on the phone. The Mac dials, answers and hangs up. Contacts are read from the phone and never saved here.</p>
    </Page>
  )
}
