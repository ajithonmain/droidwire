import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { WinProtocolParser } from './mirror-win-protocol.ts'
import type { WinBounds, WinEvent } from './mirror-win-protocol.ts'

// Owned-process lifecycle for dwwin (native/mirror-win). The spawn function is injected so the behaviour is
// unit-testable without starting anything; createNodeWinSpawn binds node:child_process. Not wired into the app.
//
// Rules:
//  - the helper is started with stdio ['pipe','pipe','ignore']: stdin is the lifeline, stdout the event stream;
//  - only the handle's own child is ever signalled (SIGTERM, then SIGKILL); nothing discovered, no pid is read from
//    the stream or used for signalling. The pid passed to the helper is only data for it to look up windows;
//  - stop() ladder: end stdin (helper exits on EOF), SIGTERM after stopGraceMs, SIGKILL after termGraceMs, give up
//    waiting after killWaitMs with reason 'reap-timeout'. 'close' from Node is the reap;
//  - the helper must say hello within helloTimeoutMs and then produce a line at least every staleMs, otherwise it is
//    stopped ('hello-timeout' / 'stale');
//  - a protocol violation stops the helper and no sample is delivered after it.

export interface WinSpawnedLike {
  stdin: { end(): void; on(ev: 'error', l: (e: Error) => void): unknown } | null
  stdout: {
    on(ev: 'data', l: (c: Uint8Array) => void): unknown
    on(ev: 'error', l: (e: Error) => void): unknown
  } | null
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean
  on(ev: 'spawn', l: () => void): unknown
  on(ev: 'error', l: (e: Error) => void): unknown
  on(ev: 'close', l: (code: number | null, signal: string | null) => void): unknown
}

export type WinSpawnFn = (
  file: string,
  args: string[],
  options: { env: Record<string, string>; stdio: ['pipe', 'pipe', 'ignore'] },
) => WinSpawnedLike

export type WinEndReason =
  | 'stopped'
  | 'gone'
  | 'exited'
  | 'violation'
  | 'hello-timeout'
  | 'stale'
  | 'spawn-failed'
  | 'io'
  | 'reap-timeout'

export interface WinEnd {
  reason: WinEndReason
  detail?: string
  code: number | null
  signal: string | null
}

export type WinSample =
  | { kind: 'win'; windowId: number; bounds: WinBounds; onScreen: boolean; fullscreen: boolean; frontPid: number | null; aux: number }
  | { kind: 'none' }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'refused' }
  | { kind: 'lost' }

export interface WinHelperTimers {
  helloTimeoutMs: number
  staleMs: number
  stopGraceMs: number
  termGraceMs: number
  killWaitMs: number
}

export const DEFAULT_WIN_TIMERS: WinHelperTimers = {
  helloTimeoutMs: 3000,
  staleMs: 2000,
  stopGraceMs: 500,
  termGraceMs: 500,
  killWaitMs: 1000,
}

export interface WinStartOptions {
  executable: string
  pid: number
  intervalMs?: number
  maxSamples?: number
  timers?: Partial<WinHelperTimers>
}

export interface WinHandle {
  onSample(cb: (s: WinSample) => void): void
  onEnd(cb: (e: WinEnd) => void): void
  /** Ladder stop; resolves after the end event. Idempotent. */
  stop(): Promise<WinEnd>
  /** Synchronous last resort for quit paths: close the lifeline and SIGKILL the own child. */
  killNow(): void
  readonly running: boolean
}

/** Argument vector for dwwin; throws on anything outside the helper's own accepted ranges. */
export function buildWinArgs(opts: { pid: number; intervalMs?: number; maxSamples?: number }): string[] {
  const { pid, intervalMs, maxSamples } = opts
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) throw new Error('invalid pid')
  const args = ['--pid', String(pid)]
  if (intervalMs !== undefined) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 50 || intervalMs > 5000) throw new Error('invalid interval')
    args.push('--interval-ms', String(intervalMs))
  }
  if (maxSamples !== undefined) {
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 1) throw new Error('invalid max samples')
    args.push('--max-samples', String(maxSamples))
  }
  return args
}

