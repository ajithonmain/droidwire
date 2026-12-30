// Test rig for the wave 19 mirror controller (src/main/lib/mirror-ipc.ts). It wires a real MirrorManager (through the
// shared harness) behind a spying wrapper, plus scriptable refreshProbe and listDevices fakes. Nothing here touches
// electron, adb, a real process or the network.
import type { DeviceIdentity, MirrorSessionStatus, PhoneResult } from '@droidwire/shared'
import type { HelperAvailability, MirrorManagerApi, MirrorStartRequest } from '../../src/main/lib/mirror-deps.ts'
import type { MirrorContract } from '../../src/main/lib/mirror-contract.ts'
import { createMirrorController } from '../../src/main/lib/mirror-ipc.ts'
import type { LiveMirrorParts, MirrorController } from '../../src/main/lib/mirror-ipc.ts'
import { DEFAULT_IDENTITY, DEFAULT_OPTIONS, Harness, flush } from '../mirror-harness.ts'
import type { FakeHelper } from '../mirror-harness.ts'

/** Distinctive substrings that must never be echoed by any result message. */
export const SECRET = 'ZZ-secret-ZZ'
export const SECRET_SERIAL = `ser-${SECRET}-0042`
export const SECRET_KEY = 'deadbeef'.repeat(4)
export const SECRET_PATH = `/Users/${SECRET}/private`

export const GOOD_HELPER: HelperAvailability = {
  ok: true, helper: { clientPath: '/pin/scrcpy', serverPath: '/pin/scrcpy-server' }, version: '3.0',
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => undefined)
  return { promise, resolve, reject }
}

export interface DeviceRow { serial: string; state: string }

/** Identity returned by the default readIdentity fake: verified, with a non-null 32-hex key. */
export const READ_IDENTITY: DeviceIdentity = { label: 'Pixel 8', deviceKey: 'a1b2c3d4'.repeat(4), trust: 'verified' }

/** Wraps a manager, logs every call, and can be told to throw or reject instead of delegating. */
export class SpyManager implements MirrorManagerApi {
  readonly calls: string[] = []
  readonly startRequests: MirrorStartRequest[] = []
  readonly stopIds: unknown[] = []
  startFault: 'none' | 'throw' | 'reject' = 'none'
  stopCurrentFault: 'none' | 'throw' | 'reject' = 'none'
  shutdownFault: 'none' | 'throw' | 'reject' = 'none'
  private readonly inner: MirrorManagerApi

  constructor(inner: MirrorManagerApi) { this.inner = inner }

  count(name: string): number { return this.calls.filter(c => c === name).length }

  status(): MirrorSessionStatus { this.calls.push('status'); return this.inner.status() }
  diagnostics(): string { return this.inner.diagnostics() }
  refreshAvailability(): void { this.calls.push('refreshAvailability'); this.inner.refreshAvailability() }

  start(request: MirrorStartRequest): Promise<PhoneResult<MirrorSessionStatus>> {
    this.calls.push('start')
    this.startRequests.push(request)
    if (this.startFault === 'throw') throw new Error(`start boom ${SECRET}`)
    if (this.startFault === 'reject') return Promise.reject(new Error(`start boom ${SECRET}`))
    return this.inner.start(request)
  }

  stop(sessionId: unknown): Promise<MirrorSessionStatus> {
    this.calls.push('stop')
    this.stopIds.push(sessionId)
    return this.inner.stop(sessionId)
  }

  stopCurrent(): Promise<void> {
    this.calls.push('stopCurrent')
    if (this.stopCurrentFault === 'throw') throw new Error(`stopCurrent boom ${SECRET}`)
    if (this.stopCurrentFault === 'reject') return Promise.reject(new Error(`stopCurrent boom ${SECRET}`))
    return this.inner.stopCurrent()
  }

  shutdown(): Promise<void> {
    this.calls.push('shutdown')
    if (this.shutdownFault === 'throw') throw new Error(`shutdown boom ${SECRET}`)
    if (this.shutdownFault === 'reject') return Promise.reject(new Error(`shutdown boom ${SECRET}`))
    return this.inner.shutdown()
  }
}

export interface RigOptions {
  availability?: HelperAvailability
  devices?: DeviceRow[]
  identity?: DeviceIdentity
}

