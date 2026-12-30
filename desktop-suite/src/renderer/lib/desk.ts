import type { DeskApp, DeskWindow } from '../../shared/types.ts'

const FIRST_PINS = ['com.android.chrome', 'com.google.android.apps.nbu.files', 'com.google.android.apps.photos', 'com.android.vending', 'com.android.settings']

/** Package names on the taskbar. Until the user changes them: a few that most phones have. */
export function readPins(saved: unknown): string[] {
  return Array.isArray(saved) ? [...new Set(saved.filter((p): p is string => typeof p === 'string'))] : FIRST_PINS
}

export interface Task { app: DeskApp; windows: DeskWindow[] }

/** Pinned apps in their order, then the others that have a window, oldest window first so that nothing jumps. */
export function tasks(apps: DeskApp[], windows: DeskWindow[], pins: string[]): Task[] {
  const byAge = [...windows].sort((a, b) => a.id - b.id)
  const order = [...new Set([...pins, ...byAge.map(w => w.pkg)])]
  return order.flatMap(pkg => {
    const mine = byAge.filter(w => w.pkg === pkg)
    const app = apps.find(a => a.pkg === pkg)
    // Something without an icon in the launcher can still open a window
    if (app) return [{ app, windows: mine }]
    return mine.length ? [{ app: { id: '', pkg, name: mine[0]?.title || pkg, single: true }, windows: mine }] : []
  })
}

/** Best matches first: a name that starts with it, a word that does, then anywhere. */
export function findApps(apps: DeskApp[], query: string): DeskApp[] {
  const q = query.trim().toLowerCase()
  if (!q) return apps
  const rank = (name: string): number => { const n = name.toLowerCase(); return n.startsWith(q) ? 0 : n.includes(` ${q}`) ? 1 : n.includes(q) ? 2 : 3 }
  return apps.map(a => ({ a, r: rank(a.name) })).filter(x => x.r < 3).sort((x, y) => x.r - y.r).map(x => x.a)
}

export const LAUNCHER = { w: 580, h: 460 }
const ROW = 32
/** Room for the menu of one app: name, windows, places and what can be done. */
export const menuSize = (app: DeskApp, windows: number): { w: number; h: number } =>
  ({ w: 264, h: 12 + ROW + windows * ROW + (windows ? 46 : 0) + (windows && app.single ? 0 : ROW) + (app.id ? ROW : 0) + (windows > 1 ? ROW : 0) })
