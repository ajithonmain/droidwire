import type { DeviceIdentity, MirrorSessionStatus, MirrorStopOutcome, PhoneError, PhoneResult } from '@droidwire/shared'
import type { HelperProcess, HelperSignal, MirrorDeps, MirrorManagerApi, MirrorStartRequest } from './lib/mirror-deps.ts'
import { buildMirrorArgs, unsupportedOption } from './lib/mirror-args.ts'

const DIAGNOSTIC_CAP = 4096
const LINE_CAP = 2048

type FailureCode = PhoneError['code']

/** One line assembler per output stream: text from stdout and stderr is never joined into a single line. */
interface StreamParser {
  buffer: string
  discarding: boolean
}

interface Session {
  id: string
  serial: string
  abort: AbortController
  child: HelperProcess | null
  /** True once the helper's own 'spawn' event arrived: from then on a process exists and may outlive an error event. */
  spawned: boolean
  /** True once the helper reported that a process may exist without reporting a start; such an error is not a launch failure. */
  ownershipUncertain: boolean
  /** Set when the stop ladder gave up: failed, but the slot stays owned until the helper's close is confirmed. */
  quarantined: boolean
  /** Set when ownership is released; every callback of this session checks it. */
  released: boolean
  stopRequested: boolean
  cancelled: boolean
  stdout: StreamParser
  stderr: StreamParser
  startTimer: unknown
  ladderTimer: unknown
  stopPromise: Promise<void> | null
  settleStop: (() => void) | null
}

const fail = (code: FailureCode, message: string): PhoneResult<never> => ({ ok: false, error: { code, message } })

/**
 * Owns at most one helper process for one phone. Every effect (spawn, adb identity, clock, ids) arrives through
 * MirrorDeps, so the lifecycle is deterministic under test. Rules it enforces:
 *  - running is claimed only on readiness evidence from the helper's own output, never on spawn or a timer;
 *  - events are bound to the session that owns them, so a late close or output from an old child changes nothing;
 *  - only the owned child is ever signalled, through its own handle, on a bounded SIGINT -> SIGTERM -> SIGKILL ladder;
 *  - status never carries helper output or the connection serial.
 */
const UNCERTAIN_MESSAGE = 'The mirror helper may still be running; its state could not be confirmed.'

/** Honest wording for how a requested stop ended: a forced end is never reported as a graceful stop. */
function stopReason(code: number | null, signal: string | null): string {
  if (signal === 'SIGKILL') return 'The mirror helper had to be force-killed.'
  if (signal === 'SIGTERM') return 'The mirror helper had to be terminated.'
  if ((code === 0 && !signal) || (code === null && signal === 'SIGINT')) return 'The mirror was stopped.'
  return 'The mirror helper stopped with an error while stopping.'
}

/** Structured twin of stopReason, for the renderer: the outcome of a requested stop whose close is confirmed. */
function stopOutcomeOf(code: number | null, signal: string | null): MirrorStopOutcome {
  if (signal === 'SIGKILL') return 'force-killed'
  if (signal === 'SIGTERM') return 'terminated'
  if ((code === 0 && !signal) || (code === null && signal === 'SIGINT')) return 'clean'
  return 'error'
}

export class MirrorManager implements MirrorManagerApi {
  private current: MirrorSessionStatus
  private session: Session | null = null
  private shuttingDown = false
  private shutdownPromise: Promise<void> | null = null
  private diagnosticText = ''
  private redactSerial = ''

  private readonly deps: MirrorDeps

  constructor(deps: MirrorDeps) {
    this.deps = deps
    const availability = deps.availability()
    this.current = {
      generation: 0, sessionId: null, state: availability.ok ? 'idle' : 'unavailable', device: null, error: null,
      reason: availability.ok ? null : availability.reason, startedAt: null,
    }
  }

  status(): MirrorSessionStatus {
    return { ...this.current, device: this.current.device ? { ...this.current.device } : null, error: this.current.error ? { ...this.current.error } : null }
  }

  diagnostics(): string {
    let text = this.diagnosticText
    if (this.redactSerial) text = text.split(this.redactSerial).join('<serial>')
    return text.replace(/\/(?:Users|home)\/[^/\s]+/g, '/<home>')
  }

  refreshAvailability(): void {
    if (this.session) return
    if (this.current.state !== 'idle' && this.current.state !== 'unavailable') return
    const availability = this.deps.availability()
    const state = availability.ok ? 'idle' : 'unavailable'
    const reason = availability.ok ? null : availability.reason
    if (state !== this.current.state || reason !== this.current.reason) this.emit({ state, reason })
  }

