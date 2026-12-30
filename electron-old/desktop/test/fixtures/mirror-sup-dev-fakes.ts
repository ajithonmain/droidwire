// Test doubles for the wave 18 development supervisor branch (src/main/lib/mirror-sup-dev.ts). Only types are
// imported from that module, so this file loads even while the module does not exist yet.
import type { MirrorSessionStatus } from '@droidwire/shared'
import type { HelperAvailability, HelperProcess, MirrorDeps, TrustedIdentity } from '../../src/main/lib/mirror-deps.ts'
import type { SupDevFs, SupFileStat } from '../../src/main/lib/mirror-sup-dev.ts'
import { FakeHelper } from '../mirror-harness.ts'

/** A distinctive substring that must never be echoed back by a reason or an error message. */
export const SECRET = 'ZZ-secret-ZZ'
export const GOOD_PATH = `/opt/${SECRET}/build/dwsup`

export const MACHO_ARM64 = 0x0100000c
export const MACHO_X64 = 0x01000007

/** First bytes of a thin 64-bit little-endian Mach-O with the given cputype. */
export function machoHead(cputype: number): Uint8Array {
  return Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, cputype & 0xff, (cputype >>> 8) & 0xff, (cputype >>> 16) & 0xff, (cputype >>> 24) & 0xff)
}

export function validStat(over: Partial<SupFileStat> = {}): SupFileStat {
  return { isFile: true, isSymlink: false, mode: 0o755, uid: 501, size: 100_000, ...over }
}

export type FsMethod = 'lstat' | 'realpath' | 'readHead' | 'currentUid'

/** In-memory SupDevFs that records every call and can fail any method. */
export class FakeDevFs implements SupDevFs {
  arch = 'arm64'
  uid = 501
  readonly stats = new Map<string, SupFileStat | null>()
  readonly reals = new Map<string, string>()
  readonly heads = new Map<string, Uint8Array | null>()
  readonly throwOn = new Set<FsMethod>()
  /** What a failing method throws (defaults to an Error whose message carries the secret). */
  thrown: unknown = new Error(`boom ${SECRET}`)
  readonly calls: string[] = []
  readonly headRequests: number[] = []

  lstat(p: string): SupFileStat | null {
    this.calls.push('lstat')
    if (this.throwOn.has('lstat')) throw this.thrown
    return this.stats.get(p) ?? null
  }
  realpath(p: string): string {
    this.calls.push('realpath')
    if (this.throwOn.has('realpath')) throw this.thrown
    return this.reals.get(p) ?? p
  }
  readHead(p: string, bytes: number): Uint8Array | null {
    this.calls.push('readHead')
    this.headRequests.push(bytes)
    if (this.throwOn.has('readHead')) throw this.thrown
    const head = this.heads.get(p)
    return head === undefined ? null : head
  }
  currentUid(): number {
    this.calls.push('currentUid')
    if (this.throwOn.has('currentUid')) throw this.thrown
    return this.uid
  }

  /** Installs a supervisor that passes every check (arm64 unless the fs arch says otherwise). */
  install(p: string = GOOD_PATH, over: Partial<SupFileStat> = {}, head?: Uint8Array | null): this {
    this.stats.set(p, validStat(over))
    this.heads.set(p, head === undefined ? machoHead(this.arch === 'x64' ? MACHO_X64 : MACHO_ARM64) : head)
    return this
  }
  remove(p: string = GOOD_PATH): void {
    this.stats.delete(p)
    this.heads.delete(p)
  }
}

export function validFs(p: string = GOOD_PATH): FakeDevFs {
  return new FakeDevFs().install(p)
}

export interface RecordingBase {
  deps: MirrorDeps
  calls: Record<string, number>
  availability: HelperAvailability
  published: MirrorSessionStatus[]
  spawned: number
  identity: TrustedIdentity
}

export const BASE_HELPER = { clientPath: '/pin/scrcpy', serverPath: '/pin/scrcpy-server' }

/** A MirrorDeps whose every member records that it was used, for proving the wrapper delegates. */
export function recordingBase(over: Partial<MirrorDeps> = {}): RecordingBase {
  const calls: Record<string, number> = {}
  const hit = (name: string): void => { calls[name] = (calls[name] ?? 0) + 1 }
  const published: MirrorSessionStatus[] = []
  const rec: RecordingBase = {
    deps: undefined as unknown as MirrorDeps,
    calls,
    availability: { ok: true, helper: { ...BASE_HELPER }, version: '5.0.1' },
    published,
    spawned: 0,
    identity: { label: 'Pixel Test', deviceKey: 'a'.repeat(32), trust: 'verified', connection: 'usb' },
  }
  let timer = 0
  const timers = { startTimeoutMs: 10000, stopGraceMs: 3000, termGraceMs: 2000, killWaitMs: 2000 }
  rec.deps = {
    spawn: () => { hit('spawn'); rec.spawned++; return new FakeHelper() as HelperProcess },
    resolveIdentity: () => { hit('resolveIdentity'); return Promise.resolve(rec.identity) },
    availability: () => { hit('availability'); return rec.availability },
    buildEnv: () => { hit('buildEnv'); return { ADB: '/pin/adb' } },
    now: () => { hit('now'); return 1234 },
    newSessionId: () => { hit('newSessionId'); return 'sid' },
    setTimer: () => { hit('setTimer'); return ++timer },
    clearTimer: () => { hit('clearTimer') },
    isReady: () => { hit('isReady'); return true },
    publish: (s) => { hit('publish'); published.push(s) },
    timers,
    ...over,
  }
  return rec
}
