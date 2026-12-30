import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { DroidwireAPI } from '@droidwire/shared'

// window.droidwire, the only way the screens reach the phone or the Mac. The contract is shared/api.ts; Rust commands serve it.
// Anything not built yet rejects with one clear message instead of pretending to work.

const NOT_BUILT = 'Not available in this version yet'

function subscribe<T>(event: string, callback: (payload: T) => void, target?: string): () => void {
  let stopped = false
  let off: (() => void) | null = null
  void listen<T>(event, e => { if (!stopped) callback(e.payload) }, target ? { target } : undefined).then(f => { if (stopped) f(); else off = f })
  return () => { stopped = true; off?.() }
}

/** Tauri rejects with the plain error string; the screens expect Error objects. */
async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e))
  }
}

/** Paths of files dropped from Finder. WebKit never exposes them on File, so the native drop event supplies them. */
const droppedPaths = new WeakMap<File, string>()

const implemented: Partial<DroidwireAPI> = {
  setConnectionType: type => call('set_connection_type', { kind: type }),
  getConnectionType: () => call('get_connection_type'),
  getDevices: () => call('get_devices'),
  setDevice: serial => call('set_device', { serial }),
  ejectDevice: serial => call('eject_device', { serial }),
  unejectAll: () => call('uneject_all'),
  getDeviceInfo: () => call('device_info'),

  listFiles: (dirPath, ctx) => call('list_files', { dirPath, ctx }),
  getStorage: ctx => call('storage', { ctx }),
  findFiles: (dirPath, query, ctx) => call('find_files', { dirPath, query, ctx }),
  statFile: (path, ctx) => call('stat_file', { path, ctx }),
  duChildren: (dirPath, ctx) => call('du_children', { dirPath, ctx }),
  deleteFile: (path, ctx) => call('delete_file', { path, ctx }),
  renameFile: (from, to, ctx) => call('rename_file', { from, to, ctx }),
  moveFile: (from, to, ctx) => call('move_file', { from, to, ctx }),
  copyFile: (from, to, ctx) => call('copy_file', { from, to, ctx }),
  mkdir: (path, ctx) => call('mkdir', { path, ctx }),
  dirSize: (remotePath, ctx) => call('dir_size', { remotePath, ctx }),

  queueSnapshot: () => call('queue_snapshot'),
  queueDownload: (remotePath, fileName, id, ctx, kind) => call('queue_download', { remotePath, fileName, id, ctx, kind }),
  queueUpload: (localPath, remoteDir, destName, id, ctx) => call('queue_upload', { localPath, remoteDir, destName, id, ctx }),
  pullFile: (remotePath, fileName, id, ctx) => call('pull_file', { remotePath, fileName, id, ctx }),
  installApk: (localPath, ctx) => call('install_apk', { localPath, ctx }),
  batteryDetail: ctx => call('battery_detail', { ctx }),
  deviceDetail: ctx => call('device_detail', { ctx }),
  storageDetail: ctx => call('storage_detail', { ctx }),
  listApps: (includeSystem, ctx) => call('list_apps', { includeSystem, ctx }),
  mirrorRecord: (sessionId, on) => call('mirror_record', { sessionId, on }),
  contacts: ctx => call('contacts', { ctx }),
  clipPhone: ctx => call('clip_phone', { ctx }),
  clipToMac: ctx => call('clip_to_mac', { ctx }),
  clipToPhone: ctx => call('clip_to_phone', { ctx }),
  clipSync: (on, ctx) => call('clip_sync', { on, ctx }),
  phoneAction: (action, ctx) => call('phone_action', { action, ctx }),
  launchApp: (pkg, ctx) => call('launch_app', { pkg, ctx }),
  deleteLocalFile: localPath => call('delete_local_file', { localPath }),
  queueCancel: id => call('queue_cancel', { id }),
  queuePause: id => call('queue_pause', { id }),
  queueResume: id => call('queue_resume', { id }),
  queueReorder: (id, dir) => call('queue_reorder', { id, dir }),
  queueDismiss: id => call('queue_dismiss', { id }),
  queueRetry: id => call('queue_retry', { id }),
  onQueueChanged: cb => subscribe('transfer-queue', cb),
  jobsList: () => call('jobs_list'),
  jobsStatus: () => call('jobs_status'),
  jobsRestart: (id, options) => call('jobs_restart', { id, options }),
  jobsDismiss: id => call('jobs_dismiss', { id }),
  jobsRecheck: id => call('jobs_recheck', { id }),
  // Only a checksum recheck raises this; every other change to a job also changes the queue
  onJobsChanged: cb => subscribe('jobs-changed', cb),
  onTransferProgress: cb => subscribe('transfer-progress', cb),
  startDrag: (dragFiles, ctx) => call('start_drag', { dragFiles, ctx }),
  storeDragNode: payload => call('drag_store', { payload }),
  retrieveDragNode: () => call('drag_retrieve'),

  getPathForFile: file => droppedPaths.get(file) ?? '',
  localConflictCheck: fileName => call('local_conflict_check', { fileName }),
  showInFinder: filePath => call('show_in_finder', { filePath }),
  openDownloads: () => call('open_downloads'),
  getDownloadDir: () => call('get_download_dir'),
  setDownloadDir: dirPath => call('set_download_dir', { dirPath }),
  pickDownloadDir: () => call('pick_download_dir'),

  previewFile: (remotePath, fileName, ctx) => call('preview_file', { remotePath, fileName, ctx }),
  videoThumb: (remotePath, size, ctx) => call('video_thumb', { remotePath, size, ctx }),
  capabilities: ctx => call('capabilities', { ctx }),
  mirrorStatus: () => call('mirror_status'),
  onMirrorStatus: cb => subscribe('mirror-status', cb),
  mirrorStart: (options, ctx, expectedDeviceKey) => call('mirror_start', { options, ctx, expectedDeviceKey }),
  mirrorStop: sessionId => call('mirror_stop', { sessionId }),
  mirrorNav: (sessionId, action) => call('mirror_nav', { sessionId, action }),
  appFaces: (packages, ctx) => call('app_faces', { packages, ctx }),
  photos: ctx => call('photos', { ctx }),
  chatFiles: ctx => call('chat_files', { ctx }),
  autoImport: ctx => call('auto_import', { ctx }),
  phoneWindows: () => call('phone_windows'),
  onPhoneWindows: cb => subscribe('phone-windows', cb),
  onPhoneWindowFailed: cb => subscribe('phone-window-failed', cb),
  windowOpen: (wish, ctx) => call('window_open', { wish, ctx }),
  windowClose: id => call('window_close', { id }),
  windowFocus: id => call('window_focus', { id }),
  windowOnDesktop: (pkg, ctx) => call('window_on_desktop', { pkg, ctx }),
  windowPlaces: ctx => call('window_places', { ctx }),
  deskState: () => call('desk_state'),
  onDesk: cb => subscribe('desk', cb),
  deskDo: act => call('desk_do', { act }),
  deskMenu: menu => call('desk_menu', { menu }),
  onDeskMenu: cb => subscribe('desk-menu', cb),
  photoThumb: (remotePath, fileName, size, ctx) => call('photo_thumb', { remotePath, fileName, size, ctx }),
  largeFiles: ctx => call('large_files', { ctx }),
  macCopies: files => call('mac_copies', { files }),
  removeCopied: (file, ctx) => call('remove_copied', { file, ctx }),
  trashPut: (path, ctx) => call('trash_put', { path, ctx }),
  trashList: ctx => call('trash_list', { ctx }),
  trashRestore: (id, ctx) => call('trash_restore', { id, ctx }),
  trashDelete: (ids, ctx) => call('trash_delete', { ids, ctx }),
  notices: ctx => call('notices', { ctx }),
  nowPlaying: ctx => call('now_playing', { ctx }),
  callState: ctx => call('call_state', { ctx }),
  callAction: (action, number, ctx) => call('call_action', { action, number, ctx }),
  screenshot: ctx => call('screenshot', { ctx }),
  pickFiles: message => call('pick_files', { message }),
  getSettings: () => call('get_settings'),
  setSettings: change => call('set_settings', { ...change }),
  editOpen: (remotePath, fileName, ctx) => call('edit_open', { remotePath, fileName, ctx }),
  onEditEvent: cb => subscribe('edit-event', cb),
  adbPair: (hostPort, code) => call('adb_pair', { hostPort, code }),
  adbConnect: hostPort => call('adb_connect', { hostPort }),
  qrPairStart: () => call('qr_pair_start'),
  qrPairStop: () => call('qr_pair_stop'),
  onWirelessEvent: cb => subscribe('wireless-event', cb),
  // Addressed to one window: with two open, only the one in front acts on a menu item
  onMenuAction: cb => subscribe('menu-action', cb, getCurrentWindow().label),
  checkUpdateSilent: () => call('check_update_silent'),
  openReleasePage: () => call('open_release_page'),
  notify: (title, body) => call('notify', { title, body }),
  showAbout: () => call('show_about'),
  getLicenses: () => call('get_licenses'),

  persistGet: key => call('persist_get', { key }),
  persistSet: (key, data) => call('persist_set', { key, data }),
  getDiagnostics: () => call('diagnostics'),
  setTitle: title => getCurrentWindow().setTitle(title),
  showMainWindow: () => call('show_main_window'),
  newWindow: () => call('new_window'),
  hideWindow: () => call('hide_window'),
  quitApp: () => call('quit_app'),
}

