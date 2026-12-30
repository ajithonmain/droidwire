export interface FileNode {
  name: string
  path: string
  size: number
  type: 'file' | 'dir'
  mimeType: string | null
  modified: number
}

export interface StorageInfo {
  total: number
  used: number
  free: number
}

/** Which protocol reaches a device. Wireless ADB is still `adb`. */
export type TransportKind = 'adb' | 'mtp'

/**
 * Identity of the device an operation belongs to. It is captured when the
 * operation is queued and travels with it, so switching the active device or
 * connection mode later cannot redirect queued work to a different phone.
 */
export interface DeviceContext {
  transport: TransportKind
  serial: string
}

export interface TransferProgress {
  id: string
  fileName: string
  filePath: string
  direction: 'download' | 'upload'
  totalBytes: number
  transferredBytes: number
  speedBps: number
  /**
   * 'cancelling': the user asked to cancel but the native transfer has not stopped yet (MTP can take a while to
   * wind one down). Only 'cancelled' means the work really stopped.
   */
  status: 'pending' | 'active' | 'paused' | 'cancelling' | 'done' | 'error' | 'cancelled'
  error?: string
  localPath?: string
  /** When a cancel was requested for a transfer that is still winding down (renderer-side bookkeeping). */
  cancelRequestedAt?: number
  /** Device the transfer was queued against (renderer-side bookkeeping). */
  device?: DeviceContext
  /** 'folder' downloads are zipped; everything else is a single file. */
  kind?: 'file' | 'folder'
  /** Copied; the checksums are being made. */
  checking?: true
  /** Done, and both the copy and the finished file had the checksum of the original. */
  checksumVerified?: true
  /** Why a transfer failed, as a stable code (the UI shows a short sentence for it; `error` keeps the raw detail). */
  failureCode?: JobFailureCode
}

/**
 * Result of `previewFile`. Images (including generated HEIC/PDF thumbnails)
 * and audio come back as data URLs; text comes back as already-decoded text,
 * so the renderer never needs filesystem access to display it.
 * `null` means "no preview available".
 */
export type PreviewResult =
  | { kind: 'image' | 'audio'; dataUrl: string }
  | { kind: 'text'; text: string; truncated: boolean }

export interface UpdateCheckResult {
  currentVersion: string
  latestTag: string
  hasUpdate: boolean
}

/** What the installed app can actually do, for first-run checks and bug reports. */
export interface Diagnostics {
  app: { version: string; packaged: boolean; electron: string; arch: string; macos: string }
  adb: { path: string; source: 'override' | 'bundled' | 'sdk' | 'homebrew' | 'path'; version: string | null; error: string | null }
  /** `excluded`: this build deliberately ships without MTP (not a failure to load it). */
  mtp: { available: boolean; error: string | null; addon: string | null; excluded?: boolean }
  thumbnails: { native: string | null; ffmpeg: string | null }
}

export interface AppSettings {
  downloadDir?: string
  /** Check GitHub for a newer release on launch. Defaults to true. */
  checkForUpdatesOnLaunch?: boolean
}

export interface BatteryDetail {
  level: number
  status: string
  health: string
  temperatureC: number | null
  voltageMv: number | null
  technology: string | null
  powerSource: string
}

export interface DeviceDetail {
  model: string
  manufacturer: string
  androidVersion: string
  sdk: string
  buildId: string
  securityPatch: string
  serial: string
}

export interface MountInfo {
  mount: string
  total: number
  used: number
  free: number
}

export interface InstalledApp {
  pkg: string
  apkPath: string
}

export type DesktopScale = 'large' | 'normal' | 'small'

/** A window to open: an app, or the desktop when `pkg` is null. `place` is the picture inside the window, in points. */
export interface WindowWish {
  pkg: string | null
  name: string
  scale: DesktopScale
  place: { x: number; y: number; w: number; h: number } | null
}

/** An app that can be opened on the phone's desktop. */
export interface DeskApp {
  id: string
  pkg: string
  name: string
  /** Never has a second window. */
  single: boolean
}

export interface DeskWindow {
  id: number
  pkg: string
  title: string
  visible: boolean
  focused: boolean
  /** Left, top, right and bottom, in pixels of the desktop. */
  bounds: [number, number, number, number]
}

/** Windows are from front to back. `free` is false when this phone only shows apps full screen. */
export interface DeskState {
  serial: string
  ready: boolean
  free: boolean
  apps: DeskApp[]
  windows: DeskWindow[]
  notice: { id: number; text: string }
}

