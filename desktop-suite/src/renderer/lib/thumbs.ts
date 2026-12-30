import type { DeviceContext, FileNode } from '@droidwire/shared'

export interface Thumb { src: string; turn: number }

/** A few at a time: every small picture is a call to the phone. */
const AT_ONCE = 4
const KEEP = 1500
const cache = new Map<string, Thumb | null>()
const waiting: (() => void)[] = []
let running = 0

const keyOf = (f: FileNode, ctx: DeviceContext): string => `${ctx.serial}|${f.path}|${f.size}|${f.modified}`
export const cachedThumb = (f: FileNode, ctx: DeviceContext): Thumb | null | undefined => cache.get(keyOf(f, ctx))
export const hasPicture = (f: FileNode): boolean => /^(image|video)\//.test(f.mimeType ?? '')

/** Newest request first, so what is on screen now is not behind everything scrolled past. Returns a cancel function. */
export function requestThumb(f: FileNode, ctx: DeviceContext, done: (t: Thumb | null) => void): () => void {
  let cancelled = false
  const run = (): void => {
    if (cancelled) { next(); return }
    running++
    const read: Promise<Thumb | null> = f.mimeType?.startsWith('video/')
      ? window.droidwire.videoThumb(f.path, f.size, ctx).then(src => (src ? { src, turn: 1 } : null))
      : window.droidwire.photoThumb(f.path, f.name, f.size, ctx).then(t => (t ? { src: t.dataUrl, turn: t.turn } : null))
    read.then(t => {
      cache.set(keyOf(f, ctx), t)
      if (cache.size > KEEP) cache.delete(cache.keys().next().value as string)
      if (!cancelled) done(t)
    }).catch(() => { if (!cancelled) done(null) }).finally(() => { running--; next() })
  }
  const next = (): void => { if (running < AT_ONCE) waiting.pop()?.() }
  waiting.push(run)
  next()
  return () => { cancelled = true }
}

/** EXIF orientation as a CSS transform for a square cell. */
export const turnCss = (turn: number): string | undefined =>
  ({ 2: 'scaleX(-1)', 3: 'rotate(180deg)', 4: 'scaleY(-1)', 5: 'rotate(90deg) scaleY(-1)', 6: 'rotate(90deg)', 7: 'rotate(-90deg) scaleY(-1)', 8: 'rotate(-90deg)' } as Record<number, string>)[turn]
