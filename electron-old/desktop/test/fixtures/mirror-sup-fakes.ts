// Shared test doubles and transcript builders for the mirror-sup-* tests. Types only are imported from the
// (not yet written) adapter, so this file loads even when the implementation is missing.
import type { SupHandle, SupPort } from '../../src/main/lib/mirror-sup-helper.ts'

const encoder = new TextEncoder()

export function enc(s: string): Uint8Array {
  return encoder.encode(s)
}

export function cat(...parts: (string | Uint8Array)[]): Uint8Array {
  const arrs = parts.map((p) => (typeof p === 'string' ? enc(p) : p))
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0))
  let at = 0
  for (const a of arrs) { out.set(a, at); at += a.length }
  return out
}

/** Builders for supervisor stdout frames. */
export const T = {
  hello: (): Uint8Array => enc('HELLO v1\n'),
  started: (pid: number = 4242): Uint8Array => enc(`STARTED pid=${pid}\n`),
  out: (data: string | Uint8Array): Uint8Array => {
    const d = typeof data === 'string' ? enc(data) : data
    return cat(`OUT ${d.length}\n`, d)
  },
  stop: (reason: string = 'command'): Uint8Array => enc(`STOP reason=${reason}\n`),
  ladder: (step: 'INT' | 'TERM' | 'KILL'): Uint8Array => enc(`LADDER ${step}\n`),
  groupkill: (): Uint8Array => enc('GROUPKILL\n'),
  dropped: (bytes: number, chunks: number): Uint8Array => enc(`DROPPED bytes=${bytes} chunks=${chunks}\n`),
  exited: (code: number): Uint8Array => enc(`EXITED code=${code}\n`),
  signaled: (sig: number, core: 0 | 1 = 0): Uint8Array => enc(`SIGNALED sig=${sig} core=${core}\n`),
  uncertain: (reason: string = 'unkillable'): Uint8Array => enc(`UNCERTAIN reason=${reason}\n`),
  refused: (reason: string): Uint8Array => enc(`REFUSED reason=${reason}\n`),
  end: (): Uint8Array => enc('END\n'),
}

/** Seeded PRNG (mulberry32) so every random test is reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type SupErrorKind = 'supervisor-not-started' | 'io'

export class FakeSup implements SupHandle {
  /** Commands that were actually delivered. */
  readonly writes: string[] = []
  /** Every writeCommand call, delivered or not (including throwing calls). */
  readonly attempts: string[] = []
  readonly signals: string[] = []
  signalAttempts = 0
  endLifelineCalls = 0
  lifelineOpen = true
  /** Failure injection (wave 16). */
  goThrows = false
  goFalse = false
  stopThrows = false
  stopFalse = false
  endLifelineThrows = false
  signalThrows = false
  throwOnRegister: 'onStdout' | 'onClose' | 'onError' | null = null
  private stdoutCb: ((chunk: Uint8Array) => void) | null = null
  private closeCb: ((code: number | null, signal: string | null) => void) | null = null
  private errorCb: ((err: Error, kind?: SupErrorKind) => void) | null = null

  writeCommand(line: 'GO\n' | 'STOP\n'): boolean {
    this.attempts.push(line)
    if (line === 'GO\n' && this.goThrows) throw new Error('GO write threw')
    if (line === 'STOP\n' && this.stopThrows) throw new Error('STOP write threw')
    if (line === 'GO\n' && this.goFalse) return false
    if (line === 'STOP\n' && this.stopFalse) return false
    if (!this.lifelineOpen) return false
    this.writes.push(line)
    return true
  }
  endLifeline(): void {
    this.endLifelineCalls++
    if (this.endLifelineThrows) throw new Error('endLifeline threw')
    this.lifelineOpen = false
  }
  signalSupervisor(sig: 'SIGTERM'): boolean {
    this.signalAttempts++
    if (this.signalThrows) throw new Error('signalSupervisor threw')
    this.signals.push(sig)
    return true
  }
  onStdout(cb: (chunk: Uint8Array) => void): void {
    if (this.throwOnRegister === 'onStdout') throw new Error('onStdout threw')
    this.stdoutCb = cb
  }
  onClose(cb: (code: number | null, signal: string | null) => void): void {
    if (this.throwOnRegister === 'onClose') throw new Error('onClose threw')
    this.closeCb = cb
  }
  onError(cb: (err: Error, kind?: SupErrorKind) => void): void {
    if (this.throwOnRegister === 'onError') throw new Error('onError threw')
    this.errorCb = cb
  }

  /** Test drivers: act as the supervisor process. */
  feed(...parts: (string | Uint8Array)[]): void { this.stdoutCb?.(cat(...parts)) }
  /** Delivers the same bytes one byte per callback. */
  feedBytewise(...parts: (string | Uint8Array)[]): void {
    for (const b of cat(...parts)) this.stdoutCb?.(Uint8Array.of(b))
  }
  closeProcess(code: number | null = 0, signal: string | null = null): void { this.closeCb?.(code, signal) }
  /** kind omitted = an untyped error, which the adapter must treat as 'io'. */
  failProcess(err: Error = new Error('spawn failed'), kind?: SupErrorKind): void {
    if (kind === undefined) this.errorCb?.(err)
    else this.errorCb?.(err, kind)
  }

  count(line: 'GO\n' | 'STOP\n'): number { return this.writes.filter((w) => w === line).length }
  attemptCount(line: 'GO\n' | 'STOP\n'): number { return this.attempts.filter((w) => w === line).length }
}

export class FakePort implements SupPort {
  readonly specs: { executable: string; args: string[]; env: Record<string, string | undefined> }[] = []
  readonly handles: FakeSup[] = []
  throwOnSpawn: Error | null = null
  /** Runs on each new handle before the adapter registers its callbacks (failure injection). */
  configure: ((h: FakeSup) => void) | null = null
  spawn(spec: { executable: string; args: string[]; env: Record<string, string | undefined> }): SupHandle {
    this.specs.push({ executable: spec.executable, args: [...spec.args], env: { ...spec.env } })
    if (this.throwOnSpawn) throw this.throwOnSpawn
    const h = new FakeSup()
    this.configure?.(h)
    this.handles.push(h)
    return h
  }
  get sup(): FakeSup {
    const h = this.handles[this.handles.length - 1]
    if (!h) throw new Error('no supervisor spawned')
    return h
  }
}

// ---- wave 17: a manager-level helper that can report ownership-uncertain ----
import { FakeHelper } from '../mirror-harness.ts'
import type { FakeHelperOptions } from '../mirror-harness.ts'

/** FakeHelper plus the optional onOwnershipUncertain member (the shared harness FakeHelper must not be edited). */
export class UncertainHelper extends FakeHelper {
  readonly uncertainListeners: Array<(reason: string) => void> = []
  constructor(opts: FakeHelperOptions = {}) { super(opts) }
  onOwnershipUncertain(listener: (reason: string) => void): unknown {
    this.uncertainListeners.push(listener)
    return this
  }
  emitUncertain(reason: string = 'go may have been delivered'): void {
    for (const l of [...this.uncertainListeners]) l(reason)
  }
}
