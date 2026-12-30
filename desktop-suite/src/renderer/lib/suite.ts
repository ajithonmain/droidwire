import type { DesktopScale, FileNode, PhoneContact, WindowWish } from '@droidwire/shared'

export const ROOT = '/storage/emulated/0'
export type Page = 'overview' | 'files' | 'photos' | 'apps' | 'mirror' | 'desktop' | 'storage' | 'phone'

/** Packages say what they are only by name: com.google.android.apps.maps becomes "Maps". */
export function appName(pkg: string): string {
  const dull = new Set(['com', 'org', 'net', 'io', 'android', 'app', 'apps', 'mobile', 'client', 'google', 'main', 'free', 'pro', 'lite'])
  const parts = pkg.split('.')
  const word = [...parts].reverse().find(p => !dull.has(p.toLowerCase())) ?? parts[parts.length - 1]
  const text = word.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Many phones repeat the maker in the model: "motorola" and "motorola edge 20 fusion". */
export const phoneName = (maker: string, model: string): string =>
  (model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`).trim().replace(/^./, c => c.toUpperCase())

/** Favourites first, then by name. A search looks at names, and at numbers however they are written. */
export function findContacts(all: PhoneContact[], query: string): PhoneContact[] {
  const q = query.trim().toLocaleLowerCase()
  const digits = /^[\d\s()+.-]+$/.test(q) ? q.replace(/\D/g, '') : ''
  return all
    .filter(c => !q || c.name.toLocaleLowerCase().includes(q) || (!!digits && c.numbers.some(n => n.number.replace(/\D/g, '').includes(digits))))
    .sort((a, b) => Number(b.starred) - Number(a.starred) || a.name.localeCompare(b.name))
}

export type Album = 'all' | 'camera' | 'shots' | 'chat'
export function inAlbum(f: FileNode, album: Album): boolean {
  if (album === 'camera') return f.path.startsWith(`${ROOT}/DCIM/Camera/`)
  if (album === 'shots') return /\/screenshots?\//i.test(f.path)
  if (album === 'chat') return /^\/storage\/emulated\/0\/(Android\/media\/com\.whatsapp(\.w4b)?|WhatsApp( Business)?)\//.test(f.path)
  return true
}

/** WhatsApp sorts by folder: "WhatsApp Audio" and "WhatsApp Voice Notes" hold sound, "WhatsApp Documents" anything. */
export const isChatSound = (f: { path: string }): boolean => /\/WhatsApp (Business )?(Audio|Voice Notes)\//.test(f.path)

export interface Layout { name: string; windows: WindowWish[] }
/** Saved layouts, without anything damaged. */
export function readLayouts(data: unknown): Layout[] {
  const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
  const scales: DesktopScale[] = ['large', 'normal', 'small']
  const place = (v: unknown): WindowWish['place'] => {
    if (!object(v)) return null
    const { x, y, w, h } = v
    return typeof x === 'number' && typeof y === 'number' && typeof w === 'number' && typeof h === 'number' ? { x, y, w, h } : null
  }
  if (!Array.isArray(data)) return []
  return data.filter(object).flatMap(l => {
    if (typeof l.name !== 'string' || !l.name || !Array.isArray(l.windows)) return []
    const windows = l.windows.filter(object).flatMap((w): WindowWish[] =>
      typeof w.name === 'string' && (w.pkg === null || typeof w.pkg === 'string')
        ? [{ pkg: w.pkg, name: w.name, scale: scales.find(s => s === w.scale) ?? 'normal', place: place(w.place) }] : [])
    return windows.length ? [{ name: l.name, windows }] : []
  })
}

/** Splits files that are already sorted by date into months. */
export function byMonth(files: FileNode[]): { month: string; files: FileNode[] }[] {
  const out: { month: string; files: FileNode[] }[] = []
  for (const f of files) {
    const month = new Date(f.modified).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
    const last = out[out.length - 1]
    if (last?.month === month) last.files.push(f)
    else out.push({ month, files: [f] })
  }
  return out
}

/** New names for a batch: "Trip 1.jpg", "Trip 2.jpg"; every file keeps its own ending. */
export function numbered(files: { name: string }[], base: string, start: number): string[] {
  const width = String(start + files.length - 1).length
  return files.map((f, i) => {
    const dot = f.name.lastIndexOf('.')
    return `${base.trim()} ${String(start + i).padStart(width, '0')}${dot > 0 ? f.name.slice(dot) : ''}`
  })
}

export interface Slice { label: string; bytes: number; color: string }
/** Folder sizes as the parts of the storage bar. What no folder explains is Android, the apps and their data. */
export function storageSlices(entries: { name: string; bytes: number; isDir: boolean }[], used: number): Slice[] {
  const sum = (...names: string[]): number => entries.filter(e => e.isDir && names.includes(e.name)).reduce((n, e) => n + e.bytes, 0)
  const photos = sum('DCIM', 'Pictures', 'Movies')
  const downloads = sum('Download')
  const all = entries.reduce((n, e) => n + e.bytes, 0)
  return [
    { label: 'Photos and videos', bytes: photos, color: '#5E9CF5' },
    { label: 'Downloads', bytes: downloads, color: '#C8607F' },
    { label: 'Other files', bytes: all - photos - downloads, color: '#E0A03A' },
    { label: 'Apps and system', bytes: Math.max(0, used - all), color: '#82828C' },
  ].filter(s => s.bytes > 0)
}

export const folderLabel = (path: string): string => {
  const dir = path.slice(0, path.lastIndexOf('/'))
  return dir === ROOT ? 'Internal Storage' : dir.replace(`${ROOT}/`, '')
}
