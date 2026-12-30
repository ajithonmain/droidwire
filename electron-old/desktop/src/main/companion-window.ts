import { BrowserWindow, screen, session } from 'electron'
import path from 'path'
import { pathToFileURL } from 'url'
import type { CompanionBar } from './lib/mirror-companion.ts'
import type { DisplayInfo, Rect } from './lib/mirror-win-place.ts'

// The companion bar's BrowserWindow (development-only). A frameless, non-focusable, normal-level window in its own session partition:
// no permissions, no navigation, no child windows, sandboxed with context isolation, and a preload that exposes one
// method. It is deliberately not always-on-top: the controller hides it whenever the mirror and Droidwire are not
// frontmost, so it never floats over unrelated apps.

const PARTITION = 'droidwire-companion'
let permissionsLocked = false

function pageUrls(): { load: () => string; allowed: string[] } {
  const dev = process.env['ELECTRON_RENDERER_URL']
  const file = pathToFileURL(path.join(__dirname, '../renderer/companion.html')).href
  if (process.env.NODE_ENV === 'development' && dev) {
    const u = new URL('companion.html', dev.endsWith('/') ? dev : `${dev}/`).href
    return { load: () => u, allowed: [u] }
  }
  return { load: () => file, allowed: [file] }
}

function lockSession(): Electron.Session {
  const ses = session.fromPartition(PARTITION)
  if (!permissionsLocked) {
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    permissionsLocked = true
  }
  return ses
}

export function displaysInfo(): DisplayInfo[] {
  const rect = (r: Electron.Rectangle): Rect => ({ x: r.x, y: r.y, w: r.width, h: r.height })
  return screen.getAllDisplays().map(d => ({ bounds: rect(d.bounds), workArea: rect(d.workArea) }))
}

export interface CompanionWindowHandle extends CompanionBar {
  webContentsId(): number | null
  allowedUrls(): string[]
  isCompanionWindow(win: BrowserWindow): boolean
  /** The window's own main frame, for sender checks. */
  mainFrameUrl(): string | null
}

export function createCompanionWindowHandle(): CompanionWindowHandle {
  let win: BrowserWindow | null = null
  let loaded = false
  let pending: Rect | null = null
  const urls = pageUrls()

  function ensure(rect: Rect): BrowserWindow {
    if (win && !win.isDestroyed()) return win
    const w = new BrowserWindow({
      x: rect.x, y: rect.y, width: rect.w, height: rect.h,
      show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      closable: false, focusable: false, skipTaskbar: true, hasShadow: false, hiddenInMissionControl: true,
      alwaysOnTop: false, backgroundColor: '#141414', title: 'Droidwire phone buttons',
      webPreferences: {
        preload: path.join(__dirname, '../preload/companion.js'),
        session: lockSession(),
        contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
        allowRunningInsecureContent: false, spellcheck: false, devTools: false,
      },
    })
    const wc = w.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', e => e.preventDefault())
    wc.on('will-redirect', e => e.preventDefault())
    wc.on('will-frame-navigate', e => e.preventDefault())
    wc.on('will-attach-webview', e => e.preventDefault())
    w.on('closed', () => { if (win === w) win = null })
    w.webContents.on('did-finish-load', () => {
      if (win !== w) return
      loaded = true
      if (pending) { w.setBounds({ x: pending.x, y: pending.y, width: pending.w, height: pending.h }, false); w.showInactive() }
    })
    // a page that cannot load (dev server down, missing build) must not leave a blank bar behind
    w.loadURL(urls.load()).catch(() => { if (win === w) { win = null; loaded = false; pending = null; w.setClosable(true); w.destroy() } })
    win = w
    return w
  }

  return {
    show(rect) {
      const w = ensure(rect)
      pending = rect
      if (!loaded) return // shown by did-finish-load; an unloaded page is never put on screen
      w.setBounds({ x: rect.x, y: rect.y, width: rect.w, height: rect.h }, false)
      if (!w.isVisible()) w.showInactive()
    },
    hide() { pending = null; if (win && !win.isDestroyed() && win.isVisible()) win.hide() },
    destroy() {
      const w = win
      win = null
      loaded = false
      pending = null
      if (w && !w.isDestroyed()) { w.setClosable(true); w.destroy() }
    },
    webContentsId: () => (win && !win.isDestroyed() ? win.webContents.id : null),
    allowedUrls: () => urls.allowed,
    isCompanionWindow: w => win !== null && w === win,
    mainFrameUrl: () => (win && !win.isDestroyed() ? win.webContents.mainFrame.url : null),
  }
}
