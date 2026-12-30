import { spawn } from 'node:child_process'
import type { SupErrorKind, SupHandle, SupPort } from './mirror-sup-helper.ts'

// Process binding for the dwsup supervisor (native/mirror-sup). createSupPort takes an injected spawn function so the
// behaviour is unit-testable without starting anything; createNodeSupPort binds node:child_process and is the only
// place that really spawns. Neither is wired into the app yet.
//
// Rules:
//  - the supervisor is started with stdio ['pipe','pipe','ignore']: stdin is the lifeline and command channel, stdout the
//    event stream, stderr is discarded;
//  - an 'error' event before the child's 'spawn' event is typed evidence that the supervisor itself never started
//    ('supervisor-not-started'); every later error is 'io', which proves nothing about the helper;
//  - only GO and STOP are ever written (a few bytes, so backpressure cannot build a queue), and the only signal that
//    can be sent is SIGTERM to the handle's own child; nothing here reads or uses a pid;
//  - stdout is copied, split into bounded chunks and never buffered; the close callback runs after every stdout chunk
//    (it follows the child's 'close' event, which Node emits after the stdio streams ended);
//  - descriptor inheritance: the lifeline's write end must not be inherited by any other child of the app, or EOF would
//    never reach the supervisor. Node creates the parent side of each stdio pipe close-on-exec and gives a child only
//    the descriptors named in its own stdio option, so later children do not inherit it. This is verified with a real
//    sibling process in test/mirror-sup-port-real.test.ts, not assumed.

export interface SpawnedLike {
  stdin: {
    write(data: string, cb?: (err?: Error | null) => void): boolean
    end(): void
    destroyed?: boolean
    writableEnded?: boolean
    on(ev: 'error', l: (e: Error) => void): unknown
  } | null
  stdout: {
    on(ev: 'data', l: (c: Uint8Array) => void): unknown
    on(ev: 'error', l: (e: Error) => void): unknown
  } | null
  kill(signal: 'SIGTERM'): boolean
  on(ev: 'spawn', l: () => void): unknown
  on(ev: 'error', l: (e: Error) => void): unknown
  on(ev: 'close', l: (code: number | null, signal: string | null) => void): unknown
}

export type SpawnFn = (
  file: string,
  args: string[],
  options: { env: Record<string, string | undefined>; stdio: ['pipe', 'pipe', 'ignore'] },
) => SpawnedLike

export interface SupPortOptions {
  maxChunkBytes?: number
}

const DEFAULT_MAX_CHUNK = 65536

export function createSupPort(spawnFn: SpawnFn, options: SupPortOptions = {}): SupPort {
  const maxChunk = Math.max(1, Math.floor(options.maxChunkBytes ?? DEFAULT_MAX_CHUNK))
  return {
    spawn(spec): SupHandle {
      const child = spawnFn(spec.executable, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'ignore'] })
      let spawned = false
      let closed = false
      let lifelineEnded = false
      const errorCbs: Array<(e: Error, k?: SupErrorKind) => void> = []
      const closeCbs: Array<(c: number | null, s: string | null) => void> = []
      const stdoutCbs: Array<(c: Uint8Array) => void> = []

      const reportError = (err: Error, kind: SupErrorKind): void => {
        if (closed) return
        for (const cb of errorCbs) cb(err, kind)
      }
      child.on('spawn', () => { spawned = true })
      child.on('error', err => reportError(err, spawned ? 'io' : 'supervisor-not-started'))
      child.on('close', (code, signal) => {
        if (closed) return
        closed = true
        for (const cb of closeCbs) cb(code, signal)
      })
      child.stdout?.on('data', chunk => {
        if (closed) return
        for (let at = 0; at < chunk.length; at += maxChunk) {
          const end = Math.min(chunk.length, at + maxChunk)
          const copy = new Uint8Array(end - at)
          copy.set(chunk.subarray(at, end))
          for (const cb of stdoutCbs) cb(copy)
        }
      })
      child.stdout?.on('error', err => reportError(err, 'io'))
      child.stdin?.on('error', err => reportError(err, 'io'))

      return {
        writeCommand(line) {
          if (line !== 'GO\n' && line !== 'STOP\n') return false
          const stdin = child.stdin
          if (closed || lifelineEnded || !stdin || stdin.destroyed || stdin.writableEnded) return false
          // a synchronous throw from write() is deliberately not caught: the caller must treat it as ambiguous
          stdin.write(line, err => { if (err) reportError(err, 'io') })
          return true
        },
        endLifeline() {
          if (lifelineEnded) return
          lifelineEnded = true
          child.stdin?.end()
        },
        signalSupervisor(sig) {
          if (sig !== 'SIGTERM' || closed) return false
          return child.kill('SIGTERM')
        },
        onStdout(cb) { stdoutCbs.push(cb) },
        onClose(cb) { closeCbs.push(cb) },
        onError(cb) { errorCbs.push(cb) },
      }
    },
  }
}

/** The concrete binding. Unit tests must not call this; only real-binary tests and, later, the app do. */
export function createNodeSupPort(options: SupPortOptions = {}): SupPort {
  return createSupPort((file, args, o) => spawn(file, args, { env: o.env as NodeJS.ProcessEnv, stdio: o.stdio }) as unknown as SpawnedLike, options)
}