  async start(request: MirrorStartRequest): Promise<PhoneResult<MirrorSessionStatus>> {
    if (this.shuttingDown) return fail('BUSY', 'Droidwire is closing.')
    if (this.session) {
      return fail('BUSY', this.session.quarantined
        ? 'The previous mirror helper has not exited yet.'
        : 'A mirror is already starting, running or stopping.')
    }
    const availability = this.deps.availability()
    if (!availability.ok) return fail(availability.code, availability.reason)
    if (unsupportedOption(request.options)) return fail('UNIMPLEMENTED', 'That mirror option is not available yet.')

    // Everything up to the first await is synchronous: two starts in one tick cannot both pass the check above.
    const s: Session = {
      id: this.deps.newSessionId(), serial: request.serial, abort: new AbortController(), child: null,
      spawned: false, ownershipUncertain: false, quarantined: false, released: false, stopRequested: false, cancelled: false,
      stdout: { buffer: '', discarding: false }, stderr: { buffer: '', discarding: false }, startTimer: null, ladderTimer: null,
      stopPromise: null, settleStop: null,
    }
    this.session = s
    this.diagnosticText = ''
    this.redactSerial = request.serial
    this.emit({ state: 'starting', sessionId: s.id, device: null, error: null, reason: null, startedAt: null })

    const aborted = new Promise<'aborted'>(resolve => s.abort.signal.addEventListener('abort', () => resolve('aborted'), { once: true }))
    let identityPromise: ReturnType<MirrorDeps['resolveIdentity']>
    try { identityPromise = this.deps.resolveIdentity(request.serial, s.abort.signal) } catch (err) { identityPromise = Promise.reject(err) }
    identityPromise.catch(() => undefined) // a rejection that loses the race below must not become unhandled
    let identity: Awaited<typeof identityPromise> | 'aborted'
    try {
      identity = await Promise.race([identityPromise, aborted])
    } catch {
      if (s.cancelled) return fail('CANCELLED', 'The mirror start was cancelled.')
      this.endWithoutHelper(s)
      return fail('DEVICE_DISCONNECTED', 'The selected phone is not reachable. Check the cable and USB debugging.')
    }
    if (identity === 'aborted' || s.cancelled) return fail('CANCELLED', 'The mirror start was cancelled.')

    const refusal = this.identityRefusal(identity, request.expectedDeviceKey)
    if (refusal) {
      this.endWithoutHelper(s)
      return refusal
    }
    const device: DeviceIdentity = { label: identity.label, deviceKey: identity.deviceKey, trust: identity.trust }

    let child: HelperProcess
    try {
      child = this.deps.spawn(availability.helper.clientPath, buildMirrorArgs(request.serial, identity.label, s.id, request.options),
        this.deps.buildEnv(availability.helper))
    } catch {
      this.emit({ state: 'failed', device, error: { code: 'HELPER_EXITED', message: 'The mirror helper could not be started.' }, reason: null })
      this.session = null
      return fail('HELPER_EXITED', 'The mirror helper could not be started.')
    }
    s.child = child
    this.emit({ device })
    this.attach(s, child)
    s.startTimer = this.deps.setTimer(() => this.onStartTimeout(s), this.deps.timers.startTimeoutMs)
    return { ok: true, value: this.status() }
  }

  boundSerial(sessionId: unknown): string | null {
    const s = this.session
    return s && typeof sessionId === 'string' && sessionId === s.id ? s.serial : null
  }

  ownedTarget(): { sessionId: string; pid: number } | null {
    const s = this.session
    if (!s || s.released || s.stopRequested || s.quarantined || !s.child || this.current.state !== 'running') return null
    const pid = s.child.ownedPid?.()
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 ? { sessionId: s.id, pid } : null
  }

  async stop(sessionId: unknown): Promise<MirrorSessionStatus> {
    const s = this.session
    if (!s || typeof sessionId !== 'string' || sessionId !== s.id) return this.status()
    await this.beginStop(s)
    return this.status()
  }

  /**
   * Stops the owned session without ending the manager: unlike shutdown(), a later start() is accepted once the helper
   * has closed. For a future last-window-close policy. A quarantined helper stays owned (start remains BUSY).
   */
  stopCurrent(): Promise<void> {
    const s = this.session
    return s ? this.beginStop(s) : Promise.resolve()
  }