export class Rig {
  readonly h: Harness
  readonly spy: SpyManager
  /** Order of probe and list calls. */
  readonly order: string[] = []
  probeCalls = 0
  listCalls = 0
  /** What the next refreshProbe adopts as the latest availability (applied to the harness manager too). */
  probeResult: HelperAvailability
  current: HelperAvailability
  probeFault: 'none' | 'reject' | 'throw' = 'none'
  listFault: 'none' | 'reject' | 'throw' = 'none'
  probeGate: Deferred<void> | null = null
  listGate: Deferred<void> | null = null
  devices: DeviceRow[]
  /** Default identity returned by readIdentity for serials without a per-serial entry. */
  identity: DeviceIdentity
  /** Per-serial identities, overriding the default. */
  identities = new Map<string, DeviceIdentity>()
  /** Every serial readIdentity was called with, in order. */
  readonly identityReads: string[] = []
  identityFault: 'none' | 'reject' | 'throw' = 'none'
  identityGate: Deferred<void> | null = null
  readonly ctrl: MirrorController

  constructor(opts: RigOptions = {}) {
    const availability = opts.availability ?? GOOD_HELPER
    this.h = new Harness({ availability })
    this.spy = new SpyManager(this.h.manager)
    this.probeResult = availability
    this.current = availability
    this.devices = opts.devices ?? [{ serial: SECRET_SERIAL, state: 'device' }]
    this.identity = opts.identity ?? READ_IDENTITY
    const live: LiveMirrorParts = {
      manager: this.spy,
      refreshProbe: async () => {
        this.probeCalls++
        this.order.push('probe')
        if (this.probeFault === 'throw') throw new Error(`probe boom ${SECRET} ${SECRET_PATH}`)
        if (this.probeGate) await this.probeGate.promise
        if (this.probeFault === 'reject') throw new Error(`probe boom ${SECRET} ${SECRET_PATH}`)
        this.current = this.probeResult
        this.h.availability = this.probeResult
      },
      availability: () => this.current,
      listDevices: async () => {
        this.listCalls++
        this.order.push('list')
        if (this.listFault === 'throw') throw new Error(`list boom ${SECRET}`)
        if (this.listGate) await this.listGate.promise
        if (this.listFault === 'reject') throw new Error(`list boom ${SECRET}`)
        return this.devices.map(d => ({ ...d }))
      },
      readIdentity: async (serial: string) => {
        this.identityReads.push(serial)
        this.order.push('identity')
        if (this.identityFault === 'throw') throw new Error(`identity boom ${SECRET} ${SECRET_PATH}`)
        if (this.identityGate) await this.identityGate.promise
        if (this.identityFault === 'reject') throw new Error(`identity boom ${SECRET} ${SECRET_PATH}`)
        return { ...(this.identities.get(serial) ?? this.identity) }
      },
    }
    this.ctrl = createMirrorController({ stub: stubForbidden(), live, now: this.h.clock.now })
  }

  /** Total effects that must stay at zero when a start is refused before step 5. */
  effectCount(): number {
    return this.probeCalls + this.listCalls + this.identityReads.length + this.spy.count('start') + this.h.identityCalls.length + this.h.spawnCalls.length
  }

  /** Starts through the controller and lets (the result is wrapped so an async return does not wait for it) it reach (and pass) the manager's identity preflight. */
  async startToPreflight(key: string | null = DEFAULT_IDENTITY.deviceKey): Promise<{ result: Promise<PhoneResult<MirrorSessionStatus>> }> {
    const p = this.ctrl.start({ ...DEFAULT_OPTIONS }, { transport: 'adb', serial: SECRET_SERIAL }, key)
    await flush()
    return { result: p }
  }

  /** Full start to the running state. */
  async startRunning(): Promise<{ child: FakeHelper; status: MirrorSessionStatus }> {
    const { result: p } = await this.startToPreflight()
    this.h.resolveIdentity()
    await flush()
    const child = this.h.lastChild
    child.emitSpawn()
    child.out('INFO: 59 fps\n')
    await flush()
    const r = await p
    if (!r.ok) throw new Error(`start failed: ${r.error.code}`)
    return { child, status: r.value }
  }
}

/** A contract that fails loudly if live mode ever touches the stub. */
function stubForbidden(): MirrorContract {
  const boom = (): never => { throw new Error('stub contract used in live mode') }
  return { status: boom, start: boom, stop: boom, capabilities: boom }
}