export function startWinHelper(spawnFn: WinSpawnFn, opts: WinStartOptions): WinHandle {
  if (!isAbsolute(opts.executable)) throw new Error('executable must be an absolute path')
  const args = buildWinArgs(opts)
  const timers: WinHelperTimers = { ...DEFAULT_WIN_TIMERS, ...opts.timers }
  // a healthy helper emits one line per interval, so the stale limit must exceed it with room for a slow sample
  if (opts.timers?.staleMs === undefined) timers.staleMs = Math.max(timers.staleMs, (opts.intervalMs ?? 250) * 3 + 1000)
  const child = spawnFn(opts.executable, args, { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'] })
  const parser = new WinProtocolParser()
  const sampleCbs: Array<(s: WinSample) => void> = []
  const endCbs: Array<(e: WinEnd) => void> = []
  let spawned = false
  let helloSeen = false
  let sawGone = false
  let closed = false
  let stopping = false
  let lifelineEnded = false
  let pendingReason: { reason: WinEndReason; detail?: string } | null = null
  let ended: WinEnd | null = null
  let staleTimer: NodeJS.Timeout | null = null
  const ladder: NodeJS.Timeout[] = []
  let resolveStop: ((e: WinEnd) => void) | null = null
  const stopPromise = new Promise<WinEnd>((res) => { resolveStop = res })

  const clearTimers = (): void => {
    if (staleTimer) clearTimeout(staleTimer)
    staleTimer = null
    for (const t of ladder.splice(0)) clearTimeout(t)
  }
  const endLifeline = (): void => {
    if (lifelineEnded) return
    lifelineEnded = true
    try { child.stdin?.end() } catch { /* already closed */ }
  }
  const finish = (end: WinEnd): void => {
    if (ended) return
    ended = end
    clearTimers()
    for (const cb of endCbs) cb(end)
    resolveStop?.(end)
  }
  const armStale = (ms: number, reason: 'hello-timeout' | 'stale' | 'gone'): void => {
    if (staleTimer) clearTimeout(staleTimer)
    staleTimer = setTimeout(() => { beginStop(reason) }, ms)
    staleTimer.unref?.()
  }
  const beginStop = (reason: WinEndReason, detail?: string): void => {
    if (closed || stopping) return
    stopping = true
    pendingReason = { reason, detail }
    if (staleTimer) clearTimeout(staleTimer)
    staleTimer = null
    endLifeline()
    const t1 = setTimeout(() => {
      if (!closed) child.kill('SIGTERM')
      const t2 = setTimeout(() => {
        if (!closed) child.kill('SIGKILL')
        const t3 = setTimeout(() => {
          if (!closed) finish({ reason: 'reap-timeout', detail: pendingReason?.reason, code: null, signal: null })
        }, timers.killWaitMs)
        t3.unref?.()
        ladder.push(t3)
      }, timers.termGraceMs)
      t2.unref?.()
      ladder.push(t2)
    }, timers.stopGraceMs)
    t1.unref?.()
    ladder.push(t1)
  }

  child.on('spawn', () => { spawned = true })
  child.on('error', (err) => {
    if (closed) return
    if (!spawned) {
      closed = true
      finish({ reason: 'spawn-failed', detail: err.message, code: null, signal: null })
      return
    }
    beginStop('io', err.message)
  })
  child.on('close', (code, signal) => {
    if (closed) return
    closed = true
    if (!parser.failed && !stopping) {
      const tail = parser.finish()
      if (!tail.clean) pendingReason ??= { reason: 'violation', detail: 'truncated line at end of stream' }
    }
    const why = pendingReason ?? (sawGone ? { reason: 'gone' as const } : { reason: 'exited' as const, detail: helloSeen ? undefined : 'no hello' })
    finish({ reason: why.reason, detail: why.detail, code, signal })
  })
  child.stdout?.on('error', (err) => { beginStop('io', err.message) })
  child.stdin?.on('error', () => { /* EPIPE after the helper exits is expected */ })
  child.stdout?.on('data', (chunk) => {
    if (closed || stopping) return
    for (const ev of parser.push(chunk)) handle(ev)
  })
  armStale(timers.helloTimeoutMs, 'hello-timeout')

  function handle(ev: WinEvent): void {
    if (closed || stopping) return
    switch (ev.type) {
      case 'hello': helloSeen = true; armStale(timers.staleMs, 'stale'); return
      case 'violation': beginStop('violation', ev.reason); return
      case 'gone': sawGone = true; armStale(timers.stopGraceMs + timers.termGraceMs, 'gone'); return
      case 'none': armStale(timers.staleMs, 'stale'); for (const cb of sampleCbs) cb({ kind: 'none' }); return
      case 'ambiguous': armStale(timers.staleMs, 'stale'); for (const cb of sampleCbs) cb({ kind: 'ambiguous', count: ev.count }); return
      case 'refused': armStale(timers.staleMs, 'stale'); for (const cb of sampleCbs) cb({ kind: 'refused' }); return
      case 'lost': armStale(timers.staleMs, 'stale'); for (const cb of sampleCbs) cb({ kind: 'lost' }); return
      case 'win':
        armStale(timers.staleMs, 'stale')
        for (const cb of sampleCbs) cb({ kind: 'win', windowId: ev.windowId, bounds: ev.bounds, onScreen: ev.onScreen, fullscreen: ev.fullscreen, frontPid: ev.frontPid, aux: ev.aux })
        return
    }
  }

  return {
    onSample(cb) { sampleCbs.push(cb) },
    onEnd(cb) { if (ended) cb(ended); else endCbs.push(cb) },
    stop() {
      if (ended) return Promise.resolve(ended)
      beginStop('stopped')
      return stopPromise
    },
    killNow() {
      if (closed) return
      stopping = true
      pendingReason ??= { reason: 'stopped' }
      endLifeline()
      if (staleTimer) clearTimeout(staleTimer)
      staleTimer = null
      child.kill('SIGKILL')
      const t = setTimeout(() => {
        if (!closed) finish({ reason: 'reap-timeout', detail: 'stopped', code: null, signal: null })
      }, timers.killWaitMs)
      t.unref?.()
      ladder.push(t)
    },
    get running() { return !closed },
  }
}

/** The concrete binding. Unit tests must not call this; real-binary tests and, later, the app do. */
export function createNodeWinSpawn(): WinSpawnFn {
  return (file, args, o) => spawn(file, args, { env: o.env, stdio: o.stdio }) as unknown as WinSpawnedLike
}
