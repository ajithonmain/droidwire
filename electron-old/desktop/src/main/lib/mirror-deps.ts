import type { DeviceIdentity, MirrorOptions, MirrorSessionStatus, PhoneResult } from '@droidwire/shared'

// Contract between the mirror manager (main/mirror-session.ts) and everything it touches. The manager imports nothing
// from electron, child_process or adb: every effect arrives through MirrorDeps, so lifecycle logic is deterministic
// under test and the real adapters are small and separate.

export type HelperSignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL'

export interface HelperStream {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

/** The slice of ChildProcess the manager uses. A real ChildProcess satisfies it structurally. */
export interface HelperProcess {
  readonly pid?: number
  readonly stdout: HelperStream | null
  readonly stderr: HelperStream | null
  kill(signal: HelperSignal): boolean
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
  /**
   * Optional. Reported when a helper process MAY exist although no 'spawn' was (or will be) reported, for example when
   * a supervisor was told to start it and then the channel failed. It does not mean the helper started: 'spawn' keeps
   * describing an actual start. The manager keeps the slot owned after a later error until a close is confirmed.
   */
  onOwnershipUncertain?(listener: (reason: string) => void): unknown
  /** Optional. The pid the supervisor reported for the owned, unreaped helper (its STARTED frame), else null. Main-only. */
  ownedPid?(): number | null
}

/** Identity as recomputed by main from the phone itself. Never derived from renderer input. */
export interface TrustedIdentity extends DeviceIdentity {
  connection: 'usb' | 'wifi'
}

export interface HelperPaths {
  clientPath: string
  serverPath: string
}

export type HelperAvailability =
  | { ok: true; helper: HelperPaths; version: string }
  | { ok: false; code: 'HELPER_MISSING' | 'HELPER_VERSION'; reason: string }

export interface MirrorTimers {
  /** From spawn to readiness evidence; exceeding it fails the session with START_TIMEOUT and stops the owned child. */
  startTimeoutMs: number
  /** After SIGINT: wait this long for exit before SIGTERM. */
  stopGraceMs: number
  /** After SIGTERM: wait this long before SIGKILL. */
  termGraceMs: number
  /** After SIGKILL: wait this long for the close event before giving up and reporting failure. */
  killWaitMs: number
}

export interface MirrorDeps {
  /** argv excludes the executable. env is exactly what buildEnv returned. */
  spawn(clientPath: string, args: string[], env: Record<string, string | undefined>): HelperProcess
  /**
   * Resolves the phone's identity from the phone itself (async preflight). May reject when the phone is unreachable.
   * The signal aborts when the start is cancelled; the result of an aborted preflight must be ignored by the manager.
   */
  resolveIdentity(connectionSerial: string, signal: AbortSignal): Promise<TrustedIdentity>
  availability(): HelperAvailability
  buildEnv(helper: HelperPaths): Record<string, string | undefined>
  now(): number
  newSessionId(): string
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  /** True only for a line that is evidence of a rendered video frame. Spawn, a Device line or a timer are not evidence. */
  isReady(line: string): boolean
  publish(status: MirrorSessionStatus): void
  timers: MirrorTimers
}

export interface MirrorStartRequest {
  options: MirrorOptions
  /** The connection serial, used only for adb selection; it never appears in status. */
  serial: string
  /** Opaque deviceKey the renderer saw in capabilities(); null when it had none. */
  expectedDeviceKey: string | null
}

export interface MirrorManagerApi {
  /** A copy; mutating it never changes the manager. */
  status(): MirrorSessionStatus
  start(request: MirrorStartRequest): Promise<PhoneResult<MirrorSessionStatus>>
  /** Any id other than the owned session's returns the current status and signals nothing. */
  stop(sessionId: unknown): Promise<MirrorSessionStatus>
  /** The connection serial of the owned session when `sessionId` is exactly its id, else null. Main-only; never reaches the renderer. */
  boundSerial?(sessionId: unknown): string | null
  /** The running session's id and its supervisor-reported helper pid, only while state is running, no stop is requested and the helper is owned; else null. Main-only. */
  ownedTarget?(): { sessionId: string; pid: number } | null
  /** Stops the owned session like stop() but without needing its id and without ending the manager: start() works afterwards. */
  stopCurrent(): Promise<void>
  /** Idempotent and bounded. After it, start() is refused. */
  shutdown(): Promise<void>
  /** Re-reads deps.availability(); only changes state while idle, unavailable or failed with no child. */
  refreshAvailability(): void
  /** Bounded recent helper output with the connection serial and home paths redacted. For local diagnostics only. */
  diagnostics(): string
}
