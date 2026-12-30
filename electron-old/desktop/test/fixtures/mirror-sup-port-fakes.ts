// Test doubles for the SupPort (mirror-sup-port.ts): a scriptable fake child process and a recording SpawnFn.
// Only types are imported from the port module, so this file loads even when the module is missing.
import { EventEmitter } from 'node:events'
import type { SpawnFn, SpawnedLike } from '../../src/main/lib/mirror-sup-port.ts'

export class FakeStdin extends EventEmitter {
  readonly writes: string[] = []
  writeAttempts = 0
  endCalls = 0
  destroyed = false
  writableEnded = false
  /** Return value of write() (false = backpressure). */
  writeResult = true
  /** write() throws this synchronously. */
  throwOnWrite: Error | null = null
  /** How the write callback behaves: none = never called, ok = called with null later, error = called with an error later. */
  cbMode: 'none' | 'ok' | 'error' = 'none'
  cbError: Error = new Error('EPIPE write failed')
  /** end() throws this. */
  throwOnEnd: Error | null = null
  /** When false, end() leaves writableEnded false so the port has to track the ended state itself. */
  endSetsEnded = true

  write(data: string, cb?: (err?: Error | null) => void): boolean {
    this.writeAttempts++
    if (this.throwOnWrite) throw this.throwOnWrite
    this.writes.push(data)
    if (cb && this.cbMode === 'ok') queueMicrotask(() => cb(null))
    if (cb && this.cbMode === 'error') queueMicrotask(() => cb(this.cbError))
    return this.writeResult
  }
  end(): void {
    this.endCalls++
    if (this.throwOnEnd) throw this.throwOnEnd
    if (this.endSetsEnded) this.writableEnded = true
  }
}

export class FakeStdout extends EventEmitter {}

export interface FakeChildOptions {
  stdinNull?: boolean
  stdoutNull?: boolean
}

export class FakeChild extends EventEmitter {
  readonly stdin: FakeStdin | null
  readonly stdout: FakeStdout | null
  readonly kills: string[] = []
  killResult = true
  /** Counts every read of pid: the port must never read a pid. */
  pidReads = 0
  get pid(): number { this.pidReads++; return 4321 }

  constructor(opts: FakeChildOptions = {}) {
    super()
    this.stdin = opts.stdinNull ? null : new FakeStdin()
    this.stdout = opts.stdoutNull ? null : new FakeStdout()
  }
  kill(signal: 'SIGTERM'): boolean {
    this.kills.push(signal)
    return this.killResult
  }

  // scripted driver
  emitSpawn(): void { this.emit('spawn') }
  emitError(err: Error = new Error('child error')): void { this.emit('error', err) }
  emitClose(code: number | null = 0, signal: string | null = null): void { this.emit('close', code, signal) }
  out(data: Uint8Array | string): void { this.stdout?.emit('data', typeof data === 'string' ? new TextEncoder().encode(data) : data) }
}

export interface SpawnCall {
  file: string
  args: string[]
  options: { env: Record<string, string | undefined>; stdio: ['pipe', 'pipe', 'ignore'] }
}

export class FakeSpawn {
  readonly calls: SpawnCall[] = []
  readonly children: FakeChild[] = []
  throwErr: Error | null = null
  nextOptions: FakeChildOptions = {}
  readonly fn: SpawnFn = (file, args, options) => {
    this.calls.push({ file, args: [...args], options })
    if (this.throwErr) throw this.throwErr
    const child = new FakeChild(this.nextOptions)
    this.children.push(child)
    return child as unknown as SpawnedLike
  }
  get child(): FakeChild {
    const c = this.children[this.children.length - 1]
    if (!c) throw new Error('no child spawned')
    return c
  }
}
