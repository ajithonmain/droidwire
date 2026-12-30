import { useEffect, useState } from 'react'
import type { AppFace, DeviceContext } from '@droidwire/shared'

/** As many as the phone draws in well under a second or two; the rest follows in further calls. */
const AT_ONCE = 40
const known = new Map<string, AppFace | null>()
const watchers = new Set<() => void>()
let queue: Promise<void> = Promise.resolve()

const keyOf = (serial: string, pkg: string): string => `${serial}|${pkg}`

function request(pkgs: string[], ctx: DeviceContext): void {
  queue = queue.then(async () => {
    const missing = pkgs.filter(p => !known.has(keyOf(ctx.serial, p)))
    for (let i = 0; i < missing.length; i += AT_ONCE) {
      const part = missing.slice(i, i + AT_ONCE)
      const faces = await window.droidwire.appFaces(part, ctx)
      // Asked for but not answered: keeps its letter instead of being asked for again and again
      for (const p of part) known.set(keyOf(ctx.serial, p), faces.find(f => f.pkg === p) ?? null)
      watchers.forEach(w => w())
    }
  }).catch(() => { /* Letters stay; the next visit to the page asks again */ })
}

/** After installing: an update may bring another icon. */
export const forgetFaces = (): void => known.clear()

/** The real name and icon of apps on the phone, as soon as they are known. */
export function useAppFaces(pkgs: string[] | undefined, ctx: DeviceContext): (pkg: string) => AppFace | undefined {
  const [, redraw] = useState(0)
  const list = pkgs?.join(' ')
  useEffect(() => {
    const changed = (): void => redraw(n => n + 1)
    watchers.add(changed)
    return () => { watchers.delete(changed) }
  }, [])
  useEffect(() => {
    if (list) request([...new Set(list.split(' '))], { serial: ctx.serial, transport: ctx.transport })
  }, [list, ctx.serial, ctx.transport])
  return pkg => known.get(keyOf(ctx.serial, pkg)) ?? undefined
}
