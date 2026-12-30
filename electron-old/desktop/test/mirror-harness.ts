import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import type { MirrorOptions, MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import type {
  HelperAvailability,
  HelperProcess,
  HelperSignal,
  HelperStream,
  MirrorDeps,
  MirrorStartRequest,
  MirrorTimers,
  TrustedIdentity,
} from '../src/main/lib/mirror-deps.ts'
import { MirrorManager } from '../src/main/mirror-session.ts'

export const SERIAL = 'SERIAL-XYZ-123456'
export const CLIENT_PATH = '/pin/scrcpy'
export const SERVER_PATH = '/pin/scrcpy-server'
export const PIN_ENV: Record<string, string | undefined> = { ADB: '/pin/adb', SCRCPY_SERVER_PATH: SERVER_PATH }

export const DEFAULT_IDENTITY: TrustedIdentity = {
  label: 'Pixel Test',
  deviceKey: 'a'.repeat(32),
  trust: 'verified',
  connection: 'usb',
}

export const DEFAULT_OPTIONS: MirrorOptions = {
  quality: 'balanced',
  audio: false,
  clipboard: false,
  screenOff: false,
  alwaysOnTop: false,
  record: false,
}

export const DEFAULT_TIMERS: MirrorTimers = { startTimeoutMs: 10000, stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 }

export function startReq(over: Partial<MirrorStartRequest> = {}): MirrorStartRequest {
  return { options: { ...DEFAULT_OPTIONS }, serial: SERIAL, expectedDeviceKey: null, ...over }
}

/** Lets pending microtasks and promise chains settle without touching the manual clock. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise<void>((resolve) => setImmediate(resolve))
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

export interface Tracked<T> {
  settled: boolean
  ok: boolean
  value: T | undefined
  error: unknown
}

/** Observes a promise without awaiting it, so a test can assert it has (not) settled yet. */
export function track<T>(p: Promise<T>): Tracked<T> {
  const t: Tracked<T> = { settled: false, ok: false, value: undefined, error: undefined }
  p.then(
    (v) => { t.settled = true; t.ok = true; t.value = v },
    (e: unknown) => { t.settled = true; t.error = e },
  )
  return t
}

export function expectOk<T>(r: PhoneResult<T>): T {
  assert.ok(r.ok, `expected ok result, got ${r.ok ? '' : r.error.code}`)
  return r.value
}

export function expectErr<T>(r: PhoneResult<T>, code: string): void {
  assert.equal(r.ok, false, 'expected a failure result')
  if (!r.ok) assert.equal(r.error.code, code)
}

class FakeStream extends EventEmitter implements HelperStream {}

export interface FakeHelperOptions {
  pid?: number
  /** Signals that make the fake close (asynchronously). Every other signal is recorded and ignored. */
  closeOn?: HelperSignal[]
  /** kill() returns false (and does not deliver the signal) for these signals, or for all when true. */
  killReturnsFalse?: boolean | HelperSignal[]
  /** kill() throws (and does not deliver the signal) for these signals, or for all when true. */
  killThrows?: boolean | HelperSignal[]
  /** Signals on which kill() emits 'close' synchronously from inside the call, before returning. */
  closeSynchronouslyOn?: HelperSignal[]
}

function matchesSignal(spec: boolean | HelperSignal[] | undefined, signal: HelperSignal): boolean {
  if (spec === undefined || spec === false) return false
  return spec === true || spec.includes(signal)
}

/** Scriptable stand-in for a scrcpy child process. Records every kill() call. */
export class FakeHelper extends EventEmitter implements HelperProcess {
  readonly pid: number
  readonly stdout = new FakeStream()
  readonly stderr = new FakeStream()
  readonly kills: HelperSignal[] = []
  readonly closeOn: Set<HelperSignal>
  closeCount = 0
  /** Mutable at any time so a test can flip kill behavior mid-ladder. */
  killReturnsFalse: boolean | HelperSignal[]
  killThrows: boolean | HelperSignal[]
  readonly closeSynchronouslyOn: Set<HelperSignal>

  constructor(opts: FakeHelperOptions = {}) {
    super()
    this.killReturnsFalse = opts.killReturnsFalse ?? false
    this.killThrows = opts.killThrows ?? false
    this.pid = opts.pid ?? 4242
    this.closeSynchronouslyOn = new Set(opts.closeSynchronouslyOn ?? [])
    this.closeOn = new Set(opts.closeOn ?? ['SIGINT', 'SIGTERM', 'SIGKILL'])
  }

  /** A child that ignores the listed signals and closes only on the others. */
  static ignoring(...ignored: HelperSignal[]): FakeHelper {
    const all: HelperSignal[] = ['SIGINT', 'SIGTERM', 'SIGKILL']
    return new FakeHelper({ closeOn: all.filter((s) => !ignored.includes(s)) })
  }

  /** A child that never closes on its own, whatever it is sent. */
  static immortal(): FakeHelper {
    return new FakeHelper({ closeOn: [] })
  }

  kill(signal: HelperSignal): boolean {
    this.kills.push(signal)
    if (matchesSignal(this.killThrows, signal)) throw new Error(`kill ${signal} failed`)
    if (matchesSignal(this.killReturnsFalse, signal)) return false
    if (this.closeSynchronouslyOn.has(signal)) {
      this.exit(null, signal)
      return true
    }
    if (this.closeOn.has(signal)) queueMicrotask(() => this.exit(null, signal))
    return true
  }

  emitSpawn(): void { this.emit('spawn') }
  out(chunk: string | Buffer): void { this.stdout.emit('data', chunk) }
  err(chunk: string | Buffer): void { this.stderr.emit('data', chunk) }
  emitError(error: Error): void { this.emit('error', error) }
  exit(code: number | null, signal: string | null = null): void {
    this.closeCount++
    this.emit('close', code, signal)
  }
}

export class ManualClock {
  private time = 0
  private nextId = 1
  private timers: { id: number; at: number; fn: () => void }[] = []

  now = (): number => this.time

  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++
    this.timers.push({ id, at: this.time + Math.max(0, ms), fn })
    return id
  }

  clearTimer = (handle: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== handle)
  }

  get pending(): number { return this.timers.length }

  /** Moves time forward, firing due timers in time order (timers scheduled while advancing are honored). */
  advance(ms: number): void {
    const target = this.time + ms
    for (;;) {
      const due = this.timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!due) break
      this.timers = this.timers.filter((t) => t.id !== due.id)
      this.time = Math.max(this.time, due.at)
      due.fn()
    }
    this.time = target
  }
}

