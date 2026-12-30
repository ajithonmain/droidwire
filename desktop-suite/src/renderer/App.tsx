import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import logo from './assets/logo.png'
import type { CallState, Diagnostics, FileNode, StorageInfo } from '@droidwire/shared'
import { useDevice } from './hooks/useDevice'
import { useTransfers } from './hooks/useTransfers'
import { useBookmarks } from './hooks/useBookmarks'
import { listFiles } from './lib/api'
import { getDeviceContext, setDeviceContext } from './lib/deviceContext'
import { formatSize } from './lib/format'
import { uniqueDestName } from './lib/names'
import { ConnectionBadge } from './components/ConnectionBadge'
import { Sidebar } from './components/Sidebar'
import { Breadcrumb } from './components/Breadcrumb'
import { FileGrid, clearFileGridCaches } from './components/FileGrid'
import { TransferDock } from './components/TransferDock'
import { useRecoveredJobs } from './hooks/useRecoveredJobs'
import { SetupGuide } from './components/SetupGuide'
import { ConnectionTypePicker } from './components/ConnectionTypePicker'
import { FilePreview } from './components/FilePreview'
import { Toolbar } from './components/Toolbar'
import { ContextMenu } from './components/ContextMenu'
import { RenameModal } from './components/RenameModal'
import { NewFolderModal } from './components/NewFolderModal'
import { DeleteConfirmModal } from './components/DeleteConfirmModal'
import { UploadModeModal } from './components/UploadModeModal'
import { FileConflictModal } from './components/FileConflictModal'
import type { ConflictChoice, ConflictResolution } from './components/FileConflictModal'
import { TabBar } from './components/TabBar'
import type { Tab } from './components/TabBar'
import { Mirror } from './pages/Mirror'
import { QuickLook } from './components/QuickLook'
import { ClipboardMenu, NotificationMenu } from './components/HeaderMenus'
import { BatchRenameSheet, FindSheet, ImportSheet, SettingsSheet, type Command } from './components/SuiteSheets'
import { Overview } from './pages/Overview'
import { Desktop } from './pages/Desktop'
import { Photos } from './pages/Photos'
import { Apps } from './pages/Apps'
import { Storage } from './pages/Storage'
import { Phone } from './pages/Phone'
import type { PageProps } from './pages/types'
import { usePhone } from './lib/usePhone'
import { IconButton, errorText } from './lib/ui'
import { ROOT, type Page } from './lib/suite'
import { MirrorStatusPill } from './components/MirrorStatusPill'
import { WirelessConnectModal } from './components/WirelessConnectModal'
import { LicensesModal } from './components/LicensesModal'
import { MessageBanners } from './components/MessageBanners'
import { useTheme } from './lib/ThemeContext'
import { cleanIpcError } from './lib/errors'
import { TooltipLayer } from './components/TooltipLayer'

type SortField = 'name' | 'size' | 'date' | 'type'
type SortDir = 'asc' | 'desc'
type FilterType = 'all' | 'image' | 'video' | 'audio' | 'doc' | 'other'
type ViewMode = 'list' | 'grid'
type SearchMode = 'local' | 'deep'

const PAGE_NAMES: Record<Page, string> = { overview: 'Overview', files: 'Files', photos: 'Photos', apps: 'Apps', mirror: 'Mirror', desktop: 'Desktop', storage: 'Storage', phone: 'Calls' }
/** Pages share the back and forward history with folders, as entries like "page:photos". */
const PAGE = 'page:'

