import type { DeviceContext } from '@droidwire/shared'
import type { RemoteAdapter } from '../lib/checksum.ts'
import { createRemoteAdapter } from '../lib/checksum-remote.ts'
import { createRemoteShell, type ExecChild } from '../lib/checksum-executor.ts'
import type { ChecksumTransport } from './runner.ts'

// Wires the runner's optional ChecksumTransport seam to the F01 remote adapter and the owned-child executor (F01).
// Nothing here launches a process by itself: spawn, the adb executable, the environment and the timers are injected,
// and the real defaults are supplied only by jobs/adapter.ts. Tests use fake children and fake timers.
//
// Scope and safety:
//   - ADB only. A non-adb context makes remoteAdapter throw; the runner treats a throwing remoteAdapter as "no remote
//     adapter" (absence), so MTP never falls back to any adb path and never gets a digest.
//   - The device context is captured by value at remoteAdapter() time. The adapter is bound to that serial for its
//     whole life; later changes to the caller's object, or to the active device, cannot redirect it. Every command runs
//     as `<executable> -s <serial> shell <command>`; there is no unscoped adb call.
//   - The executable is whatever executable() returns (Droidwire's resolved adb, resolved per call so a late bundle
//     resolution is honoured). There is no fallback to a different adb here, and nothing global is touched: no
//     kill-server, no kill by name. Only the child spawned for one command is ever signalled (see checksum-executor).
//   - Output and time are capped by the adapter defaults (stat 15 s / 64 KiB, hash 10 min / 64 KiB) unless overridden.
//     These commands bypass the short-command adb slot pool in adb-transport on purpose (a hash can run for minutes);
//     concurrency is bounded by the runner, which verifies one file at a time per job.

export interface ChecksumTransportDeps {
  spawn(executable: string, args: string[], env: Record<string, string | undefined>): ExecChild
  /** Droidwire's resolved adb binary. */
  executable(): string
  env(): Record<string, string | undefined>
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  killGraceMs?: number
  killWaitMs?: number
  maxStderrBytes?: number
  statTimeoutMs?: number
  hashTimeoutMs?: number
  maxOutputBytes?: number
}

/** Variables that could redirect which phone a command reaches; selection is always the explicit -s serial. */
export function scopedEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base }
  delete env.ANDROID_SERIAL
  return env
}

export function createChecksumTransport(deps: ChecksumTransportDeps): ChecksumTransport {
  // Validates required deps eagerly (throws on a malformed set) without spawning anything.
  const shell = createRemoteShell({
    spawn: deps.spawn,
    executable: deps.executable,
    env: () => scopedEnv(deps.env()),
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    killGraceMs: deps.killGraceMs,
    killWaitMs: deps.killWaitMs,
    maxStderrBytes: deps.maxStderrBytes,
  })
  return {
    remoteAdapter(ctx: DeviceContext): RemoteAdapter {
      if (!ctx || ctx.transport !== 'adb') throw new Error('Checksum verification is only available over ADB')
      // Copy so the bound serial cannot change after capture.
      const captured: DeviceContext = Object.freeze({ transport: 'adb', serial: String(ctx.serial) })
      return createRemoteAdapter(captured, {
        shell,
        statTimeoutMs: deps.statTimeoutMs,
        hashTimeoutMs: deps.hashTimeoutMs,
        maxOutputBytes: deps.maxOutputBytes,
      })
    },
  }
}
