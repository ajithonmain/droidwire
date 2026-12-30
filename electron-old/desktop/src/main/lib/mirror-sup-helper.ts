import type { HelperProcess, HelperSignal } from './mirror-deps.ts'
import { LineSanitizer } from './mirror-line-sanitizer.ts'
import { SupProtocolParser } from './mirror-sup-protocol.ts'
import type { SupEvent } from './mirror-sup-protocol.ts'

// Adapter between MirrorManager's HelperProcess contract and the dwsup supervisor (native/mirror-sup). The supervisor
// owns the helper as its direct child; this side only speaks the protocol. Rules:
//  - the only things written to the supervisor are GO (once, after HELLO) and STOP (once); if a STOP cannot be
//    written the lifeline is closed instead (EOF is a STOP for the supervisor), and failing that SIGTERM to the
//    supervisor handle; SIGKILL is never sent (a killed supervisor does not clean up its helper);
//  - once GO may have been delivered a helper may exist even though no STARTED frame has arrived (the frame can be
//    delayed or lost). "Not started yet" is therefore never treated as "no helper". Absence is proven only by a
//    parsed REFUSED frame, by typed port evidence that the supervisor itself never started, or by the supervisor
//    ending before any GO could reach it;
//  - 'close' is emitted only after an outcome and END were read, the stream ended cleanly, and the supervisor
//    process then closed. Anything else leaves the helper's fate unknown: quarantined, 'error' once, never 'close';
//  - 'spawn' describes an actual start only (the STARTED frame). When a helper may exist but STARTED was never seen,
//    the optional onOwnershipUncertain listeners are called once just before the 'error', so that the manager (which
//    frees its slot on an error that comes before a start) keeps ownership.

export type SupErrorKind = 'supervisor-not-started' | 'io'

export interface SupHandle {
  writeCommand(line: 'GO\n' | 'STOP\n'): boolean
  endLifeline(): void
  signalSupervisor(sig: 'SIGTERM'): boolean
  onStdout(cb: (chunk: Uint8Array) => void): void
  onClose(cb: (code: number | null, signal: string | null) => void): void
  /** `kind` is typed evidence from the port; a missing kind is `io`, which proves nothing. */
  onError(cb: (err: Error, kind?: SupErrorKind) => void): void
}

export interface SupSpawnSpec {
  executable: string
  args: string[]
  env: Record<string, string | undefined>
}

export interface SupPort {
  spawn(spec: SupSpawnSpec): SupHandle
}

export interface SupHelperOptions {
  port: SupPort
  supervisorPath: string
  helperPath: string
  helperArgs: string[]
  env: Record<string, string | undefined>
  timers: { stopGraceMs: number; termGraceMs: number; killWaitMs: number }
  groupBeforeReap?: boolean
}

export type SupPhase = 'starting' | 'running' | 'stopping' | 'closed' | 'quarantined' | 'failed'

export interface SupHelper extends HelperProcess {
  readonly phase: SupPhase
  /** The helper pid reported by the supervisor's own STARTED frame while the helper is owned and unreaped; null otherwise. Never searched for. */
  ownedPid(): number | null
  diagnostics(): { dropped: { bytes: number; chunks: number }; violations: string[] }
}