/**
 * Tauri takes over file drops natively, so the page never gets a drop event. Replay them as ordinary DOM drag events,
 * which is what the screens already listen for.
 */
function replayNativeDrops(): void {
  let last: Element | null = null
  const fire = (type: string, target: Element, x: number, y: number, files: File[], relatedTarget: Element | null = null): void => {
    const dataTransfer = new DataTransfer()
    for (const f of files) dataTransfer.items.add(f)
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer, relatedTarget }))
  }
  void getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === 'leave') {
      if (last) fire('dragleave', last, 0, 0, [])
      last = null
      return
    }
    // Typed as physical pixels, but on macOS the values are points, which is what the page uses
    const { x, y } = payload.position
    const target = document.elementFromPoint(x, y) ?? document.body
    if (payload.type === 'drop') {
      const files = payload.paths.map(p => {
        const f = new File([], p.split('/').pop() ?? 'file')
        droppedPaths.set(f, p)
        return f
      })
      // DataTransfer hands back its own File objects, so register those too
      const dt = new DataTransfer()
      files.forEach(f => dt.items.add(f))
      Array.from(dt.files).forEach((f, i) => droppedPaths.set(f, payload.paths[i]))
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt }))
      last = null
      return
    }
    if (target !== last) {
      if (last) fire('dragleave', last, x, y, [], target)
      fire('dragenter', target, x, y, [])
      last = target
    }
    fire('dragover', target, x, y, [])
  })
}

