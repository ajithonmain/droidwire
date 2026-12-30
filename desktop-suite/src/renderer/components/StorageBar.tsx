import type { StorageInfo } from '@droidwire/shared'
import { formatSize } from '../lib/format'
import type { Slice } from '../lib/suite'

export function StorageBar({ storage, slices }: { storage: StorageInfo; slices: Slice[] }) {
  const shown = slices.length ? slices : [{ label: 'Used', bytes: storage.used, color: 'var(--accent)' }]
  return (
    <div className="sbar" role="img" aria-label={shown.map(s => `${s.label} ${formatSize(s.bytes)}`).join(', ')}>
      {shown.map(s => <i key={s.label} style={{ width: `${(s.bytes / storage.total) * 100}%`, background: s.color }} />)}
    </div>
  )
}