const MARGIN_MS = 500
const MIN_MS = 100
const SIGNAL_NAMES: Record<number, string> = { 1: 'SIGHUP', 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM' }

export function buildSupArgs(o: Pick<SupHelperOptions, 'helperPath' | 'helperArgs' | 'timers' | 'groupBeforeReap'>): string[] {
  const ms = (v: number) => String(Math.max(MIN_MS, Math.floor(v) - MARGIN_MS))
  return [
    '--int-ms', ms(o.timers.stopGraceMs),
    '--term-ms', ms(o.timers.termGraceMs),
    '--kill-ms', ms(o.timers.killWaitMs),
    ...(o.groupBeforeReap ? ['--group-before-reap'] : []),
    '--', o.helperPath, ...o.helperArgs,
  ]
}

type Terminal = 'closed' | 'quarantined' | 'failed'

export function createSupHelper(o: SupHelperOptions): SupHelper {
  const handle = o.port.spawn({ executable: o.supervisorPath, args: buildSupArgs(o), env: { ...o.env } })
  const parser = new SupProtocolParser()
  const sanitizer = new LineSanitizer()
  const listeners: { spawn: Array<() => void>; error: Array<(e: Error) => void>; close: Array<(c: number | null, s: string | null) => void> } = { spawn: [], error: [], close: [] }
  const outListeners: Array<(chunk: string) => void> = []
  const uncertainListeners: Array<(reason: string) => void> = []

  let phase: SupPhase = 'starting'
  let terminal: Terminal | null = null
  let goAttempted = false
  let launchPossible = false
  let stopDecided = false
  let lifelineEnded = false
  let termSent = false
  let started = false
  let startedPid: number | null = null
  let spawnEmitted = false
  let uncertainEmitted = false
  let refusedSeen = false
  let errorEmitted = false
  let closeEmitted = false
  let outcome: { code: number | null; signal: string | null } | null = null
  let ended = false
  let violated = false
  // an io error before STARTED means the command channel may be broken: a clean-looking outcome is then not trusted
  let suspect = false
  const dropped = { bytes: 0, chunks: 0 }
  const violations: string[] = []

  const guard = (fn: () => void): void => { try { fn() } catch { /* a failing port call never escapes the adapter */ } }
  const emitSpawn = (): void => {
    if (spawnEmitted || errorEmitted) return
    spawnEmitted = true
    for (const l of listeners.spawn) l()
  }
  const emitOwnershipUncertain = (): void => {
    if (uncertainEmitted) return
    uncertainEmitted = true
    for (const l of uncertainListeners) l('The mirror helper may be running although its start was not confirmed.')
  }
  const emitError = (err: Error): void => {
    if (errorEmitted) return
    errorEmitted = true
    for (const l of listeners.error) l(err)
  }
  /** Error while a helper may exist: mark it as existing first so the manager keeps ownership of the slot. */
  const emitUncertainError = (err: Error): void => {
    if (launchPossible) emitOwnershipUncertain()
    emitError(err)
  }
  const deliver = (lines: string[]): void => {
    for (const line of lines) for (const l of outListeners) l(line)
  }
  const finish = (t: Terminal): void => {
    terminal = t
    phase = t
  }
  const quarantine = (reason: string): void => {
    if (terminal) return
    finish('quarantined')
    emitUncertainError(new Error(reason))
  }
  const fail = (reason: string): void => {
    if (terminal) return
    finish('failed')
    emitError(new Error(reason))
    // ownership was reported as uncertain and the manager therefore kept its slot: now that absence is proven,
    // release it with a close that carries no status.
    if (uncertainEmitted && !started && !closeEmitted) {
      closeEmitted = true
      for (const l of listeners.close) l(null, null)
    }
  }
  const endLifeline = (): boolean => {
    if (lifelineEnded) return true
    lifelineEnded = true
    try { handle.endLifeline(); return true } catch { return false }
  }
  const termSupervisor = (): boolean => {
    if (termSent) return true
    termSent = true
    try { return handle.signalSupervisor('SIGTERM') } catch { return false }
  }
  /** At most one STOP attempt. If it cannot be written, EOF on the lifeline (then SIGTERM) stands in for it. */
  const sendStop = (): boolean => {
    if (stopDecided) return true
    stopDecided = true
    if (phase === 'starting' || phase === 'running') phase = 'stopping'
    if (lifelineEnded) return true
    let written = false
    try { written = handle.writeCommand('STOP\n') } catch { written = false }
    if (!written && !endLifeline()) termSupervisor()
    return true
  }

  const onEvent = (e: SupEvent): void => {
    if (terminal) return
    switch (e.type) {
      case 'hello':
        if (!stopDecided && !goAttempted) {
          goAttempted = true
          try {
            launchPossible = handle.writeCommand('GO\n')
            if (!launchPossible) emitError(new Error('The mirror supervisor could not be told to start.'))
          } catch {
            launchPossible = true // a throw does not tell whether the byte left
            endLifeline()
            emitUncertainError(new Error('Writing to the mirror supervisor failed.'))
          }
        }
        return
      case 'started':
        started = true
        startedPid = e.pid
        if (phase === 'starting') phase = 'running'
        emitSpawn()
        return
      case 'out':
        deliver(sanitizer.push(e.data))
        return
      case 'stop':
        if (phase === 'starting' || phase === 'running') phase = 'stopping'
        return
      case 'dropped':
        dropped.bytes += e.bytes
        dropped.chunks += e.chunks
        return
      case 'ladder':
      case 'groupkill':
        return
      case 'exited':
        if (!outcome) outcome = { code: e.code, signal: null }
        return
      case 'signaled':
        if (!outcome) outcome = { code: null, signal: SIGNAL_NAMES[e.sig] ?? `SIG${e.sig}` }
        return
      case 'uncertain':
        quarantine(`The mirror helper's fate is uncertain (${e.reason}).`)
        return
      case 'refused':
        if (!started) {
          refusedSeen = true
          fail(`The mirror supervisor refused to start the helper (${e.reason}).`)
        }
        return
      case 'end':
        ended = true
        return
      case 'violation':
        violated = true
        violations.push(e.reason)
        sendStop()
        emitUncertainError(new Error(`The mirror supervisor sent an invalid message (${e.reason}).`))
        return
    }
  }

  guard(() => handle.onStdout(chunk => {
    if (terminal) return
    for (const e of parser.push(chunk)) onEvent(e)
  }))

  guard(() => handle.onError((err, kind) => {
    if (terminal) return
    if (kind === 'supervisor-not-started' && !started) { fail(err.message); return }
    // an untyped error proves nothing: report it, keep the session open and decide when the supervisor closes
    if (!started && launchPossible) suspect = true
    if (started || launchPossible) emitUncertainError(err)
    else emitError(err)
  }))

  guard(() => handle.onClose(() => {
    if (terminal) return
    for (const e of parser.finish()) {
      if (e.type === 'violation') { violated = true; violations.push(e.reason) }
    }
    if (outcome && ended && !violated && !suspect) {
      deliver(sanitizer.flush().map(l => (l.endsWith('\n') ? l : l + '\n')))
      finish('closed')
      closeEmitted = true
      for (const l of listeners.close) l(outcome.code, outcome.signal)
      return
    }
    if (!started && refusedSeen) { fail('The mirror supervisor refused to start the helper.'); return }
    if (!started && !launchPossible) { fail('The mirror supervisor ended before the helper could have started.'); return }
    quarantine('The mirror supervisor ended before reporting how the helper ended.')
  }))

  const helper = {
    pid: undefined,
    stdout: { on: (_event: 'data', listener: (chunk: string) => void) => { outListeners.push(listener); return helper } },
    stderr: null,
    kill(signal: HelperSignal): boolean {
      if (terminal) return false
      if (signal === 'SIGKILL') return false
      const stopped = sendStop()
      if (signal === 'SIGINT') return stopped
      return termSupervisor() || stopped
    },
    onOwnershipUncertain(listener: (reason: string) => void) { uncertainListeners.push(listener); return helper },
    on(event: 'spawn' | 'error' | 'close', listener: (...a: never[]) => void) {
      (listeners[event] as Array<(...a: never[]) => void>).push(listener)
      return helper
    },
    // null as soon as the supervisor reported the helper's exit: from then on the pid may be reused by another process
    ownedPid(): number | null { return started && !terminal && outcome === null && !ended && startedPid !== null ? startedPid : null },
    get phase(): SupPhase { return phase },
    diagnostics() { return { dropped: { ...dropped }, violations: [...violations] } },
  }
  return helper as unknown as SupHelper
}