export type DeskAct =
  | { kind: 'start'; app: string; another: boolean }
  | { kind: 'front' | 'back' | 'close'; id: number }
  | { kind: 'snap'; id: number; side: 'left' | 'right' | 'full' | 'window' }
  | { kind: 'home' | 'return' }
  | { kind: 'theme'; dark: boolean }

/** Above the taskbar: all apps when `pkg` is null, else one app. Centred on `x`. */
export interface DeskMenu {
  pkg: string | null
  x: number
  w: number
  h: number
}

export interface PhoneWindow {
  id: string
  serial: string
  pkg: string | null
  name: string
  scale: DesktopScale
  state: 'starting' | 'open' | 'closing'
}

export interface AppFace {
  pkg: string
  name: string
  /** A PNG as a data URL. */
  icon: string
}

export interface DuEntry {
  name: string
  path: string
  bytes: number
  isDir: boolean
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'

// --- persistent jobs (F7) ---------------------------------------------------------

export type JobKind = 'pull' | 'push' | 'zip-pull'

export type JobState = 'queued' | 'running' | 'finalizing' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export type JobFailureCode =
  | 'cancelled' | 'app-quit' | 'crash' | 'device-disconnected' | 'device-mismatch' | 'device-unidentified'
  | 'no-space' | 'source-changed' | 'source-missing' | 'dest-appeared' | 'dest-changed' | 'verify-failed'
  | 'conflict-unenforceable' | 'not-started' | 'io-error' | 'unknown' | 'checksum-mismatch' | 'checksum-unavailable'

/** What was checked before a job was called completed. `size` is not a checksum. */
export type JobVerify = 'none' | 'size'

/** Checksum policy of a job that is checked at all. A policy of 'off' is never summarised: the summary is absent. */
export type JobChecksumPolicy = 'best-effort' | 'required'
export type JobChecksumOutcome = 'verified' | 'staging-verified' | 'unavailable' | 'failed' | 'skipped' | 'mismatch' | 'not-run'
export type JobChecksumPhase = 'staging' | 'published'

/**
 * Digest-free checksum summary of a job's current attempt. No digest, path, device identifier, raw reason text or
 * timestamp. 'verified' means the finished job was checked end to end (staging and published copy, one digest);
 * size-only completion is never 'verified'.
 */
export interface JobChecksumSummary {
  policy: JobChecksumPolicy
  outcome: JobChecksumOutcome
  /** The latest phase the outcome speaks about. */
  phase: JobChecksumPhase
  /** A required check was interrupted after the copy was published and must be run again. */
  needsRecheck: boolean
  /** A replaced original is still kept on the phone or Mac (mirrors JobSummary.retainedOriginal). */
  retainedOriginal: boolean
}

/** A persisted transfer job as the renderer sees it. */
export interface JobSummary {
  id: string
  kind: JobKind
  state: JobState
  deviceTransport: TransportKind
  deviceLabel: string
  /** False when the phone could not be identified stably; such a job cannot be restarted. */
  deviceIdentified: boolean
  /** Whether the phone this job belongs to is connected right now. */
  deviceConnected: boolean
  sourcePath: string
  destPath: string
  fileName: string
  bytesTotal: number
  bytesDone: number
  attempts: number
  failureCode: JobFailureCode | null
  failureMessage: string | null
  verify: JobVerify
  createdAt: number
  updatedAt: number
  /** Restart needs the user to accept that the source or destination changed. */
  needsConfirm: 'source' | 'dest' | null
  /** The queue is already running or holding this job; it is shown as an ordinary transfer, not as recovered. */
  tracked: boolean
  /** Present only for a job with a non-off checksum policy that has started its current attempt. */
  checksum?: JobChecksumSummary
  /**
   * Present (true) when a replaced original is still kept (a non-empty backup path), whatever the checksum policy or
   * state. Carried separately so the warning survives while `checksum` is absent (policy off, queued or requeued).
   * Absent otherwise, so summaries of jobs without a kept original are unchanged.
   */
  retainedOriginal?: true
}

export interface JobsStatus {
  engine: 'sqlite' | 'memory'
  sqliteVersion: string | null
  schemaVersion: number
  /** Set when the store could not be used as-is. */
  warning: string | null
  recoveredOnLaunch: number
}

export interface JobRestartOptions {
  /** Accept that the source changed since it was recorded; the new fingerprint is used. */
  acceptSourceChange?: boolean
  /** Accept replacing a destination that changed since the conflict decision. */
  acceptDestChange?: boolean
}

/** How a recheck of a kept published file ended. Only `completed` and `mismatch` changed the saved record. */
export type JobRecheckStatus = 'completed' | 'mismatch' | 'unavailable' | 'failed' | 'cancelled'

/**
 * Digest-free, serializable outcome of a recheck. `summary` is the job's current renderer summary (no raw record);
 * `message` explains a status that wrote nothing and is null for completed and mismatch (the summary carries those).
 */
export interface JobRecheckResult {
  status: JobRecheckStatus
  message: string | null
  summary: JobSummary | null
}

export * from "./api"
export type PhoneAction = 'playPause' | 'next' | 'previous' | 'volumeUp' | 'volumeDown' | 'mute' | 'home' | 'back' | 'overview' | 'wake' | 'sleep'

export interface MirrorOptions {
  quality: 'low' | 'balanced' | 'high'
  audio: boolean
  screenOff: boolean
  alwaysOnTop: boolean
}


/**
 * Who a mirror session is bound to. The connection serial is never a label or an identity: it is an ip:port over Wi-Fi
 * and changes on reconnect. deviceKey is an opaque value derived in main from a verified hardware id, null when the phone
 * does not report a trustworthy one; the renderer may only compare it for equality.
 */
export interface DeviceIdentity {
  label: string
  deviceKey: string | null
  trust: 'verified' | 'unverified'
}

export type PhoneErrorCode =
  | 'NO_DEVICE' | 'DEVICE_IDENTITY_CHANGED' | 'DEVICE_DISCONNECTED' | 'HELPER_MISSING' | 'HELPER_VERSION' | 'BUSY'
  | 'START_TIMEOUT' | 'HELPER_EXITED' | 'INVALID_REQUEST' | 'NOT_FOUND' | 'REFUSED_BY_ANDROID' | 'UNIMPLEMENTED'
  | 'CANCELLED' | 'IDENTITY_UNVERIFIED'

/** message is user-safe and never echoes unvalidated input, serials or paths. */
export interface PhoneError {
  code: PhoneErrorCode
  message: string
}

export type PhoneResult<T> = { ok: true; value: T } | { ok: false; error: PhoneError }

/** The only navigation keys the interactive mirror can send to the running session. Fixed set; nothing else is accepted. */
export type MirrorNavAction = 'back' | 'home' | 'recents'

export interface MirrorNavResult {
  action: MirrorNavAction
}

export type CapabilityState = 'available' | 'unavailable' | 'unknown' | 'experimental'
/** none: nothing measured; assumed: inferred from a version or flag list; probed: observed on this helper and phone. */
export type CapabilityEvidence = 'none' | 'assumed' | 'probed'
export type CapabilityId =
  | 'mirror' | 'mirror.audio' | 'mirror.screenOff' | 'mirror.alwaysOnTop' | 'mirror.record'
  | 'controls.media' | 'controls.navigation' | 'apps.launch'

export interface Capability {
  id: CapabilityId
  state: CapabilityState
  /** Empty only when state is available. */
  reason: string
  evidence: CapabilityEvidence
}

export interface CapabilitySnapshot {
  generatedAt: number
  helperVersion: string | null
  helperServerVerified: boolean | null
  device: DeviceIdentity | null
  capabilities: Capability[]
}

export type MirrorState = 'unavailable' | 'idle' | 'starting' | 'running' | 'stopping' | 'failed'

/** clean: the helper exited on its own after SIGINT (or code 0); terminated: needed SIGTERM; force-killed: needed SIGKILL; error: any other close. */
export type MirrorStopOutcome = 'clean' | 'force-killed' | 'terminated' | 'error'

export interface MirrorSessionStatus {
  /** Strictly increases with every status main emits; subscribers drop anything not newer than what they hold. */
  generation: number
  /** Assigned by main when a start is accepted; null before the first session. */
  sessionId: string | null
  state: MirrorState
  /** The phone the session is bound to, whatever the UI has selected now. */
  device: DeviceIdentity | null
  error: PhoneError | null
  /** Why state is unavailable, user-safe. */
  reason: string | null
  startedAt: number | null
  /**
   * How a requested stop ended. Set by main only on the idle status that confirms the owned helper closed after a stop
   * was requested; null on every other status (starting, running, stopping, failed, uncertain, unavailable, an
   * unrequested exit). Absent is read as null. `reason` stays the user-facing description and is never to be parsed.
   */
  stopOutcome?: MirrorStopOutcome | null
  recording: 'off' | 'starting' | 'on' | 'saving'
  /** What became of the last recording of this mirror, for the user. */
  recorded: string | null
}

/** The text on the phone's clipboard. `secret`: the app it came from marked it as sensitive. */
export type PhoneText = { kind: 'text' | 'secret'; text: string } | { kind: 'empty' | 'locked' }

export interface PhoneContact {
  name: string
  starred: boolean
  numbers: { number: string; label: string }[]
}