export interface IdentityCall {
  serial: string
  signal: AbortSignal
  resolve(identity: TrustedIdentity): void
  reject(error: Error): void
}

export interface SpawnCall {
  clientPath: string
  args: string[]
  env: Record<string, string | undefined>
}

export interface HarnessOptions {
  availability?: HelperAvailability
  timers?: Partial<MirrorTimers>
  deps?: Partial<MirrorDeps>
}

export class Harness {
  readonly clock = new ManualClock()
  readonly published: MirrorSessionStatus[] = []
  readonly spawnCalls: SpawnCall[] = []
  readonly identityCalls: IdentityCall[] = []
  readonly children: FakeHelper[] = []
  readonly queued: FakeHelper[] = []
  availability: HelperAvailability
  spawnError: Error | null = null
  readonly deps: MirrorDeps
  readonly manager: MirrorManager
  private sessionCounter = 0

  constructor(opts: HarnessOptions = {}) {
    this.availability = opts.availability ?? {
      ok: true,
      helper: { clientPath: CLIENT_PATH, serverPath: SERVER_PATH },
      version: '3.0',
    }
    const base: MirrorDeps = {
      spawn: (clientPath, args, env) => {
        this.spawnCalls.push({ clientPath, args: [...args], env: { ...env } })
        if (this.spawnError) throw this.spawnError
        const child = this.queued.shift() ?? new FakeHelper()
        this.children.push(child)
        return child
      },
      resolveIdentity: (serial, signal) => {
        const promise = new Promise<TrustedIdentity>((resolve, reject) => {
          this.identityCalls.push({ serial, signal, resolve, reject: (e) => reject(e) })
        })
        promise.catch(() => undefined)
        return promise
      },
      availability: () => this.availability,
      buildEnv: () => ({ ...PIN_ENV }),
      now: this.clock.now,
      newSessionId: () => `s${++this.sessionCounter}`,
      setTimer: this.clock.setTimer,
      clearTimer: this.clock.clearTimer,
      isReady: (line) => /^INFO: [1-9]\d* fps/.test(line),
      publish: (status) => { this.published.push(structuredClone(status)) },
      timers: { ...DEFAULT_TIMERS, ...opts.timers },
    }
    this.deps = { ...base, ...opts.deps }
    this.manager = new MirrorManager(this.deps)
  }

  queueChild(child: FakeHelper): FakeHelper {
    this.queued.push(child)
    return child
  }

  get lastChild(): FakeHelper {
    const child = this.children[this.children.length - 1]
    assert.ok(child, 'a helper was spawned')
    return child
  }

  get sessionId(): string | null { return this.manager.status().sessionId }

  /** Settles an identity preflight (default: the most recent one). Resolving twice is harmless. */
  resolveIdentity(identity: TrustedIdentity = DEFAULT_IDENTITY, index: number = this.identityCalls.length - 1): void {
    const call = this.identityCalls[index]
    assert.ok(call, 'resolveIdentity was called')
    call.resolve(identity)
  }

  rejectIdentity(error: Error = new Error('phone unreachable'), index: number = this.identityCalls.length - 1): void {
    const call = this.identityCalls[index]
    assert.ok(call, 'resolveIdentity was called')
    call.reject(error)
  }

  /** Calls start(), lets the preflight pend, then resolves it. The helper has been spawned when this returns. */
  async begin(
    req: MirrorStartRequest = startReq(),
    identity: TrustedIdentity = DEFAULT_IDENTITY,
  ): Promise<{ result: Promise<PhoneResult<MirrorSessionStatus>>; child: FakeHelper }> {
    const result = this.manager.start(req)
    await flush()
    this.resolveIdentity(identity)
    await flush()
    return { result, child: this.lastChild }
  }

  /** Drives a full start to the running state. */
  async run(req: MirrorStartRequest = startReq()): Promise<{ child: FakeHelper; status: MirrorSessionStatus }> {
    const { result, child } = await this.begin(req)
    child.emitSpawn()
    child.out('INFO: 59 fps\n')
    await flush()
    const started = expectOk(await result)
    assert.equal(this.manager.status().state, 'running')
    return { child, status: started }
  }

  /** Drives a start up to spawned-but-not-ready. */
  async startUnready(req: MirrorStartRequest = startReq()): Promise<{ child: FakeHelper; status: MirrorSessionStatus }> {
    const { result, child } = await this.begin(req)
    child.emitSpawn()
    await flush()
    const started = expectOk(await result)
    assert.equal(this.manager.status().state, 'starting')
    return { child, status: started }
  }

  /** Every kill ever recorded, in per-child order, tagged with the child's index in spawn order. */
  allKills(): { child: number; signal: HelperSignal }[] {
    return this.children.flatMap((c, i) => c.kills.map((signal) => ({ child: i, signal })))
  }
}

export function makeHarness(opts: HarnessOptions = {}): Harness {
  return new Harness(opts)
}
