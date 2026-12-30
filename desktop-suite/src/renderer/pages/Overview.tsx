import { useEffect, useState } from 'react'
import type { JobSummary, PhoneAction } from '@droidwire/shared'
import { NowPlaying } from '../components/NowPlaying'
import { StorageBar } from '../components/StorageBar'
import { formatPercent, formatSize } from '../lib/format'
import { Icon, type IconName } from '../lib/icons'
import { Group, KeyButton, PageHead, Row, errorText } from '../lib/ui'
import { usePhone } from '../lib/usePhone'
import { useMacCopies } from '../lib/useMacCopies'
import { phoneName } from '../lib/suite'
import { hasPicture } from '../lib/thumbs'
import type { PageProps } from './types'

// Only what is of use without seeing the phone. Back, Home and Recents are on the Mirror page.
const KEYS: [PhoneAction, string, IconName][] = [
  ['volumeDown', 'Volume Down', 'voldn'], ['mute', 'Mute', 'mute'], ['volumeUp', 'Volume Up', 'volup'], ['wake', 'Wake Screen', 'wake'], ['sleep', 'Screen Off', 'x'],
]

interface Props extends PageProps {
  unfinished: JobSummary[]
  onRestart: (id: string) => void
  onSend: () => void
  onScreenshot: () => void
  onImport: () => void
}

function useClock(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 10_000); return () => clearInterval(t) }, [])
  return now
}

export function Overview({ context, storage, go, tell, finished, unfinished, onRestart, onSend, onScreenshot, onImport }: Props) {
  const now = useClock()
  const [busy, setBusy] = useState(false)
  const press = async (action: PhoneAction): Promise<void> => {
    setBusy(true)
    try { await window.droidwire.phoneAction(action, context) } catch (e) { tell(errorText(e), 'error') } finally { setBusy(false) }
  }
  const detail = usePhone(context, ctx => window.droidwire.deviceDetail(ctx)).value
  const battery = usePhone(context, ctx => window.droidwire.batteryDetail(ctx), 60_000).value
  const photos = usePhone(context, ctx => window.droidwire.photos(ctx), 0, finished).value
  const copies = useMacCopies(photos, finished)
  const missing = copies && photos ? photos.filter(p => hasPicture(p) && !copies.get(p.path)).length : 0
  const stopped = unfinished.filter(j => j.state !== 'completed' && !j.tracked)
  const wifi = /:\d+$|_adb-tls/.test(context.serial)
  return (
    <div className="page">
      <div className="scroll">
        <div className="over">
          <div className="phone" aria-hidden="true"><div>
            <b className="num">{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</b>
            <span>{now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long' })}</span>
          </div></div>
          <div className="form">
            <PageHead title={detail ? phoneName(detail.manufacturer, detail.model) : 'Reading phone…'} status={<>
              {detail && `Android ${detail.androidVersion}, connected by ${wifi ? 'Wi-Fi' : 'USB'}.`}
              {battery && battery.level >= 0 && ` Battery ${battery.level}%, ${battery.status.toLowerCase()}.`}
            </>} actions={<>
              <button type="button" className="btn" onClick={onSend}><Icon name="up" size={14} />Send Files</button>
              <button type="button" className="btn" onClick={onScreenshot}><Icon name="cam" size={14} />Screenshot</button>
            </>} />
            {(missing > 0 || stopped.length > 0) && <Group>
              {missing > 0 && <Row title={`${missing} ${missing === 1 ? 'photo or video' : 'photos and videos'} not on this Mac`}><button type="button" className="btn" onClick={onImport}>Import…</button></Row>}
              {stopped.slice(0, 3).map(j => <Row key={j.id} title={`${j.fileName} stopped at ${formatPercent(j.bytesDone, j.bytesTotal)}%`} sub={j.failureMessage ?? undefined}>
                <button type="button" className="btn" disabled={!!j.needsConfirm || !j.deviceConnected} onClick={() => onRestart(j.id)}>Restart</button>
              </Row>)}
            </Group>}
            {storage && storage.total > 0 && <Group title="Storage"><button type="button" onClick={() => go('storage')} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '10px 0' }}>
                <span style={{ display: 'flex', marginBottom: 8 }}><span className="grow num">{formatSize(storage.free)} available of {formatSize(storage.total)}</span><span className="mute"><Icon name="chev" size={13} /></span></span>
                <StorageBar storage={storage} slices={[]} />
              </button></Group>}
            <Group title="Sound and Screen">
              <div className="keys">
                {KEYS.map(([action, label, icon]) => <KeyButton key={action} icon={<Icon name={icon} />} label={label} disabled={busy} onClick={() => void press(action)} />)}
              </div>
              <NowPlaying context={context} tell={tell} />
            </Group>
            {detail && battery && <Group title="About">
                {([['Security update', detail.securityPatch], ['Build', detail.buildId], ['Serial', detail.serial], ['Battery health', battery.health],
                  ['Battery temperature', battery.temperatureC === null ? '' : `${battery.temperatureC.toFixed(1)} °C`]] as const)
                  .filter(([, v]) => v).map(([k, v]) => <Row key={k} title={k}><span className="second num cut">{v}</span></Row>)}
              </Group>}
          </div>
        </div>
      </div>
    </div>
  )
}