  shutdown(): Promise<void> {
    this.shuttingDown = true
    if (!this.shutdownPromise) {
      const s = this.session
      this.shutdownPromise = s ? this.beginStop(s) : Promise.resolve()
    }
    return this.shutdownPromise
  }

  // --- internals ---

  private emit(patch: Partial<MirrorSessionStatus>): void {
    // stopOutcome belongs to exactly one status: any emit that does not set it resets it.
    this.current = { ...this.current, stopOutcome: null, ...patch, generation: this.current.generation + 1 }
    this.deps.publish(this.status())
  }

  private identityRefusal(identity: Awaited<ReturnType<MirrorDeps['resolveIdentity']>>, expected: string | null): PhoneResult<never> | null {
    if (identity.connection === 'wifi' && (identity.trust !== 'verified' || identity.deviceKey === null)) {
      return fail('IDENTITY_UNVERIFIED', 'This phone does not report a trustworthy identity, so it cannot be mirrored over Wi-Fi. Connect it with a cable.')
    }
    if (expected !== null && expected !== identity.deviceKey) {
      return fail('DEVICE_IDENTITY_CHANGED', 'The phone on this connection is not the one you selected. Select it again.')
    }
    return null
  }

  /** The session failed or was refused before any helper existed: return to a startable state. */
  private endWithoutHelper(s: Session): void {
    if (this.session !== s) return
    this.session = null
    const availability = this.deps.availability()
    this.emit({ state: availability.ok ? 'idle' : 'unavailable', sessionId: null, device: null, error: null, startedAt: null,
      reason: availability.ok ? null : availability.reason })
  }

  private attach(s: Session, child: HelperProcess): void {
    const own = () => this.session === s && s.child === child && !s.released
    child.on('spawn', () => { if (own()) s.spawned = true })
    child.onOwnershipUncertain?.(() => { if (own()) s.ownershipUncertain = true })
    child.stdout?.on('data', (chunk: Buffer | string) => { if (own()) this.onOutput(s, s.stdout, chunk) })
    child.stderr?.on('data', (chunk: Buffer | string) => { if (own()) this.onOutput(s, s.stderr, chunk) })
    child.on('error', () => { if (own()) this.onError(s) })
    child.on('close', (code, signal) => { if (own()) this.onClose(s, code, signal) })
  }

  private onOutput(s: Session, parser: StreamParser, chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    this.diagnosticText = (this.diagnosticText + text).slice(-DIAGNOSTIC_CAP)
    let rest = text
    if (parser.discarding) {
      const nl = rest.indexOf('\n')
      if (nl === -1) return
      parser.discarding = false
      rest = rest.slice(nl + 1)
    }
    parser.buffer += rest
    let nl = parser.buffer.indexOf('\n')
    while (nl !== -1) {
      const line = parser.buffer.slice(0, nl).replace(/\r$/, '')
      parser.buffer = parser.buffer.slice(nl + 1)
      this.onLine(s, line)
      nl = parser.buffer.indexOf('\n')
    }
    if (parser.buffer.length > LINE_CAP) { parser.buffer = ''; parser.discarding = true }
  }

  private onLine(s: Session, line: string): void {
    if (this.current.state !== 'starting' || s.stopRequested) return
    if (!this.deps.isReady(line)) return
    this.clearStartTimer(s)
    this.emit({ state: 'running', startedAt: this.deps.now() })
  }

  private onStartTimeout(s: Session): void {
    s.startTimer = null
    if (this.session !== s || this.current.state !== 'starting') return
    this.emit({ state: 'failed', error: { code: 'START_TIMEOUT', message: 'The mirror did not start in time. Check the phone and try again.' } })
    void this.beginStop(s)
  }

  private onError(s: Session): void {
    if (!s.spawned && !s.ownershipUncertain) {
      // Launch failure: the process never existed, so there is nothing to wait for and nothing to signal. This holds
      // even if a stop was requested meanwhile, because no close event will ever come for a process that never ran.
      if (this.current.state === 'failed') {
        // keep the first reported failure (for example a start timeout)
      } else if (s.stopRequested) {
        // No helper ever ran, so no helper close was confirmed: stopOutcome stays null (only a confirmed close sets it).
        this.emit({ state: 'idle', sessionId: s.id, device: null, error: null, startedAt: null, reason: 'The mirror was stopped.' })
      } else {
        this.emit({ state: 'failed', error: { code: 'HELPER_EXITED', message: 'The mirror helper could not run.' } })
      }
      this.finish(s)
      return
    }
    // The process started, so it may still be alive. During a stop the ladder is already running and an error event
    // (for example a failed kill) must not change it. Otherwise report the failure but keep ownership and stop the
    // owned child; ownership is released only when its close is confirmed.
    if (s.stopRequested) return
    if (this.current.state !== 'failed') {
      this.emit({ state: 'failed', error: { code: 'HELPER_EXITED', message: 'The mirror helper reported an error.' } })
    }
    void this.beginStop(s)
  }

