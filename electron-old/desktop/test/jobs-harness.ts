import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DeviceContext } from '@droidwire/shared'
import { JobRunner, type JobTransport, type RunnerEnv } from '../src/main/jobs/runner.ts'
import { openJobStore, type OpenedStore } from '../src/main/jobs/store.ts'
import type { Fingerprint, VerifyPolicy } from '../src/main/jobs/model.ts'
import crypto from 'node:crypto'
import type { RemoteAdapter } from '../src/main/lib/checksum.ts'

// Test doubles for the job runner: a pretend phone fleet and a temp-directory sandbox.

export interface FakePhone {
  /** Stable identity; null = phone reports no hardware serial. */
  id: string | null
  label: string
  files: Map<string, { data: Buffer; mtime: number }>
}

export interface Hooks {
  /** Called in the middle of a pull/push, after half the bytes moved. May throw, mutate the phone, or the Mac folder. */
  mid?: (kind: 'pull' | 'push', remotePath: string) => void | Promise<void>
  /** Thrown from pull/push after half the bytes moved. */
  fault?: Error | null
  /** Resolve to let the transfer finish; used to hold a transfer open. */
  gate?: Promise<void> | null
  /** Called inside a remote no-clobber move, before it looks at the destination: simulates a concurrent change. */
  beforeMove?: (from: string, to: string) => void
  /** The connection cannot enforce no-clobber moves (old toybox, MTP). */
  noNoClobber?: boolean
  /** removeRemote silently leaves these paths in place (a delete that did not take). */
  keepOnRemove?: (remotePath: string) => boolean
}

export class FakeTransport implements JobTransport {
  /** connection serial -> phone. A serial missing here (or in `online`) behaves like an unplugged phone. */
  readonly phones = new Map<string, FakePhone>()
  readonly online = new Set<string>()
  readonly log: string[] = []
  hooks: Hooks = {}
  /** Optional hashing seam, as on JobTransport. */
  checksum?: import('../src/main/jobs/runner.ts').ChecksumTransport

  addPhone(serial: string, phone: FakePhone): void {
    this.phones.set(serial, phone)
    this.online.add(serial)
  }

  private phone(ctx: DeviceContext): FakePhone {
    const p = this.phones.get(ctx.serial)
    if (!p || !this.online.has(ctx.serial)) throw new Error(`error: device '${ctx.serial}' not found`)
    return p
  }

  async identify(ctx: DeviceContext) {
    const p = this.phone(ctx)
    return { id: p.id, label: p.label }
  }

  async connected() {
    return [...this.online].map(serial => {
      const p = this.phones.get(serial) as FakePhone
      return { ctx: { transport: 'adb' as const, serial }, id: p.id, label: p.label }
    })
  }

  async statRemote(ctx: DeviceContext, remotePath: string): Promise<Fingerprint | null> {
    const f = this.phone(ctx).files.get(remotePath)
    return f ? { size: f.data.length, mtime: f.mtime } : null
  }

  private aborted(signal: AbortSignal): void {
    if (signal.aborted) throw new Error('Transfer cancelled')
  }

  async pull(ctx: DeviceContext, remotePath: string, localPath: string, o: { signal: AbortSignal; onProgress: (a: number, b: number) => void }) {
    this.log.push(`pull ${ctx.serial} ${remotePath}`)
    const f = this.phone(ctx).files.get(remotePath)
    if (!f) throw new Error('remote object does not exist')
    const data = f.data
    const half = Math.floor(data.length / 2)
    fs.writeFileSync(localPath, data.subarray(0, half))
    o.onProgress(half, data.length)
    await this.hooks.mid?.('pull', remotePath)
    if (this.hooks.fault) throw this.hooks.fault
    if (this.hooks.gate) await this.hooks.gate
    this.aborted(o.signal)
    fs.appendFileSync(localPath, data.subarray(half))
    o.onProgress(data.length, data.length)
  }

  private checkName(remotePath: string): void {
    if (Buffer.byteLength(path.posix.basename(remotePath)) > 255) throw new Error(`adb: error: failed to copy: remote couldn't create file: File name too long`)
  }

  async push(ctx: DeviceContext, localPath: string, remotePath: string, o: { signal: AbortSignal; onProgress: (a: number, b: number) => void }) {
    this.log.push(`push ${ctx.serial} ${remotePath}`)
    this.checkName(remotePath)
    const data = fs.readFileSync(localPath)
    const half = Math.floor(data.length / 2)
    const files = this.phone(ctx).files
    files.set(remotePath, { data: data.subarray(0, half), mtime: 1 })
    o.onProgress(half, data.length)
    await this.hooks.mid?.('push', remotePath)
    if (this.hooks.fault) throw this.hooks.fault
    if (this.hooks.gate) await this.hooks.gate
    this.aborted(o.signal)
    files.set(remotePath, { data, mtime: 1 })
    o.onProgress(data.length, data.length)
  }

  async canMoveNoClobber(ctx: DeviceContext) {
    this.phone(ctx)
    return !this.hooks.noNoClobber
  }