/** WebKit ignores Chromium's app-region style; honour the same markup by reading the value React assigned. */
function titlebarDragging(): void {
  const region = (start: EventTarget | null): string | undefined => {
    for (let el = start instanceof Element ? start : null; el; el = el.parentElement) {
      const value = el instanceof HTMLElement ? (el.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion : undefined
      if (value) return value
    }
    return undefined
  }
  document.addEventListener('mousedown', e => {
    if (e.button !== 0 || region(e.target) !== 'drag') return
    if (e.target instanceof Element && e.target.closest('button, input, a, select, textarea')) return
    if (e.detail === 2) void getCurrentWindow().toggleMaximize()
    else void getCurrentWindow().startDragging()
  })
}

/** Each time the panel opens, WebKit focuses its first button as if the user had tabbed there, which draws a focus ring. */
function panelOpensUnfocused(): void {
  if (location.hash !== '#menubar') return
  window.addEventListener('focus', () => setTimeout(() => {
    if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur()
  }))
}

export function installBridge(): void {
  window.droidwire = new Proxy(implemented as DroidwireAPI, {
    get: (target, name, receiver) => {
      const own: unknown = Reflect.get(target, name, receiver)
      // Answering to `then` would make the object look like a promise that never settles
      if (own !== undefined || typeof name === 'symbol' || name === 'then') return own
      return () => Promise.reject(new Error(NOT_BUILT))
    },
  })
  replayNativeDrops()
  titlebarDragging()
  panelOpensUnfocused()
}
