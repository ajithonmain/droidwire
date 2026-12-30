// Window-count policy for the development companion bar. The bar's window must never count as a "real" window: it must not
// keep the app alive or the mirror running after the last real window closed, and it must not stop a Dock click from
// recreating the main window. No electron import: the app and windows are injected so the lifecycle is testable.

export interface PolicyWindow {
  isDestroyed(): boolean
  on(event: 'closed', listener: () => void): unknown
}

export interface PolicyApp {
  on(event: 'browser-window-created', listener: (event: unknown, window: PolicyWindow) => void): unknown
}

/** Windows that are alive and not the companion bar. */
export function realWindows<W extends { isDestroyed(): boolean }>(all: readonly W[], isCompanion: (w: W) => boolean): W[] {
  return all.filter(w => !w.isDestroyed() && !isCompanion(w))
}

/** True when no real window exists, so a Dock activation must create the main window even if the bar window is still around. */
export function needsMainWindow<W extends { isDestroyed(): boolean }>(all: readonly W[], isCompanion: (w: W) => boolean): boolean {
  return realWindows(all, isCompanion).length === 0
}

/**
 * Calls `onLastRealWindowClosed` whenever a window closes and no real window remains (the closed window is already gone from
 * getAll() when 'closed' fires). The callback must be idempotent: it is also reached when the bar itself closes afterwards.
 */
export function installLastRealWindowGuard<W extends PolicyWindow>(
  app: PolicyApp,
  getAll: () => readonly W[],
  isCompanion: (w: W) => boolean,
  onLastRealWindowClosed: () => void,
): void {
  app.on('browser-window-created', (_event, created) => {
    created.on('closed', () => {
      if (realWindows(getAll(), isCompanion).length === 0) onLastRealWindowClosed()
    })
  })
}