  async moveNoClobber(ctx: DeviceContext, from: string, to: string): Promise<'moved' | 'exists' | 'unsupported'> {
    this.log.push(`mv -n ${from} ${to}`)
    this.checkName(to)
    if (this.hooks.noNoClobber) return 'unsupported'
    this.hooks.beforeMove?.(from, to)
    const files = this.phone(ctx).files
    const f = files.get(from)
    if (!f) throw new Error('mv: no such file')
    if (files.has(to)) return 'exists'
    files.set(to, f)
    files.delete(from)
    return 'moved'
  }

  async removeRemote(ctx: DeviceContext, remotePath: string) {
    if (this.hooks.keepOnRemove?.(remotePath)) return
    this.phone(ctx).files.delete(remotePath)
  }

  async zipPull(ctx: DeviceContext, job: { id: string; sourcePath: string; tempPath: string }, o: { signal: AbortSignal; onProgress: (a: number, b: number) => void }) {
    this.phone(ctx)
    await this.hooks.mid?.('pull', job.sourcePath)
    if (this.hooks.fault) throw this.hooks.fault
    this.aborted(o.signal)
    fs.writeFileSync(job.tempPath, Buffer.from('PK-fake-zip'))
  }
}

export function bytes(n: number, seed = 1): Buffer {
  const b = Buffer.alloc(n)
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff
  return b
}

export interface Sandbox {
  root: string
  downloads: string
  storeDir: string
  transport: FakeTransport
  opened: OpenedStore
  runner: JobRunner
  /** Close the database and open it again with a fresh runner, as a relaunch would. */
  relaunch(env?: Partial<RunnerEnv>): void
  cleanup(): void
}

export function sandbox(env: Partial<RunnerEnv> = {}): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-jobs-'))
  const downloads = path.join(root, 'downloads')
  const storeDir = path.join(root, 'store')
  fs.mkdirSync(downloads)
  const transport = new FakeTransport()
  const sb = {
    root, downloads, storeDir, transport,
    opened: openJobStore(storeDir),
    runner: undefined as unknown as JobRunner,
    relaunch(e: Partial<RunnerEnv> = env) {
      sb.opened.store.close()
      sb.opened = openJobStore(storeDir)
      sb.runner = new JobRunner(sb.opened.store, transport, e)
    },
    cleanup() {
      sb.opened.store.close()
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
  sb.runner = new JobRunner(sb.opened.store, transport, env)
  return sb
}

/**
 * Checksum seam spy: any call means the runner started hashing, which this packet forbids. It hands out a throwing
 * adapter so a stray use also fails loudly instead of quietly reporting "unavailable".
 */
export function checksumSpy(): { seam: NonNullable<FakeTransport['checksum']>; calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    seam: {
      remoteAdapter(ctx: DeviceContext): RemoteAdapter {
        calls.push(ctx.serial)
        throw new Error('checksum seam must not be used by this packet')
      },
    },
  }
}

/** Rewrite the stored policy of an existing job, to model a crash left by a job that was created with one. */
export function forcePolicy(sb: Sandbox, id: string, policy: VerifyPolicy): void {
  sb.runner.store.update(id, { verifyPolicy: policy })
}

/** Injected hashing executor over the fake phone. No adb, no process: only maps and promises. */
export class FakeChecksum {
  mode: 'ok' | 'tool-missing' | 'throw' | 'hang' = 'ok'
  /** Added to the remote mtime the adapter reports, to model a stat that disagrees with the job's recorded fingerprint. */
  mtimeSkew = 0
  /** Runs when the phone is asked for its hash: may mutate the phone or the Mac folder. */
  onHash?: (remotePath: string) => void | Promise<void>
  readonly calls = { stat: 0, hash: 0, adapters: 0 }
  private readonly transport: FakeTransport
  constructor(transport: FakeTransport) { this.transport = transport }

  remoteAdapter(ctx: DeviceContext): RemoteAdapter {
    this.calls.adapters++
    const files = (): FakePhone['files'] => (this.transport.phones.get(ctx.serial) as FakePhone).files
    return {
      stat: async (p: string) => {
        this.calls.stat++
        const f = files().get(p)
        return f ? { size: f.data.length, mtimeSec: f.mtime + this.mtimeSkew } : null
      },
      sha256Output: async (p: string) => {
        this.calls.hash++
        await this.onHash?.(p)
        if (this.mode === 'hang') return new Promise<string>(() => {})
        if (this.mode === 'throw') throw new Error('adb exploded')
        if (this.mode === 'tool-missing') return 'sha256sum: not found'
        const f = files().get(p)
        if (!f) throw new Error('no such file')
        return `${crypto.createHash('sha256').update(f.data).digest('hex')}  ${p}\n`
      },
    }
  }
}

export const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')

export const A: DeviceContext = { transport: 'adb', serial: 'USB-A' }
export const noop = (): void => {}
export function opts(signal: AbortSignal = new AbortController().signal) {
  return { signal, onProgress: noop }
}
