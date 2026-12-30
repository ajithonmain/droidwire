// Pure placement of the companion bar under a mirror window. All rectangles are in the same global point space with a
// top-left origin: CGWindowList bounds and Electron's screen API agree on macOS, including for displays left of or above
// the primary one (negative coordinates). No electron import.

export interface Rect { x: number; y: number; w: number; h: number }
export interface DisplayInfo { bounds: Rect; workArea: Rect }

export const BAR_HEIGHT = 44
/** A window with less than this share of its area on any display counts as off-screen. */
export const MIN_VISIBLE_SHARE = 0.5

function intersectionArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

/** The display holding most of the window, or null when none holds enough of it. */
export function displayForWindow(win: Rect, displays: readonly DisplayInfo[]): DisplayInfo | null {
  let best: DisplayInfo | null = null
  let bestArea = 0
  for (const d of displays) {
    const area = intersectionArea(win, d.bounds)
    if (area > bestArea) { best = d; bestArea = area }
  }
  return best && bestArea >= win.w * win.h * MIN_VISIBLE_SHARE ? best : null
}

/** True when the window covers its whole display (native fullscreen or a borderless full-display window). */
export function coversDisplay(win: Rect, d: DisplayInfo): boolean {
  return win.x <= d.bounds.x && win.y <= d.bounds.y && win.x + win.w >= d.bounds.x + d.bounds.w && win.y + win.h >= d.bounds.y + d.bounds.h
}

/**
 * The bar sits directly below the window with the window's width. It is clamped into the display's work area; when the
 * window's bottom edge leaves no room (dock, screen edge) the bar overlaps the bottom of the window instead of leaving
 * the display. Returns null when the bar must be hidden: window off-screen, covering its display, or a work area too
 * small to hold the bar.
 */
export function placeBar(win: Rect, displays: readonly DisplayInfo[], barHeight: number = BAR_HEIGHT): Rect | null {
  if (![win.x, win.y, win.w, win.h].every(Number.isFinite) || win.w <= 0 || win.h <= 0) return null
  const d = displayForWindow(win, displays)
  if (!d) return null
  if (coversDisplay(win, d)) return null
  const wa = d.workArea
  if (wa.h < barHeight || wa.w <= 0) return null
  const w = Math.min(win.w, wa.w)
  const x = Math.min(Math.max(win.x, wa.x), wa.x + wa.w - w)
  let y = win.y + win.h
  if (y + barHeight > wa.y + wa.h) y = wa.y + wa.h - barHeight
  if (y < wa.y) y = wa.y
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: barHeight }
}