  private onClose(s: Session, code: number | null, signal: string | null): void {
    const state = this.current.state
    if (state === 'failed') {
      // keep the first reported failure (for example a start timeout)
    } else if (s.stopRequested) {
      this.emit({ state: 'idle', sessionId: s.id, device: null, error: null, startedAt: null, reason: stopReason(code, signal), stopOutcome: stopOutcomeOf(code, signal) })
    } else if (state === 'running' && code === 0 && !signal) {
      this.emit({ state: 'idle', sessionId: s.id, device: null, error: null, startedAt: null, reason: 'The mirror window was closed.' })
    } else {
      const message = state === 'starting' ? 'The mirror helper stopped before it was ready.' : 'The mirror helper stopped unexpectedly.'
      this.emit({ state: 'failed', error: { code: 'HELPER_EXITED', message } })
    }
    this.finish(s)
  }

  private clearStartTimer(s: Session): void {
    if (s.startTimer !== null) { this.deps.clearTimer(s.startTimer); s.startTimer = null }
  }

  /** The owned helper is gone (or given up on): release the session and unblock anyone waiting on the stop. */
  private finish(s: Session): void {
    s.released = true
    this.clearStartTimer(s)
    if (s.ladderTimer !== null) { this.deps.clearTimer(s.ladderTimer); s.ladderTimer = null }
    if (this.session === s) this.session = null
    const settle = s.settleStop
    s.settleStop = null
    settle?.()
  }

  private beginStop(s: Session): Promise<void> {
    if (s.stopPromise) return s.stopPromise
    if (!s.child) {
      // still in the async identity preflight: cancel it so no helper is ever spawned
      s.cancelled = true
      s.abort.abort()
      this.endWithoutHelper(s)
      return Promise.resolve()
    }
    const child = s.child
    s.stopRequested = true
    this.clearStartTimer(s)
    if (this.current.state === 'starting' || this.current.state === 'running') {
      this.emit({ state: 'stopping', reason: 'Stopping the mirror.' })
    }
    s.stopPromise = new Promise<void>(resolve => { s.settleStop = resolve })
    const { stopGraceMs, termGraceMs, killWaitMs } = this.deps.timers
    const arm = (ms: number, fn: () => void) => {
      if (s.released) return // the helper closed synchronously inside a signal call: nothing left to escalate
      s.ladderTimer = this.deps.setTimer(() => {
        s.ladderTimer = null
        if (s.released) return // ownership already released: this ladder must not signal anything
        fn()
      }, ms)
    }
    this.signal(child, 'SIGINT')
    arm(stopGraceMs, () => {
      this.signal(child, 'SIGTERM')
      arm(termGraceMs, () => {
        this.signal(child, 'SIGKILL')
        arm(killWaitMs, () => this.quarantine(s))
      })
    })
    return s.stopPromise
  }

  /** A signal that cannot be delivered, or that throws, does not stop the ladder: it escalates on schedule. */
  private signal(child: HelperProcess, signal: HelperSignal): void {
    try { child.kill(signal) } catch { /* the escalation timer is already armed */ }
  }

  /**
   * The helper did not exit even after SIGKILL. Report the failure and unblock stop/shutdown (they are bounded), but
   * keep the slot owned: the helper may still be alive, so a second mirror must not start until its close is confirmed.
   */
  private quarantine(s: Session): void {
    s.quarantined = true
    // Keep the root cause when there is one: a start timeout stays START_TIMEOUT, with the stuck helper added.
    const timedOut = this.current.error?.code === 'START_TIMEOUT'
    this.emit({
      state: 'failed',
      error: s.ownershipUncertain
        ? { code: timedOut ? 'START_TIMEOUT' : 'HELPER_EXITED', message: UNCERTAIN_MESSAGE }
        : timedOut
          ? { code: 'START_TIMEOUT', message: 'The mirror did not start in time, and the helper did not exit when asked to stop.' }
          : { code: 'HELPER_EXITED', message: 'The mirror helper did not exit when asked to stop.' },
    })
    const settle = s.settleStop
    s.settleStop = null
    settle?.()
  }
}