export default function App() {
  const { theme, mode, toggle } = useTheme()
  const { status, device, devices, issues, storage, refreshStorage, safeToUnplug, disconnect, rescan, selectDevice, ejectDevice } = useDevice()
  // What this install can do (bundled adb runs? MTP addon loads?) - drives actionable setup messages
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null)
  useEffect(() => { window.droidwire.getDiagnostics().then(setDiagnostics).catch(() => {}) }, [])
  const [connectionPicked, setConnectionPicked] = useState(false)
  // Mirrors the main-process connection type - drives which transport the UI
  // reports and which shell-dependent controls (APK install, device detail,
  // app list, wireless pairing) are hidden since MTP can't do them at all
  const [connectionType, setConnectionTypeState] = useState<'adb' | 'mtp' | 'wireless'>('adb')
  const isMtp = connectionType === 'mtp'
  // Transient status toast (open-and-edit sync feedback)
  const [toast, setToast] = useState<{ msg: string; kind: 'info' | 'success' | 'error' } | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!toast) return
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 3500)
    return () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current) }
  }, [toast])

  useEffect(() => {
    return window.droidwire.onEditEvent(e => {
      if (e.type === 'opened') setToast({ msg: `Opened ${e.fileName} - saves sync back to the phone`, kind: 'info' })
      else if (e.type === 'synced') setToast({ msg: `Synced ${e.fileName} to the phone`, kind: 'success' })
      else setToast({ msg: `Sync failed for ${e.fileName}: ${e.error ?? 'unknown error'}`, kind: 'error' })
    })
  }, [])

  // Publish the device the UI is showing; work queued from here on carries it.
  // Cleared when the connection mode changes so nothing is queued against a
  // device from the previous mode while the new one is still being detected.
  useEffect(() => {
    setDeviceContext(device ? { transport: isMtp ? 'mtp' : 'adb', serial: device.serial } : null)
  }, [device, isMtp])

  // Branded splash on launch - covers the first device probe so the
  // connection picker doesn't pop in abruptly
  const [booting, setBooting] = useState(true)
  useEffect(() => {
    const t = setTimeout(() => setBooting(false), 1400)
    return () => clearTimeout(t)
  }, [])
  // Setup tutorial only appears if the device hasn't connected within the grace period
  const [guideGraceOver, setGuideGraceOver] = useState(false)
  useEffect(() => {
    if (!connectionPicked || status === 'connected') {
      setGuideGraceOver(false)
      return
    }
    const t = setTimeout(() => setGuideGraceOver(true), 6000)
    return () => clearTimeout(t)
  }, [connectionPicked, status])
  const { transfers, download: rawDownload, upload, cancel, pause, resume, canPause, reorder, retry, dismiss, activeCount, history } = useTransfers()
  const recovered = useRecoveredJobs()
  const { bookmarks, addBookmark, removeBookmark } = useBookmarks()

  const [currentPath, setCurrentPath] = useState('/')
  const currentPathRef = useRef('/')
  const [files, setFiles] = useState<FileNode[]>([])
  const [rootDirs, setRootDirs] = useState<FileNode[]>([])
  const [loading, setLoading] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const [selectedFiles, setSelectedFiles] = useState<FileNode[]>([])
  const loadingPath = useRef<string | null>(null)

  const navHistoryRef = useRef<string[]>([])
  const navIndexRef = useRef(-1)
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)

  const [clipboard, setClipboard] = useState<{ nodes: FileNode[]; mode: 'copy' | 'cut' } | null>(null)

  const [sortField, setSortField] = useState<SortField>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [filterType, setFilterType] = useState<FilterType>('all')
  const [viewMode, setViewMode] = useState<ViewMode>('list')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMode, setSearchMode] = useState<SearchMode>('local')
  const [searching, setSearching] = useState(false)
  const [searchResults, setSearchResults] = useState<FileNode[] | null>(null)
  const [contextMenu, setContextMenu] = useState<{ file: FileNode | null; x: number; y: number } | null>(null)
  const [renameTarget, setRenameTarget] = useState<FileNode | null>(null)
  const [deleteTargets, setDeleteTargets] = useState<FileNode[]>([])
  const [showNewFolder, setShowNewFolder] = useState(false)
  const [downloadDir, setDownloadDirState] = useState('~/Downloads/Droidwire')
  const [page, setPage] = useState<Page>('overview')
  const pageRef = useRef<Page>('overview')
  const [sheet, setSheet] = useState<'import' | 'settings' | 'find' | null>(null)
  const [batch, setBatch] = useState<FileNode[] | null>(null)
  const [look, setLook] = useState<string | null>(null)
  // One object per phone: pages read the phone again whenever this changes
  const context = useMemo(() => (device ? { transport: isMtp ? 'mtp' as const : 'adb' as const, serial: device.serial } : null), [device?.serial, isMtp])
  const calls = usePhone(isMtp ? null : context, ctx => window.droidwire.callState(ctx), 4000)
  // Settles once transfers go quiet: an import of a thousand photos must not reread the phone a thousand times
  const lastDone = history[0]?.completedAt ?? 0
  const [finished, setFinished] = useState(0)
  useEffect(() => {
    const t = setTimeout(() => setFinished(lastDone), 800)
    return () => clearTimeout(t)
  }, [lastDone])
  const call: CallState = context ? calls.value ?? 'idle' : 'idle'
  const [showLicenses, setShowLicenses] = useState(false)
  const [showWireless, setShowWireless] = useState(false)

  // Drag state
  const draggedNodeRef = useRef<FileNode | null>(null)
  const isDraggingRef = useRef(false)
  const pendingNavAfterDragRef = useRef<string | null>(null)

  // Pending Finder drop - held until user picks Copy or Move
  const [uploadModeFiles, setUploadModeFiles] = useState<{ name: string; localPath: string }[] | null>(null)

  const [internalMoveState, setInternalMoveState] = useState<{
    names: string[]
    destName: string
    resolve: (m: 'copy' | 'move' | 'cancel') => void
  } | null>(null)

  // Pending conflict - held until user picks Replace / Keep Both / Cancel
  const [conflictState, setConflictState] = useState<{
    names: string[]
    showApplyAll?: boolean
    resolve: (r: ConflictResolution) => void
  } | null>(null)

  // Tabs
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeTabId, setActiveTabId] = useState('')
  const activeTabIdRef = useRef('')
  useEffect(() => { activeTabIdRef.current = activeTabId }, [activeTabId])

  const navigateRaw = useCallback(async (navPath: string) => {
    const next: Page = navPath.startsWith(PAGE) ? navPath.slice(PAGE.length) as Page : 'files'
    pageRef.current = next
    setPage(next)
    setLook(null)
    if (next !== 'files') { setSelectedFiles([]); return }
    // Always update path refs so handleDrop targets the correct folder
    currentPathRef.current = navPath
    setCurrentPath(navPath)
    setSelectedFiles([])
    setSearchQuery('')
    setSearchResults(null)

    // During a drag, keep current files mounted (prevents Chromium cancelling the drag)
    // dragend listener will re-navigate once drag ends
    if (isDraggingRef.current) {
      pendingNavAfterDragRef.current = navPath
      return
    }

    if (loadingPath.current === navPath) return
    loadingPath.current = navPath
    setLoading(true)
    try {
      const items = await listFiles(navPath)
      if (loadingPath.current === navPath) {
        setFiles(items)
        if (navPath === '/storage/emulated/0') {
          setRootDirs(items.filter(f => f.type === 'dir'))
        }
      }
    } catch {
      // stay on current path on error
    } finally {
      if (loadingPath.current === navPath) {
        setLoading(false)
        loadingPath.current = null
      }
    }
  }, [])

  const navigate = useCallback(async (navPath: string) => {
    const hist = navHistoryRef.current
    const idx = navIndexRef.current
    navHistoryRef.current = [...hist.slice(0, idx + 1), navPath]
    navIndexRef.current = navHistoryRef.current.length - 1
    setCanGoBack(navIndexRef.current > 0)
    setCanGoForward(false)
    // Update active tab's stored path
    if (!navPath.startsWith(PAGE)) setTabs(prev => prev.map(t => t.id === activeTabIdRef.current ? { ...t, path: navPath } : t))
    await navigateRaw(navPath)
  }, [navigateRaw])

  const goBack = useCallback(async () => {
    if (navIndexRef.current <= 0) return
    navIndexRef.current -= 1
    const path = navHistoryRef.current[navIndexRef.current]
    setCanGoBack(navIndexRef.current > 0)
    setCanGoForward(true)
    await navigateRaw(path)
  }, [navigateRaw])

  const goForward = useCallback(async () => {
    if (navIndexRef.current >= navHistoryRef.current.length - 1) return
    navIndexRef.current += 1
    const path = navHistoryRef.current[navIndexRef.current]
    setCanGoBack(true)
    setCanGoForward(navIndexRef.current < navHistoryRef.current.length - 1)
    await navigateRaw(path)
  }, [navigateRaw])

  const go = useCallback((to: Page) => { void navigate(to === 'files' ? ROOT : PAGE + to) }, [navigate])
  /** Loads the storage root behind the scenes and opens on a page, as if nothing had been visited before. */
  const startOn = useCallback((to: Page) => {
    void navigateRaw(ROOT)
    navHistoryRef.current = []
    navIndexRef.current = -1
    go(to)
    setCanGoBack(false)
  }, [navigateRaw, go])

  // On connect: init first tab
  const prevStatus = useRef(status)
  useEffect(() => {
    if (status === 'connected' && prevStatus.current !== 'connected') {
      setConnectionPicked(true)
      const id = crypto.randomUUID()
      setTabs([{ id, path: '/storage/emulated/0' }])
      setActiveTabId(id)
      activeTabIdRef.current = id
      startOn('overview')
    }
    if (status !== 'connected' && prevStatus.current === 'connected') {
      setTabs([])
      setActiveTabId('')
    }
    prevStatus.current = status
  }, [status, startOn])

  useEffect(() => {
    window.droidwire.getDownloadDir().then(d => setDownloadDirState(d)).catch(() => {})
  }, [])

  // The macOS menus. The handler lives in a ref so the subscription does not restart with every render.
  const onMenuRef = useRef<(action: string) => void>(() => {})
  onMenuRef.current = action => {
    if (action === 'licenses') setShowLicenses(true)
    else if (document.querySelector('dialog[open]')) return
    else if (action === 'settings') setSheet('settings')
    else if (status !== 'connected' || isMtp) return
    else if (action === 'find' || action === 'import') setSheet(action)
    else if (action === 'send') void chooseAndSend()
    else if (action === 'screenshot') void takeScreenshot()
    else if (action === 'mirror') go('mirror')
    else if (action === 'details') go('overview')
  }
  useEffect(() => window.droidwire.onMenuAction(action => onMenuRef.current(action)), [])

  // Active device switched outside this window (tray menu) - same /sdcard
  // paths on every phone, so drop caches and restart at the storage root
  const prevSerialRef = useRef<string | null>(null)
  useEffect(() => {
    const serial = device?.serial ?? null
    if (serial && prevSerialRef.current && serial !== prevSerialRef.current) {
      resetBrowserToRoot()
    }
    if (serial) prevSerialRef.current = serial
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device?.serial])

  useEffect(() => {
    const title = activeCount > 0 ? `Droidwire - ${activeCount} transfer${activeCount !== 1 ? 's' : ''}` : 'Droidwire'
    window.droidwire.setTitle(title).catch(() => {})
  }, [activeCount])

  const refresh = useCallback(() => {
    loadingPath.current = null
    listFiles(currentPath)
      .then(items => {
        setFiles(items)
        if (currentPath === '/storage/emulated/0') setRootDirs(items.filter(f => f.type === 'dir'))
      })
      .catch(() => {})
  }, [currentPath])

  const handleDeepSearch = useCallback(async (query: string) => {
    if (!query) { setSearchResults(null); return }
    setSearching(true)
    try {
      const results = await window.droidwire.findFiles(currentPath, query)
      setSearchResults(results as FileNode[])
    } catch {
      setSearchResults([])
    } finally {
      setSearching(false)
    }
  }, [currentPath])

  useEffect(() => {
    if (searchMode === 'deep' && searchQuery) {
      handleDeepSearch(searchQuery)
    } else if (searchMode === 'local') {
      setSearchResults(null)
    }
  }, [searchMode, searchQuery, handleDeepSearch])

  const displayFiles = useMemo(() => {
    let result = searchResults !== null ? searchResults : files

    if (filterType !== 'all') {
      result = result.filter(f => {
        if (f.type === 'dir') return filterType === 'other'
        const m = f.mimeType ?? ''
        if (filterType === 'image') return m.startsWith('image/')
        if (filterType === 'video') return m.startsWith('video/')
        if (filterType === 'audio') return m.startsWith('audio/')
        if (filterType === 'doc') return m === 'application/pdf' || m.startsWith('text/') || m.includes('word') || m.includes('sheet') || m.includes('presentation')
        return true
      })
    }

    if (searchQuery && searchMode === 'local') {
      result = result.filter(f => f.name.toLowerCase().includes(searchQuery.toLowerCase()))
    }

    result = [...result].sort((a, b) => {
      let cmp = 0
      if (a.type !== b.type) cmp = a.type === 'dir' ? -1 : 1
      else if (sortField === 'name') cmp = a.name.localeCompare(b.name)
      else if (sortField === 'size') cmp = a.size - b.size
      else if (sortField === 'date') cmp = a.modified - b.modified
      else if (sortField === 'type') cmp = (a.mimeType ?? '').localeCompare(b.mimeType ?? '')
      return sortDir === 'asc' ? cmp : -cmp
    })

    return result
  }, [files, searchResults, filterType, searchQuery, searchMode, sortField, sortDir])

  function handleSort(field: SortField) {
    if (field === sortField) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    } else {
      setSortField(field)
      setSortDir('asc')
    }
  }

  function handleSearch(q: string) {
    setSearchQuery(q)
    if (!q) {
      setSearchResults(null)
      setSearchMode('local')
    } else if (searchMode === 'deep') {
      handleDeepSearch(q)
    }
  }

  const tell = useCallback((msg: string, kind: 'info' | 'success' | 'error' = 'info') => setToast({ msg, kind }), [])

  useEffect(() => window.droidwire.onPhoneWindowFailed(why => tell(why, 'error')), [tell])
  // A phone that is plugged in again is a new context
  useEffect(() => {
    if (!context || isMtp) return
    window.droidwire.autoImport(context)
      .then(n => { if (n) tell(`Importing ${n} new ${n === 1 ? 'photo' : 'photos'}`) })
      .catch(e => tell(`New photos could not be imported: ${errorText(e)}`, 'error'))
  }, [context, isMtp, tell])

  /** Only the phone's own storage has a Trash; anything else still asks before deleting for good. */
  const canTrash = (list: FileNode[]): boolean => !isMtp && list.every(f => f.path.startsWith(`${ROOT}/`))
  async function moveToTrash(list: FileNode[]) {
    const ctx = getDeviceContext()
    if (!ctx || list.length === 0) return
    if (!canTrash(list)) { setDeleteTargets(list); return }
    const failed: string[] = []
    for (const f of list) {
      try { await window.droidwire.trashPut(f.path, ctx) } catch (e) { failed.push(`${f.name}: ${errorText(e)}`) }
    }
    setSelectedFiles([])
    refresh()
    if (failed.length) tell(failed[0], 'error')
    else tell(`${list.length === 1 ? list[0].name : `${list.length} items`} moved to Trash. Put back from Storage.`)
  }

  /** Downloads that never ask: a name that is taken on the Mac, or twice in this batch, gets a number. */
  const save = useCallback(async (list: FileNode[]) => {
    const ctx = getDeviceContext()
    if (!ctx) return
    const used = new Set<string>()
    for (const f of list) {
      let name = uniqueDestName(f.name, used)
      for (let check = await window.droidwire.localConflictCheck(name); check.exists || used.has(name); check = await window.droidwire.localConflictCheck(name)) {
        used.add(name)
        name = uniqueDestName(check.uniqueName, used)
      }
      used.add(name)
      void rawDownload(f.path, name, ctx, 'file')
    }
    tell(list.length === 1 ? `Saving ${list[0].name}` : `Saving ${list.length} files`)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tell])

  /** To the open folder, or to Download from any other page. */
  async function sendFiles(paths: string[]) {
    const ctx = getDeviceContext()
    if (!ctx || paths.length === 0) return
    const dir = pageRef.current === 'files' ? currentPathRef.current : `${ROOT}/Download`
    try {
      const used = new Set((await window.droidwire.listFiles(dir, ctx)).map(f => f.name))
      const sent = paths.map(path => {
        const name = uniqueDestName(path.split('/').pop() ?? 'file', used)
        used.add(name)
        return upload(path, dir, name, ctx)
      })
      tell(`Sending ${paths.length === 1 ? '1 file' : `${paths.length} files`} to ${dir.split('/').pop() === '0' ? 'Internal Storage' : dir.split('/').pop()}`)
      await Promise.all(sent)
      if (currentPathRef.current === dir) refresh()
    } catch (e) { tell(errorText(e), 'error') }
  }
  async function chooseAndSend() {
    try { await sendFiles(await window.droidwire.pickFiles('Choose files to send to the phone')) } catch (e) { tell(errorText(e), 'error') }
  }
  async function takeScreenshot() {
    const ctx = getDeviceContext()
    if (!ctx) return
    try { tell(`Saved ${(await window.droidwire.screenshot(ctx)).split('/').pop()}`, 'success') } catch (e) { tell(errorText(e), 'error') }
  }
  async function callAction(action: 'dial' | 'answer' | 'end', number?: string) {
    if (!context) return
    await window.droidwire.callAction(action, number ?? null, context)
    await new Promise(done => setTimeout(done, 700)) // the phone reports the new state a moment later
    await calls.reload()
  }

  async function handleDelete(filesToDelete: FileNode[]) {
    for (const file of filesToDelete) {
      try {
        await window.droidwire.deleteFile(file.path)
      } catch (e) {
        console.error('Delete failed', e)
      }
    }
    setSelectedFiles([])
    setDeleteTargets([])
    refresh()
  }

  async function handleRename(file: FileNode, newName: string) {
    try {
      const newPath = file.path.replace(/[^/]+$/, newName)
      await window.droidwire.renameFile(file.path, newPath)
      refresh()
    } catch (e) {
      console.error('Rename failed', e)
      setToast({ msg: `Rename failed: ${cleanIpcError(e instanceof Error ? e.message : String(e))}`, kind: 'error' })
    } finally {
      setRenameTarget(null)
    }
  }

  async function handleNewFolder(name: string) {
    try {
      const newPath = currentPath.replace(/\/$/, '') + '/' + name
      await window.droidwire.mkdir(newPath)
      refresh()
    } catch (e) {
      console.error('Create folder failed', e)
      setToast({ msg: `Could not create folder: ${cleanIpcError(e instanceof Error ? e.message : String(e))}`, kind: 'error' })
    } finally {
      setShowNewFolder(false)
    }
  }

  function handleZipDownload(file: FileNode) {
    // Queued like any download so it shows progress and can be cancelled
    download(file.path, `${file.name}.zip`, 'folder')
  }

  async function handleInstallApk(file: FileNode) {
    const ctx = getDeviceContext()
    if (!ctx) return
    try {
      const localPath = await window.droidwire.pullFile(file.path, file.name, crypto.randomUUID(), ctx)
      await window.droidwire.installApk(localPath, ctx)
      setToast({ msg: `Installed ${file.name}`, kind: 'success' })
    } catch (e) {
      setToast({ msg: `Install failed: ${e instanceof Error ? e.message : String(e)}`, kind: 'error' })
    }
  }

  async function handlePickDownloadDir() {
    try {
      const dir = await window.droidwire.pickDownloadDir()
      if (dir) {
        await window.droidwire.setDownloadDir(dir)
        setDownloadDirState(dir)
      }
    } catch (e) {
      console.error('Pick download dir failed', e)
    }
  }

  function handleCopyPath(file: FileNode) {
    navigator.clipboard.writeText(file.path).catch(() => {})
  }

  // Same /sdcard paths across phones - after a device change, drop
  // path-keyed caches and restart the browser at the storage root
  function resetBrowserToRoot() {
    clearFileGridCaches()
    const id = crypto.randomUUID()
    setTabs([{ id, path: '/storage/emulated/0' }])
    setActiveTabId(id)
    activeTabIdRef.current = id
    startOn(pageRef.current)
  }

  async function handleOpenFile(file: FileNode) {
    try {
      await window.droidwire.editOpen(file.path, file.name)
    } catch {
      setToast({ msg: `Could not open ${file.name}`, kind: 'error' })
    }
  }

  // Context-menu actions apply to the whole selection when the clicked file
  // is part of it, otherwise just to the clicked file (Finder behavior).
  function contextTargets(file: FileNode): FileNode[] {
    return selectedFiles.length > 1 && selectedFiles.some(f => f.path === file.path)
      ? selectedFiles
      : [file]
  }

  function askConflict(names: string[], showApplyAll = false): Promise<ConflictResolution> {
    return new Promise(resolve => {
      setConflictState({ names, showApplyAll, resolve })
    })
  }

  // Serialize downloads through a chain so bulk downloads show one conflict
  // dialog at a time instead of clobbering conflictState. "Do this for all"
  // remembers the choice until the queue drains.
  const downloadChainRef = useRef(Promise.resolve())
  const downloadBatchRef = useRef<{ pending: number; remembered: ConflictChoice | null }>({
    pending: 0, remembered: null,
  })
  function download(remotePath: string, fileName: string, kind: 'file' | 'folder' = 'file') {
    // Capture the device now: the conflict dialog below can stay open while the
    // user switches phones, and the transfer must still come from this one
    const ctx = getDeviceContext()
    if (!ctx) return
    const batch = downloadBatchRef.current
    batch.pending++
    downloadChainRef.current = downloadChainRef.current.then(async () => {
      let destName = fileName
      const check = await window.droidwire.localConflictCheck(fileName)
      if (check.exists) {
        let choice = batch.remembered
        if (!choice) {
          const res = await askConflict([fileName], batch.pending > 1)
          setConflictState(null)
          choice = res.choice
          if (res.applyToAll) batch.remembered = choice
        }
        if (choice === 'cancel') return
        if (choice === 'keep-both') destName = check.uniqueName
      }
      void rawDownload(remotePath, destName, ctx, kind)
    }).catch(() => {}).finally(() => {
      batch.pending--
      if (batch.pending <= 0) {
        batch.pending = 0
        batch.remembered = null
      }
    })
  }

  async function handlePaste() {
    if (!clipboard || clipboard.nodes.length === 0) return
    // Device the clipboard was pasted onto, fixed before any dialog opens
    const ctx = getDeviceContext() ?? undefined
    const dest = currentPathRef.current.replace(/\/$/, '')
    const existingNames = new Set(files.map(f => f.name))

    const conflicting = clipboard.nodes.filter(n => existingNames.has(n.name))
    let choice: ConflictChoice = 'keep-both'
    if (conflicting.length > 0) {
      ;({ choice } = await askConflict(conflicting.map(n => n.name)))
      setConflictState(null)
      if (choice === 'cancel') return
    }

    const usedNames = new Set(existingNames)
    const failures: string[] = []
    for (const node of clipboard.nodes) {
      const destName = choice === 'replace' ? node.name : uniqueDestName(node.name, usedNames)
      usedNames.add(destName)
      const destPath = dest + '/' + destName
      try {
        if (clipboard.mode === 'copy') {
          await window.droidwire.copyFile(node.path, destPath, ctx)
        } else if (node.path !== destPath) {
          // A real move: rename would only change the object's name (MTP) or
          // fail across folders, so cut/paste goes through moveFile
          await window.droidwire.moveFile(node.path, destPath, ctx)
        }
      } catch (e) {
        console.error('Paste failed', e)
        failures.push(e instanceof Error ? e.message : String(e))
      }
    }
    if (failures.length > 0) {
      setToast({ msg: `${clipboard.mode === 'cut' ? 'Move' : 'Copy'} failed: ${cleanIpcError(failures[0])}`, kind: 'error' })
    }
    // Keep the cut selection if anything failed so the user can retry
    if (clipboard.mode === 'cut' && failures.length === 0) setClipboard(null)
    refresh()
  }

  // Tab management
  function openInNewTab(path: string) {
    const id = crypto.randomUUID()
    setTabs(prev => [...prev, { id, path }])
    setActiveTabId(id)
    activeTabIdRef.current = id
    navHistoryRef.current = []
    navIndexRef.current = -1
    navigate(path)
  }

  function closeTab(tabId: string) {
    setTabs(prev => {
      const newTabs = prev.filter(t => t.id !== tabId)
      if (activeTabId === tabId && newTabs.length > 0) {
        const newActive = newTabs[newTabs.length - 1]
        setActiveTabId(newActive.id)
        activeTabIdRef.current = newActive.id
        navHistoryRef.current = []
        navIndexRef.current = -1
        navigate(newActive.path)
      }
      return newTabs
    })
  }

  function switchTab(tabId: string) {
    if (tabId === activeTabId) return
    const tab = tabs.find(t => t.id === tabId)
    if (!tab) return
    setActiveTabId(tabId)
    activeTabIdRef.current = tabId
    navHistoryRef.current = []
    navIndexRef.current = -1
    navigate(tab.path)
  }

  const browserShortcutsBlocked = !!(sheet || batch || look || showWireless || showLicenses ||
    renameTarget || deleteTargets.length > 0 || showNewFolder || uploadModeFiles ||
    conflictState || internalMoveState || contextMenu)

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      // Dialog and text-entry shortcuts belong to their foreground UI, never
      // the file browser behind it (including programmatic focus outside).
      if (e.defaultPrevented || browserShortcutsBlocked || document.querySelector('[role="dialog"], [aria-modal="true"]')) return
      const target = e.target
      if (!(target instanceof HTMLElement)) return
      if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (!e.metaKey && !e.ctrlKey) return
      const key = e.key.toLowerCase()
      if (page !== 'files' && !['[', ']', 'n'].includes(key)) return
      if (key === 'c' && selectedFiles.length > 0) {
        e.preventDefault()
        setClipboard({ nodes: selectedFiles, mode: 'copy' })
      } else if (key === 'x' && selectedFiles.length > 0) {
        e.preventDefault()
        setClipboard({ nodes: selectedFiles, mode: 'cut' })
      } else if (key === 'v') {
        e.preventDefault()
        handlePaste()
      } else if (key === '[' || e.key === 'ArrowLeft') {
        e.preventDefault()
        goBack()
      } else if (key === ']' || e.key === 'ArrowRight') {
        e.preventDefault()
        goForward()
      } else if (key === 't') {
        e.preventDefault()
        if (status === 'connected') openInNewTab(currentPath)
      } else if (key === 'w') {
        if (tabs.length > 1) {
          e.preventDefault()
          closeTab(activeTabId)
        }
      } else if (key === 'n') {
        e.preventDefault()
        window.droidwire.newWindow().catch(() => {})
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [page, browserShortcutsBlocked, selectedFiles, clipboard, currentPath, goBack, goForward, status, tabs.length, activeTabId])

  function goUp() {
    const parts = currentPath.split('/').filter(Boolean)
    if (parts.length <= 3) { navigate('/storage/emulated/0'); return }
    parts.pop()
    navigate('/' + parts.join('/'))
  }

  function bookmarkCurrent() {
    const name = currentPath.split('/').filter(Boolean).pop() ?? currentPath
    addBookmark(name, currentPath)
  }

  async function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    setIsDragOver(false)
    if (status !== 'connected') return

    // Capture native files synchronously before any await
    const nativeFiles = Array.from(e.dataTransfer.files).map(f => ({
      name: f.name,
      localPath: window.droidwire.getPathForFile(f),
    })).filter(f => !!f.localPath)

    // Internal drags are native OS drags now (they carry pulled temp files),
    // so the IPC payload must be checked before assuming a Finder drop.
    if (pageRef.current !== 'files') { await sendFiles(nativeFiles.map(f => f.localPath)); return }
    if (await consumeInternalDrop(currentPathRef.current)) return

    if (nativeFiles.length > 0) setUploadModeFiles(nativeFiles)
  }

  // Handles a drop of an in-app drag onto any destination folder (file area,
  // tab, sidebar). Returns true if an internal payload was consumed.
  // IPC storage survives source element unmounting (tab switch mid-drag);
  // draggedNodeRef is not reliable because dragend can fire early.
  async function consumeInternalDrop(destPath: string): Promise<boolean> {
    const dest = destPath.replace(/\/$/, '')
    const ctx = getDeviceContext() ?? undefined
    setIsDragOver(false)
    try {
      const raw = await window.droidwire.retrieveDragNode() as { nodes: FileNode[]; ts: number } | null
      // Reject stale IPC nodes older than 10s (leftover from cancelled/errored drags)
      if (!raw || Date.now() - raw.ts > 10_000) return false
      await window.droidwire.storeDragNode(null) // clear after read
      draggedNodeRef.current = null

      // Same-folder drop - sources already there, nothing to do
      const nodes = raw.nodes.filter(n => n.path.substring(0, n.path.lastIndexOf('/')) !== dest)
      if (nodes.length === 0) return true

      const destLabel = dest === '/storage/emulated/0' ? 'Internal Storage' : (dest.split('/').pop() ?? dest)
      const mode = await askInternalMode(nodes.map(n => n.name), destLabel)
      setInternalMoveState(null)
      if (mode === 'cancel') return true

      const destList = dest === currentPathRef.current.replace(/\/$/, '') ? files : await listFiles(dest)
      const existingNames = new Set(destList.map(f => f.name))

      const conflicting = nodes.filter(n => existingNames.has(n.name))
      let choice: ConflictChoice = 'keep-both'
      if (conflicting.length > 0) {
        ;({ choice } = await askConflict(conflicting.map(n => n.name)))
        setConflictState(null)
        if (choice === 'cancel') return true
      }

      pendingNavAfterDragRef.current = null // dragend listener will see no pending nav
      const usedNames = new Set(existingNames)
      for (const node of nodes) {
        const destName = choice === 'replace' ? node.name : uniqueDestName(node.name, usedNames)
        usedNames.add(destName)
        if (mode === 'copy') await window.droidwire.copyFile(node.path, dest + '/' + destName, ctx)
        else await window.droidwire.moveFile(node.path, dest + '/' + destName, ctx)
      }
      refresh()
      return true
    } catch (e) {
      setToast({ msg: `Move failed: ${e instanceof Error ? e.message : String(e)}`, kind: 'error' })
      refresh()
      return true
    }
  }

  function askInternalMode(names: string[], destName: string): Promise<'copy' | 'move' | 'cancel'> {
    return new Promise(resolve => setInternalMoveState({ names, destName, resolve }))
  }

  async function executeFinderUpload(localFiles: { name: string; localPath: string }[], moveAfter: boolean) {
    setUploadModeFiles(null)
    const ctx = getDeviceContext()
    if (!ctx) return

    const existingNames = new Set(files.map(f => f.name))
    const conflicting = localFiles.filter(f => existingNames.has(f.name))
    let choice: ConflictChoice = 'keep-both'
    if (conflicting.length > 0) {
      ;({ choice } = await askConflict(conflicting.map(f => f.name)))
      setConflictState(null)
      if (choice === 'cancel') return
    }

    const usedNames = new Set(existingNames)
    await Promise.all(localFiles.map(async f => {
      let destName = f.name
      if (choice !== 'replace') {
        destName = uniqueDestName(f.name, usedNames)
        usedNames.add(destName)
      }
      const ok = await upload(f.localPath, currentPathRef.current, destName, ctx)
      // Move = delete local only after the push actually succeeded
      if (ok && moveAfter) {
        window.droidwire.deleteLocalFile(f.localPath).catch(() => {})
      }
    }))
    refresh()
  }

  function handleStorageBar(s: StorageInfo) {
    // MTP (libmtp) doesn't expose capacity/free-space - total stays 0 as a
    // sentinel; hide the bar entirely rather than show a misleading or
    // placeholder-text bar
    if (s.total <= 0) return null
    const pct = Math.round((s.used / s.total) * 100)
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <div style={{ width: '72px', height: '3px', background: theme.surfaceHover, borderRadius: '2px', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: pct > 85 ? theme.error : theme.accent, borderRadius: '2px' }} />
        </div>
        <span style={{ fontSize: '11px', color: theme.textMuted, whiteSpace: 'nowrap' }}>
          {formatSize(s.free)} free of {formatSize(s.total)}
        </span>
      </div>
    )
  }

  const isConnected = status === 'connected'
  const isBookmarked = bookmarks.some(b => b.path === currentPath)

  const currentFolderName = (() => {
    if (page !== 'files') return PAGE_NAMES[page]
    const seg = currentPath.split('/').filter(Boolean).pop()
    if (!seg) return 'Device'
    if (seg === '0') return 'Internal Storage'
    return seg
  })()

  const pageProps: PageProps | null = context && {
    context, storage, go, save, tell,
    openFolder: path => { void navigate(path) },
    openOnMac: file => { void handleOpenFile(file) },
    finished,
  }
  const commands: Command[] = [
    ...(Object.keys(PAGE_NAMES) as Page[]).map(id => ({ label: PAGE_NAMES[id], icon: id, run: () => go(id) })),
    { label: 'Send Files to Phone…', icon: 'up', run: () => void chooseAndSend() },
    { label: 'Import Photos…', icon: 'photos', run: () => setSheet('import') },
    { label: 'Take Screenshot', icon: 'cam', run: () => void takeScreenshot() },
    { label: 'Open Download Folder', icon: 'down', run: () => void window.droidwire.openDownloads() },
    { label: 'Settings…', icon: 'gear', run: () => setSheet('settings') },
    { label: mode === 'dark' ? 'Use Light Appearance' : 'Use Dark Appearance', icon: 'wake', run: toggle },
  ]
  const lookable = displayFiles.filter(f => f.type === 'file')

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', height: '100vh', background: theme.bg, color: theme.textPrimary }}
      onDragOver={e => { e.preventDefault(); if (isConnected) setIsDragOver(true) }}
      onDragLeave={e => {
        if (!e.relatedTarget || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) {
          setIsDragOver(false)
        }
      }}
      onDrop={handleDrop}
    >
      {/* Combined title + nav bar (single row) */}
      <header style={{
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        padding: '0 14px 0 80px',
        height: '44px',
        borderBottom: `1px solid ${theme.border}`,
        flexShrink: 0,
        background: theme.surface,
        WebkitAppRegion: 'drag' as React.CSSProperties['WebkitAppRegion'],
      }}>
        {isConnected ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: '2px', WebkitAppRegion: 'no-drag' as React.CSSProperties['WebkitAppRegion'] }}>
              <button
                onClick={goBack}
                disabled={!canGoBack}
                data-tip="Back (⌘[)"
                style={{
                  background: 'none', border: 'none', cursor: canGoBack ? 'pointer' : 'default',
                  color: canGoBack ? theme.textSecondary : theme.textMuted,
                  width: '28px', height: '28px', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '6px',
                  transition: 'color 80ms, background 80ms',
                }}
                onMouseEnter={e => { if (canGoBack) (e.currentTarget as HTMLButtonElement).style.background = theme.surfaceHover }}
                onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none' }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M10 3L6 8l4 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <button
                onClick={goForward}
                disabled={!canGoForward}
                data-tip="Forward (⌘])"
                style={{
                  background: 'none', border: 'none', cursor: canGoForward ? 'pointer' : 'default',
                  color: canGoForward ? theme.textSecondary : theme.textMuted,
                  width: '28px', height: '28px', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '6px',
                  transition: 'color 80ms, background 80ms',
                }}
                onMouseEnter={e => { if (canGoForward) (e.currentTarget as HTMLButtonElement).style.background = theme.surfaceHover }}
                onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none' }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M6 3l4 5-4 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>

            <div style={{ width: '1px', height: '16px', background: theme.border, margin: '0 4px', flexShrink: 0 }} />

            <span style={{
              fontSize: '13px', fontWeight: 600, color: theme.textPrimary,
              flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {currentFolderName}
            </span>

            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, WebkitAppRegion: 'no-drag' as React.CSSProperties['WebkitAppRegion'] }}>
              <MirrorStatusPill onOpen={() => go('mirror')} />
              <IconButton icon="search" label="Find or run (⌘K)" onClick={() => setSheet('find')} />
              {!isMtp && context && <ClipboardMenu key={`clip-${context.serial}`} context={context} />}
              {!isMtp && context && <NotificationMenu key={context.serial} context={context} />}
              {page === 'files' && <button
                onClick={bookmarkCurrent}
                data-tip={isBookmarked ? 'Remove bookmark' : 'Bookmark this folder'}
                style={{
                  background: 'none', border: 'none', cursor: 'pointer',
                  width: '28px', height: '28px', padding: 0, color: isBookmarked ? theme.accent : theme.textMuted,
                  display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '6px',
                  transition: 'color 80ms, background 80ms',
                }}
                onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.background = theme.surfaceHover }}
                onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none' }}
              >
                <svg width="15" height="15" viewBox="0 0 14 14" fill={isBookmarked ? 'currentColor' : 'none'}>
                  <path d="M3.5 2h7v10l-3.5-2.5L3.5 12V2Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                </svg>
              </button>}
            </div>
          </>
        ) : (
          <span style={{ fontSize: '13px', fontWeight: 600, color: theme.textPrimary, flex: 1 }}>
            Droidwire
          </span>
        )}

        {/* Right side controls - always visible */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, WebkitAppRegion: 'no-drag' as React.CSSProperties['WebkitAppRegion'] }}>
          <button
            onClick={toggle}
            style={{ background: 'none', border: 'none', color: theme.textMuted, cursor: 'pointer', width: '28px', height: '28px', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '6px', transition: 'color 80ms, background 80ms' }}
            data-tip={mode === 'dark' ? 'Switch to light' : 'Switch to dark'}
            onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.background = theme.surfaceHover }}
            onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none' }}
          >
            {mode === 'dark' ? (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="1.8" />
                <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
                <path d="M21 12.79A9 9 0 1111.21 3a7 7 0 009.79 9.79z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
          </button>
          <ConnectionBadge
            status={status}
            device={device}
            devices={devices}
            safeToUnplug={safeToUnplug}
            onRescan={rescan}
            onDisconnect={() => {
              disconnect()
              // Back to the connection-type start screen after eject
              setConnectionPicked(false)
            }}
            onSelectDevice={async serial => {
              await selectDevice(serial)
              resetBrowserToRoot()
            }}
            onEjectDevice={async serial => {
              // Single-device eject: the poll moves to the next phone
              await ejectDevice(serial)
              resetBrowserToRoot()
            }}
            onAddWireless={isMtp ? undefined : () => setShowWireless(true)}
          />
        </div>
      </header>

      <MessageBanners />

      {/* Tab bar - only when 2+ tabs open */}
      {isConnected && page === 'files' && tabs.length >= 2 && (
        <TabBar
          tabs={tabs}
          activeTabId={activeTabId}
          onSwitch={switchTab}
          onClose={closeTab}
          onNew={() => openInNewTab(currentPath)}
          onDropOnTab={path => { void consumeInternalDrop(path) }}
        />
      )}

      {/* Body */}
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        {/* Sidebar */}
        {isConnected && (
          <Sidebar
            currentPath={currentPath}
            rootDirs={rootDirs}
            onNavigate={navigate}
            onOpenInNewTab={path => openInNewTab(path)}
            bookmarks={bookmarks}
            onRemoveBookmark={removeBookmark}
            page={page}
            onPage={go}
            onDropOnFolder={path => { void consumeInternalDrop(path) }}
          />
        )}

        {/* Main content */}
        <main style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
          {isConnected && page === 'files' && (
            <Toolbar
              filterType={filterType}
              onFilter={setFilterType}
              viewMode={viewMode}
              onViewMode={setViewMode}
              searchQuery={searchQuery}
              onSearch={handleSearch}
              searchMode={searchMode}
              onSearchMode={setSearchMode}
              searching={searching}
              onNewFolder={() => setShowNewFolder(true)}
              downloadDir={downloadDir}
              onPickDownloadDir={handlePickDownloadDir}
              sortField={sortField}
              sortDir={sortDir}
              onSort={handleSort}
            />
          )}

          {!isConnected ? (
            booting ? (
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '14px' }}>
                <img src={logo} width="52" height="52" alt="" style={{ display: 'block' }} />
                <span style={{ fontSize: '17px', fontWeight: 600, color: theme.textPrimary, letterSpacing: '0.02em' }}>Droidwire</span>
                <span style={{ fontSize: '12px', color: theme.textMuted }}>Looking for your device…</span>
              </div>
            ) : !connectionPicked ? (
              <ConnectionTypePicker mtpDeferred={!!diagnostics?.mtp.excluded} mtpUnavailable={diagnostics && !diagnostics.mtp.available ? (diagnostics.mtp.error ?? 'component failed to load') : null} onSelect={type => {
                setConnectionTypeState(type)
                setDeviceContext(null)
                window.droidwire.setConnectionType(type).catch(() => {})
                if (type === 'wireless') setShowWireless(true)
                else { setConnectionPicked(true); rescan() }
              }} />
            ) : !guideGraceOver ? (
              // Grace period: a device with USB debugging already on connects in
              // seconds - don't flash the full setup tutorial at it
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px' }}>
                <span style={{ fontSize: '14px', fontWeight: 500, color: theme.textSecondary }}>Connecting to device…</span>
                <span style={{ fontSize: '12px', color: theme.textMuted }}>Plug in your phone if it isn't already</span>
              </div>
            ) : (
              <SetupGuide
                mode={connectionType}
                issues={issues}
                diagnostics={diagnostics}
                scanning={status === 'connecting' || status === 'reconnecting'}
                onRescan={rescan}
                onBack={() => setConnectionPicked(false)}
                onPair={() => setShowWireless(true)}
              />
            )
          ) : page !== 'files' ? pageProps && (
            // A page belongs to one phone: another phone starts it afresh
            <React.Fragment key={pageProps.context.serial}>
              {page === 'overview' && <Overview {...pageProps} unfinished={recovered.jobs} onRestart={id => void recovered.restart(id)}
                onSend={() => void chooseAndSend()} onScreenshot={() => void takeScreenshot()} onImport={() => setSheet('import')} />}
              {page === 'photos' && <Photos {...pageProps} onImport={() => setSheet('import')} />}
              {page === 'apps' && <Apps {...pageProps} onExport={(apkPath, name) => download(apkPath, name)} />}
              {page === 'mirror' && <Mirror context={pageProps.context} />}
              {page === 'desktop' && <Desktop {...pageProps} />}
              {page === 'storage' && <Storage {...pageProps} onChanged={refreshStorage} />}
              {page === 'phone' && <Phone {...pageProps} call={call} onCall={callAction} />}
            </React.Fragment>
          ) : (
            <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
              <FileGrid
                files={displayFiles}
                loading={loading}
                currentPath={currentPath}
                hideDirSize={isMtp}
                isMtp={isMtp}
                selectedPaths={new Set(selectedFiles.map(f => f.path))}
                cutPaths={clipboard?.mode === 'cut' ? new Set(clipboard.nodes.map(n => n.path)) : undefined}
                viewMode={viewMode}
                sortField={sortField}
                sortDir={sortDir}
                onSort={handleSort}
                onNavigate={navigate}
                onSelect={(file, multi) => {
                  if (multi) {
                    setSelectedFiles(prev => {
                      const exists = prev.some(f => f.path === file.path)
                      return exists ? prev.filter(f => f.path !== file.path) : [...prev, file]
                    })
                  } else {
                    setSelectedFiles(prev =>
                      prev.length === 1 && prev[0].path === file.path ? [] : [file]
                    )
                  }
                }}
                onRangeSelect={rangeFiles => setSelectedFiles(rangeFiles)}
                onDownload={file => download(file.path, file.name)}
                onContextMenu={(file, x, y) => {
                  // Finder behavior: right-click outside the selection retargets it
                  if (!selectedFiles.some(f => f.path === file.path)) setSelectedFiles([file])
                  setContextMenu({ file, x, y })
                }}
                onEmptyContextMenu={(x, y) => setContextMenu({ file: null, x, y })}
                onOpenFile={handleOpenFile}
                onDeselectAll={() => setSelectedFiles([])}
                onGoUp={goUp}
                onSelectAll={() => setSelectedFiles(displayFiles)}
                onDeleteSelected={() => void moveToTrash(selectedFiles)}
                onRefresh={refresh}
                onRenameInline={(file, newName) => handleRename(file, newName)}
                onPreview={file => { setSelectedFiles([file]); setLook(file.path) }}
                onInternalDragStart={file => {
                  draggedNodeRef.current = file
                  isDraggingRef.current = true
                }}
                onInternalDragEnd={() => {
                  // Fired when the native drag session ends (startDrag resolves) -
                  // HTML5 dragend never fires for OS-level drags.
                  draggedNodeRef.current = null
                  isDraggingRef.current = false
                  setIsDragOver(false)
                  const pending = pendingNavAfterDragRef.current
                  pendingNavAfterDragRef.current = null
                  if (pending) navigateRaw(pending)
                }}
                keyboardDisabled={!!(renameTarget || deleteTargets.length > 0 || showNewFolder || uploadModeFiles || conflictState || contextMenu || internalMoveState || showLicenses || showWireless || sheet || batch || look)}
              />
              <FilePreview
                files={selectedFiles}
                onDownload={file => download(file.path, file.name)}
                onDownloadAll={previewFiles => previewFiles.forEach(f => download(f.path, f.name))}
                onZipDownload={handleZipDownload}
                onClose={() => setSelectedFiles([])}
              />
            </div>
          )}

          {/* Drag overlay */}
          {isDragOver && (
            <div style={{
              position: 'absolute', inset: 0,
              background: theme.accentDim,
              border: `2px dashed ${theme.borderFocus}`,
              borderRadius: '4px',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              pointerEvents: 'none',
            }}>
              <span style={{ fontSize: '14px', color: theme.accent }}>
                Drop to send to {page === 'files' ? currentFolderName : 'Download'}
              </span>
            </div>
          )}
        </main>
      </div>

      {/* Path bar - Finder style, bottom of content */}
      {isConnected && page === 'files' && (
        <div style={{
          borderTop: `1px solid ${theme.border}`,
          padding: '4px 14px',
          flexShrink: 0,
          background: theme.surface,
        }}>
          <Breadcrumb path={currentPath} onNavigate={navigate} compact />
        </div>
      )}

      {/* Transfers: one compact bar, drawer on demand */}
      <TransferDock
        transfers={transfers}
        unfinished={recovered.jobs}
        status={recovered.status}
        errors={recovered.errors}
        onDismiss={dismiss}
        onCancel={cancel}
        onPause={pause}
        onResume={resume}
        canPause={canPause}
        onReorder={reorder}
        onRetry={retry}
        onRestart={recovered.restart}
        onDiscard={recovered.dismiss}
        onRecheck={recovered.recheck}
        onOpenDownloads={() => window.droidwire.openDownloads()}
        onReveal={(filePath) => window.droidwire.showInFinder(filePath)}
      />

      {/* Footer */}
      <footer style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '4px 16px',
        borderTop: `1px solid ${theme.border}`,
        flexShrink: 0,
        background: theme.surface,
      }}>
        <span style={{ fontSize: '12px', color: theme.textMuted }}>
          {isConnected && page === 'files'
            ? selectedFiles.length > 0
              ? (() => {
                  const totalBytes = selectedFiles.reduce((s, f) => s + f.size, 0)
                  return `${selectedFiles.length} selected${totalBytes > 0 ? ` - ${formatSize(totalBytes)}` : ''}`
                })()
              : `${displayFiles.length} item${displayFiles.length !== 1 ? 's' : ''}`
            : ''}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          {activeCount > 0 && (
            <span style={{ fontSize: '11px', color: theme.accent }}>{activeCount} transferring</span>
          )}
          {storage && handleStorageBar(storage)}
        </div>
      </footer>

      {/* Overlays */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          file={contextMenu.file}
          onClose={() => setContextMenu(null)}
          onDownload={file => {
            contextTargets(file).filter(f => f.type === 'file').forEach(f => download(f.path, f.name))
          }}
          downloadCount={contextMenu.file ? contextTargets(contextMenu.file).filter(f => f.type === 'file').length : 0}
          onDelete={file => void moveToTrash(contextTargets(file))}
          trashes={!!contextMenu.file && canTrash(contextTargets(contextMenu.file))}
          renameCount={contextMenu.file ? contextTargets(contextMenu.file).length : 0}
          onRename={file => { const all = contextTargets(file); if (all.length > 1) setBatch(all); else setRenameTarget(file) }}
          onCopyPath={handleCopyPath}
          onNewFolder={() => setShowNewFolder(true)}
          onZipDownload={handleZipDownload}
          onInstallApk={isMtp ? undefined : handleInstallApk}
          onOpenInNewTab={contextMenu.file?.type === 'dir' ? file => openInNewTab(file.path) : undefined}
          onSelectAll={() => setSelectedFiles(displayFiles)}
          onRefresh={refresh}
          onOpenFile={handleOpenFile}
          onCopy={file => setClipboard({ nodes: contextTargets(file), mode: 'copy' })}
          onCut={file => setClipboard({ nodes: contextTargets(file), mode: 'cut' })}
          onPaste={handlePaste}
          hasClipboard={!!clipboard && clipboard.nodes.length > 0}
        />
      )}

      {renameTarget && (
        <RenameModal
          file={renameTarget}
          onConfirm={newName => { if (renameTarget) handleRename(renameTarget, newName) }}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {showNewFolder && (
        <NewFolderModal
          currentPath={currentPath}
          onConfirm={handleNewFolder}
          onClose={() => setShowNewFolder(false)}
        />
      )}

      {deleteTargets.length > 0 && (
        <DeleteConfirmModal
          files={deleteTargets}
          onConfirm={() => handleDelete(deleteTargets)}
          onClose={() => setDeleteTargets([])}
        />
      )}

      {uploadModeFiles && (
        <UploadModeModal
          fileNames={uploadModeFiles.map(f => f.name)}
          onCopy={() => executeFinderUpload(uploadModeFiles, false)}
          onMove={() => executeFinderUpload(uploadModeFiles, true)}
          onCancel={() => setUploadModeFiles(null)}
        />
      )}

      {internalMoveState && (
        <UploadModeModal
          variant="onDevice"
          fileNames={internalMoveState.names}
          destName={internalMoveState.destName}
          onCopy={() => internalMoveState.resolve('copy')}
          onMove={() => internalMoveState.resolve('move')}
          onCancel={() => internalMoveState.resolve('cancel')}
        />
      )}

      {look && context && page === 'files' && <QuickLook files={lookable} path={look} context={context} onClose={() => setLook(null)} onOpen={f => void handleOpenFile(f)}
        onMove={p => { setLook(p); setSelectedFiles(lookable.filter(f => f.path === p)) }}
        actions={f => <button type="button" className="btn go" onClick={() => void save([f])}>Save to Mac</button>} />}
      {batch && context && <BatchRenameSheet files={batch} context={context} onClose={() => setBatch(null)} onDone={failed => {
        setBatch(null)
        setSelectedFiles([])
        refresh()
        if (failed.length) tell(`${failed.length} not renamed. ${failed[0]}`, 'error')
      }} />}
      {sheet === 'settings' && <SettingsSheet downloadDir={downloadDir} onPickDir={() => void handlePickDownloadDir()} onClose={() => setSheet(null)} />}
      {sheet === 'import' && context && <ImportSheet context={context} downloadDir={downloadDir} finished={finished} onClose={() => setSheet(null)}
        onImport={list => { setSheet(null); void save(list) }} />}
      {sheet === 'find' && <FindSheet commands={commands} context={context} onClose={() => setSheet(null)}
        onFile={f => { void navigate(f.type === 'dir' ? f.path : f.path.slice(0, f.path.lastIndexOf('/'))) }} />}
      {call === 'ringing' && page !== 'phone' && (
        <div className="banner" role="alert">
          <div><b>Incoming call</b><div className="sub">Sound stays on the phone</div></div>
          <button type="button" className="btn go" onClick={() => { callAction('answer').catch(e => tell(errorText(e), 'error')) }}>Answer</button>
          <button type="button" className="btn bad" onClick={() => { callAction('end').catch(e => tell(errorText(e), 'error')) }}>Decline</button>
        </div>
      )}

      {showLicenses && <LicensesModal onClose={() => setShowLicenses(false)} />}

      {showWireless && (
        <WirelessConnectModal
          onClose={() => setShowWireless(false)}
          onConnected={() => {
            setShowWireless(false)
            setConnectionPicked(true)
            rescan()
          }}
        />
      )}

      {conflictState && (
        <FileConflictModal
          conflictNames={conflictState.names}
          showApplyAll={conflictState.showApplyAll}
          onResolve={conflictState.resolve}
        />
      )}

      {toast && (
        <div style={{
          position: 'fixed', bottom: '52px', left: '50%', transform: 'translateX(-50%)',
          zIndex: 2000, pointerEvents: 'none',
          background: theme.surfaceActive,
          border: `1px solid ${toast.kind === 'error' ? theme.error : toast.kind === 'success' ? theme.accent : theme.border}`,
          borderRadius: '8px', padding: '8px 16px',
          fontSize: '13px', fontWeight: 500,
          color: toast.kind === 'error' ? theme.error : theme.textPrimary,
          boxShadow: `0 8px 32px ${theme.shadow}`,
          maxWidth: '70%', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          {toast.msg}
        </div>
      )}

      <TooltipLayer />
    </div>
  )
}
