import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { adbShell, getAdbBinary } from '../adb-transport.ts'
import { isWirelessSerial } from './adb-devices.ts'
import type { MirrorDeps, MirrorTimers, TrustedIdentity } from './mirror-deps.ts'
import { buildHelperEnv } from './mirror-env.ts'
import { deriveIdentity } from './mirror-identity.ts'
import { isReadyLine } from './mirror-args.ts'
import type { HelperLookup, ProbeDeps } from './mirror-probe.ts'
import { applyDevSupervisor } from './mirror-sup-dev.ts'
import type { DevSupervisorOptions } from './mirror-sup-dev.ts'

// Real adapters for MirrorDeps. Unwired in B04/C02-core: nothing calls createMirrorDeps until the coordinator reviews
// the lifecycle wiring. Importing this module has no side effects.

export const DEFAULT_TIMERS: MirrorTimers = { startTimeoutMs: 20_000, stopGraceMs: 3_000, termGraceMs: 2_000, killWaitMs: 2_000 }

export function realProbeDeps(): ProbeDeps {
  return {
    exists: p => fs.existsSync(p),
    isExecutable: p => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile() } catch { return false } },
    sha256File: p => new Promise((resolve, reject) => {
      const hash = createHash('sha256')
      fs.createReadStream(p).on('data', d => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')))
    }),
    // Minimal environment: no ADB, no inherited variables that could change behavior. --version never reaches a phone.
    runVersion: clientPath => new Promise((resolve, reject) => {
      execFile(clientPath, ['--version'], { timeout: 5_000, env: { PATH: '/usr/bin:/bin' }, maxBuffer: 64 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout)))
    }),
  }
}

export type IdentityShell = (serial: string, command: string, opts?: { signal?: AbortSignal }) => Promise<string>

/**
 * Re-reads identity from the phone each time; the transport's serial-keyed caches are deliberately bypassed. The abort
 * signal is passed to every adb call and re-checked after the last read, so a start that was cancelled while the final
 * command was in flight can never resolve with an identity. `shell` is mandatory and has no default: only createMirrorDeps below passes the real adbShell, so a test or caller
 * that forgets to inject one fails with a TypeError instead of running adb.
 */
export async function readTrustedIdentity(
  serial: string,
  otherHardwareIds: readonly string[],
  signal: AbortSignal,
  shell: IdentityShell,
): Promise<TrustedIdentity> {
  const checkAborted = () => { if (signal.aborted) throw new Error('cancelled') }
  // A shell that ignores the signal must not be able to hold the preflight open: each read races the abort.
  const read = (command: string) => new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(new Error('cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    shell(serial, command, { signal }).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
  checkAborted()
  const model = (await read('getprop ro.product.model')).trim()
  checkAborted()
  const hw = (await read('getprop ro.serialno')).trim()
  checkAborted()
  return deriveIdentity({
    hardwareId: hw || null,
    model,
    connection: isWirelessSerial(serial) ? 'wifi' : 'usb',
    otherHardwareIds,
  })
}

export interface RuntimeOptions {
  lookup: HelperLookup
  publish: MirrorDeps['publish']
  otherHardwareIds: () => readonly string[]
  availability: MirrorDeps['availability']
  timers?: MirrorTimers
  /** Development-only supervisor branch. Absent means the direct path, exactly as before. Never fed from the renderer. */
  devSupervisor?: DevSupervisorOptions
}

export function createMirrorDeps(opts: RuntimeOptions): MirrorDeps {
  const base: MirrorDeps = {
    spawn: (clientPath, args, env) => spawn(clientPath, args, { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }),
    resolveIdentity: (serial, signal) => readTrustedIdentity(serial, opts.otherHardwareIds(), signal, adbShell),
    availability: opts.availability,
    buildEnv: helper => buildHelperEnv(process.env, getAdbBinary(), helper.serverPath),
    now: () => Date.now(),
    newSessionId: () => `m_${randomBytes(9).toString('base64url')}`,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    isReady: isReadyLine,
    publish: opts.publish,
    timers: opts.timers ?? DEFAULT_TIMERS,
  }
  return opts.devSupervisor ? applyDevSupervisor(base, opts.devSupervisor) : base
}
