import type { RemoteShell } from './checksum-remote.ts'

// RemoteShell executor for transfer verification (F01). Runs `<executable> -s <serial> shell <command>` through an
// injected spawn. There is no default process adapter in this module: spawn, the executable and the environment are
// all supplied by the caller, so it launches nothing by itself and is tested with fake children and fake timers.
//
// Obligations enforced here (RemoteShell contract): the timeout, the streaming stdout cap (a chunk that would cross the
// cap is never accumulated) and the AbortSignal. stderr is kept only up to a small bound.
//
// Ownership: only the child returned by this call's spawn is ever signalled, through its own handle, on a bounded
// SIGTERM -> SIGKILL ladder. Nothing global is killed (no adb kill-server, no kill by name or bare pid). After a
// failure the promise settles only when the child closes, or when the final wait expires; in that last case the
// rejection says termination was NOT confirmed (childClosed false) and the child is still considered possibly alive.
// A rejection never claims a process ended unless a close event was seen. The one exception: an error event for a
// child that has no pid means no process ever started, so there is nothing to close.

export type ExecSignal = 'SIGTERM' | 'SIGKILL'

export interface ExecStream {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

/** The slice of ChildProcess used here. A real ChildProcess satisfies it structurally. */
export interface ExecChild {
  readonly pid?: number
  readonly stdout: ExecStream | null
  readonly stderr: ExecStream | null
  kill(signal: ExecSignal): boolean
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
}

export interface ExecutorDeps {
  /** argv excludes the executable. env is a copy of what env() returned. */
  spawn(executable: string, args: string[], env: Record<string, string | undefined>): ExecChild
  executable(): string
  env(): Record<string, string | undefined>
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  /** After SIGTERM: wait this long before SIGKILL. Default 2000. */
  killGraceMs?: number
  /** After SIGKILL: wait this long for the close event before giving up. Default 3000. */
  killWaitMs?: number
  /** Retained stderr bytes. Default 4096. */
  maxStderrBytes?: number
}

export type ExecFailureKind = 'timeout' | 'output-overflow' | 'cancelled' | 'nonzero-exit' | 'spawn-error'

export class RemoteExecError extends Error {
  kind: ExecFailureKind
  exitCode: number | null
  signal: string | null
  /** True only when a close event was observed (or no process ever started). */
  childClosed: boolean
  /** Redacted, bounded stderr text. */
  diagnostic: string
  constructor(
    kind: ExecFailureKind,
    message: string,
    details: { exitCode?: number | null; signal?: string | null; childClosed: boolean; diagnostic?: string }
  ) {
    super(message)
    this.name = 'RemoteExecError'
    this.kind = kind
    this.exitCode = details.exitCode ?? null
    this.signal = details.signal ?? null
    this.childClosed = details.childClosed
    this.diagnostic = details.diagnostic ?? ''
  }
}

const DEFAULT_KILL_GRACE_MS = 2_000
const DEFAULT_KILL_WAIT_MS = 3_000
const DEFAULT_MAX_STDERR = 4_096
const MAX_SERIAL = 256

function positiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function limit(value: number | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  if (!positiveSafeInt(value)) throw new Error(`${name} must be a positive safe integer`)
  return value
}

function redact(text: string, serial: string): string {
  return text
    .split(serial).join('<serial>')
    .replace(/\/(?:Users|home)\/[^/\s]+/g, '~')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
}

export function createRemoteShell(deps: ExecutorDeps): RemoteShell {
  if (!deps || typeof deps.spawn !== 'function' || typeof deps.executable !== 'function' ||
      typeof deps.env !== 'function' || typeof deps.setTimer !== 'function' || typeof deps.clearTimer !== 'function') {
    throw new Error('spawn, executable, env, setTimer and clearTimer are required')
  }
  const killGraceMs = limit(deps.killGraceMs, 'killGraceMs', DEFAULT_KILL_GRACE_MS)
  const killWaitMs = limit(deps.killWaitMs, 'killWaitMs', DEFAULT_KILL_WAIT_MS)
  const maxStderrBytes = limit(deps.maxStderrBytes, 'maxStderrBytes', DEFAULT_MAX_STDERR)

  const spawnError = (message: string): RemoteExecError => new RemoteExecError('spawn-error', message, { childClosed: true })

  return (serial, command, options) =>
    new Promise<string>((resolve, reject) => {
      const { timeoutMs, maxOutputBytes, signal } = options ?? ({} as Partial<typeof options>)
      if (typeof serial !== 'string' || serial.length === 0 || serial.length > MAX_SERIAL || serial.includes('\0')) {
        return reject(spawnError('invalid device serial'))
      }
      if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) {
        return reject(spawnError('invalid remote command'))
      }
      if (!positiveSafeInt(timeoutMs) || !positiveSafeInt(maxOutputBytes)) return reject(spawnError('invalid execution limits'))
      if (typeof AbortSignal === 'undefined' || !(signal instanceof AbortSignal)) return reject(spawnError('invalid abort signal'))
      if (signal.aborted) {
        return reject(new RemoteExecError('cancelled', 'remote command cancelled', { childClosed: true }))
      }

      let settled = false
      let child: ExecChild | undefined
      let cancelPending = false
      let failure: { kind: ExecFailureKind; message: string } | null = null
      let total = 0
      let stderrBytes = 0
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      const timers: unknown[] = []
      let timeoutTimer: unknown = null

      const arm = (fn: () => void, ms: number): unknown => {
        const handle = deps.setTimer(fn, ms)
        timers.push(handle)
        return handle
      }
      const clearAll = (): void => {
        for (const handle of timers) deps.clearTimer(handle)
        timers.length = 0
      }
      // Attached before any injected callback runs, so an abort inside executable(), env() or spawn() is never missed.
      // Before a child exists it only records the request; the checks below act on it.
      const onAbort = (): void => {
        if (!child) {
          cancelPending = true
          return
        }
        beginFailure('cancelled', 'remote command cancelled')
      }
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearAll()
        signal.removeEventListener('abort', onAbort)
        fn()
      }
      const stderrText = (): string => {
        const raw = Buffer.concat(stderrChunks).toString('utf8')
        return redact(raw, serial).trim()
      }
      const send = (sig: ExecSignal): void => {
        try {
          child?.kill(sig)
        } catch {
          // The ladder continues; only a close event confirms the child is gone.
        }
      }
      const cancelledBeforeSpawn = (): RemoteExecError =>
        new RemoteExecError('cancelled', 'remote command cancelled', { childClosed: true })

      function beginFailure(kind: ExecFailureKind, message: string): void {
        if (settled || failure) return
        failure = { kind, message }
        if (timeoutTimer !== null) {
          deps.clearTimer(timeoutTimer)
          timers.splice(timers.indexOf(timeoutTimer), 1)
          timeoutTimer = null
        }
        send('SIGTERM')
        if (settled) return // the child closed synchronously inside kill()
        arm(() => {
          send('SIGKILL')
          if (settled) return
          arm(() => {
            settle(() => reject(new RemoteExecError(kind, `${message} (child termination not confirmed)`, {
              childClosed: false, diagnostic: stderrText()
            })))
          }, killWaitMs)
        }, killGraceMs)
      }

      signal.addEventListener('abort', onAbort, { once: true })

      let executable: string
      let env: Record<string, string | undefined>
      try {
        executable = deps.executable()
        if (typeof executable !== 'string' || executable.length === 0 || executable.includes('\0')) {
          settle(() => reject(cancelPending || signal.aborted ? cancelledBeforeSpawn() : spawnError('invalid executable')))
          return
        }
        env = { ...deps.env() }
      } catch {
        settle(() => reject(cancelPending || signal.aborted ? cancelledBeforeSpawn() : spawnError('could not prepare the remote command')))
        return
      }
      if (cancelPending || signal.aborted) {
        settle(() => reject(cancelledBeforeSpawn()))
        return
      }

      let spawned: ExecChild
      try {
        spawned = deps.spawn(executable, ['-s', serial, 'shell', command], env)
      } catch {
        settle(() => reject(cancelPending || signal.aborted ? cancelledBeforeSpawn() : spawnError('could not start the remote command')))
        return
      }
      child = spawned
      timeoutTimer = arm(() => beginFailure('timeout', 'remote command timed out'), timeoutMs)

      child.stdout?.on('data', chunk => {
        if (settled || failure) return
        const size = typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length
        if (total + size > maxOutputBytes) {
          beginFailure('output-overflow', 'remote command output exceeded the size limit')
          return
        }
        total += size
        // A copy: a stream chunk may be a view into a large or reused backing store that must not be pinned or mutated.
        stdoutChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
      })
      child.stderr?.on('data', chunk => {
        if (settled || stderrBytes >= maxStderrBytes) return
        const room = maxStderrBytes - stderrBytes
        // Copy only the retained bytes so a small kept prefix never pins a large backing Buffer.
        const keep = typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8').subarray(0, room)
          : Buffer.from(chunk.subarray(0, room))
        stderrBytes += keep.length
        stderrChunks.push(typeof chunk === 'string' ? Buffer.from(keep) : keep)
      })
      child.on('error', () => {
        if (settled || failure) return
        if (child.pid === undefined) {
          // No process ever started: nothing to signal or wait for.
          settle(() => reject(spawnError('could not start the remote command')))
          return
        }
        // A post-spawn error keeps ownership: stop the child and wait for its close.
        beginFailure('spawn-error', 'remote command failed to run')
      })
      child.on('close', (code, closeSignal) => {
        if (settled) return
        settle(() => {
          if (failure) {
            reject(new RemoteExecError(failure.kind, failure.message, {
              exitCode: code, signal: closeSignal, childClosed: true, diagnostic: stderrText()
            }))
          } else if (code === 0) {
            resolve(Buffer.concat(stdoutChunks).toString('utf8'))
          } else {
            const diagnostic = stderrText()
            const message = diagnostic.length > 0
              ? diagnostic
              : code === null
                ? `remote command was terminated by signal ${closeSignal ?? 'unknown'}`
                : `remote command exited with code ${code}`
            reject(new RemoteExecError('nonzero-exit', message, {
              exitCode: code, signal: closeSignal, childClosed: true, diagnostic
            }))
          }
        })
      })

      // An abort that happened inside spawn() (or before the listeners above existed) stops the owned child now.
      if (cancelPending || signal.aborted) beginFailure('cancelled', 'remote command cancelled')
    })
}
