import fs from 'node:fs'
import path from 'node:path'
import type { HelperAvailability, HelperProcess, MirrorDeps } from './mirror-deps.ts'
import { createSupHelper } from './mirror-sup-helper.ts'
import type { SupPort } from './mirror-sup-helper.ts'
import { createNodeSupPort } from './mirror-sup-port.ts'

// Development-only branch that runs the pinned scrcpy helper behind the native dwsup supervisor. It is opt-in through
// two environment variables that only main-process code can supply, and a packaged build refuses it outright. Nothing
// here is wired into IPC; the direct path stays the default and is returned untouched when the flag is absent.

export const SUP_DEV_FLAG_ENV = 'DROIDWIRE_DEV_MIRROR_SUPERVISOR'
export const SUP_DEV_PATH_ENV = 'DROIDWIRE_DEV_MIRROR_SUPERVISOR_PATH'
/** Main-process-only opt-in for the interactive preview (mouse, keyboard, Back/Home/Recents). Meaningful only beside the supervisor flag. */
export const SUP_DEV_CONTROL_ENV = 'DROIDWIRE_DEV_MIRROR_CONTROL'

export interface SupFileStat { isFile: boolean; isSymlink: boolean; mode: number; uid: number; size: number }

export interface SupDevFs {
  /** null means missing; a throw is treated as invalid. */
  lstat(p: string): SupFileStat | null
  realpath(p: string): string
  readHead(p: string, bytes: number): Uint8Array | null
  currentUid(): number
  /** process.arch values: 'arm64' or 'x64'. */
  arch: string
}

export type SupDevDecision =
  | { mode: 'direct' }
  | { mode: 'supervisor'; supervisorPath: string; interactive: boolean }
  | { mode: 'refused'; reason: string }

export interface DevSupervisorOptions {
  packaged: boolean
  env: Record<string, string | undefined>
  fs?: SupDevFs
  port?: SupPort
}

const MIN_SIZE = 4096
const MAX_SIZE = 8 * 1024 * 1024
const CPU_ARM64 = 0x0100000c
const CPU_X64 = 0x01000007
const BAD_PATH = 'The development mirror supervisor path is not usable.'
const NOT_USABLE = 'The development mirror supervisor is not usable.'
const ARGS_NOT_ALLOWED = 'The mirror helper arguments are not allowed.'

const hasControl = (s: string): boolean => /[\u0000-\u001f\u007f]/.test(s)

export function validateSupervisorPath(p: unknown, fsx: SupDevFs): { ok: true; path: string } | { ok: false; reason: string } {
  const bad = { ok: false as const, reason: BAD_PATH }
  try {
    if (typeof p !== 'string' || p.length < 1 || p.length > 1024 || hasControl(p)) return bad
    if (!path.posix.isAbsolute(p) || p.endsWith('/') || path.posix.normalize(p) !== p) return bad
    if (path.posix.basename(p) !== 'dwsup') return bad
    const st = fsx.lstat(p)
    if (!st || !st.isFile || st.isSymlink) return bad
    if (fsx.realpath(p) !== p) return bad
    if ((st.mode & 0o100) === 0 || (st.mode & 0o022) !== 0) return bad
    if (st.uid !== fsx.currentUid()) return bad
    if (!(st.size >= MIN_SIZE && st.size <= MAX_SIZE)) return bad
    const head = fsx.readHead(p, 8)
    if (!head || head.length < 8) return bad
    if (head[0] !== 0xcf || head[1] !== 0xfa || head[2] !== 0xed || head[3] !== 0xfe) return bad
    const cpu = (head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24)) >>> 0
    const want = fsx.arch === 'arm64' ? CPU_ARM64 : fsx.arch === 'x64' ? CPU_X64 : null
    if (want === null || cpu !== want) return bad
    return { ok: true, path: p }
  } catch {
    return bad
  }
}

export function decideSupervisorMode(input: { packaged: boolean; env: Record<string, string | undefined>; fs: SupDevFs }): SupDevDecision {
  try {
    const flag = input.env[SUP_DEV_FLAG_ENV]
    if (input.packaged && flag !== undefined) {
      return { mode: 'refused', reason: 'The development mirror supervisor is not available in packaged builds.' }
    }
    if (flag === undefined) return { mode: 'direct' }
    if (flag !== '1') return { mode: 'refused', reason: 'The development mirror supervisor setting is not valid.' }
    const v = validateSupervisorPath(input.env[SUP_DEV_PATH_ENV], input.fs)
    if (!v.ok) return { mode: 'refused', reason: v.reason }
    const control = input.env[SUP_DEV_CONTROL_ENV]
    if (control !== undefined && control !== '1') return { mode: 'refused', reason: 'The development mirror control setting is not valid.' }
    return { mode: 'supervisor', supervisorPath: v.path, interactive: control === '1' }
  } catch {
    return { mode: 'refused', reason: NOT_USABLE }
  }
}

const VALUE_FLAGS: Array<{ prefix: string; ok: (v: string) => boolean }> = [
  { prefix: '--serial=', ok: v => v.length >= 1 && v.length <= 200 && !hasControl(v) },
  { prefix: '--window-title=', ok: v => v.length <= 80 && /^[\x20-\x7e]*$/.test(v) },
  { prefix: '--max-size=', ok: v => /^\d{1,9}$/.test(v) },
  { prefix: '--video-bit-rate=', ok: v => /^\d{1,9}[KkMm]?$/.test(v) },
  { prefix: '--max-fps=', ok: v => /^\d{1,4}$/.test(v) },
]
const BARE_FLAGS = ['--no-audio', '--no-clipboard-autosync', '--print-fps', '--no-control'] as const
const FORCED = ['--no-control', '--no-audio', '--no-clipboard-autosync', '--print-fps'] as const

/**
 * Flags the wrapper itself adds in interactive mode. They are never accepted from the caller: the input channels are pinned to
 * the SDK injection path (no UHID/AOA devices, no gamepad), so a changed scrcpy default cannot widen what is injected.
 */
const INTERACTIVE_FORCED = ['--no-audio', '--no-clipboard-autosync', '--print-fps', '--keyboard=sdk', '--mouse=sdk', '--gamepad=disabled'] as const

/**
 * Allowlist of exactly what buildMirrorArgs emits plus --no-control. Anything else is refused rather than honored or
 * dropped, so an unsafe request (recording, audio, clipboard, input control) can never reach the helper. The four
 * view-only flags are always present exactly once in the result.
 */
export function forceViewOnlyArgs(args: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const a of args) {
    if (typeof a !== 'string') throw new Error(ARGS_NOT_ALLOWED)
    const bare = (BARE_FLAGS as readonly string[]).includes(a) ? a : null
    const valued = bare ? null : VALUE_FLAGS.find(f => a.startsWith(f.prefix) && f.ok(a.slice(f.prefix.length)))
    const key = bare ?? valued?.prefix ?? null
    if (key === null || seen.has(key)) throw new Error(ARGS_NOT_ALLOWED)
    seen.add(key)
    out.push(a)
  }
  if (!seen.has('--serial=')) throw new Error(ARGS_NOT_ALLOWED)
  for (const f of FORCED) if (!seen.has(f)) out.push(f)
  return out
}

/**
 * Same allowlist as forceViewOnlyArgs, but without --no-control: scrcpy's native control channel stays on, and the
 * wrapper pins audio off, clipboard autosync off and the SDK keyboard/mouse path. --no-control from the caller is
 * refused (contradictory), and so is every flag outside the allowlist (record, audio, otg, hid modes, push-target...).
 */
export function interactiveArgs(args: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const a of args) {
    if (typeof a !== 'string' || a === '--no-control') throw new Error(ARGS_NOT_ALLOWED)
    const bare = (BARE_FLAGS as readonly string[]).includes(a) ? a : null
    const valued = bare ? null : VALUE_FLAGS.find(f => a.startsWith(f.prefix) && f.ok(a.slice(f.prefix.length)))
    const key = bare ?? valued?.prefix ?? null
    if (key === null || seen.has(key)) throw new Error(ARGS_NOT_ALLOWED)
    seen.add(key)
    out.push(a)
  }
  if (!seen.has('--serial=')) throw new Error(ARGS_NOT_ALLOWED)
  for (const f of INTERACTIVE_FORCED) if (!seen.has(f)) out.push(f)
  return out
}

export function withSupervisor(base: MirrorDeps, o: { supervisorPath: string; port: SupPort; fs: SupDevFs; interactive?: boolean }): MirrorDeps {
  const usable = (): boolean => validateSupervisorPath(o.supervisorPath, o.fs).ok
  return {
    ...base,
    availability(): HelperAvailability {
      const a = base.availability()
      if (!a.ok) return a
      return usable() ? a : { ok: false, code: 'HELPER_MISSING', reason: NOT_USABLE }
    },
    spawn(clientPath, args, env): HelperProcess {
      if (!usable()) throw new Error(NOT_USABLE)
      const helperArgs = o.interactive === true ? interactiveArgs(args) : forceViewOnlyArgs(args)
      const { stopGraceMs, termGraceMs, killWaitMs } = base.timers
      return createSupHelper({
        port: o.port, supervisorPath: o.supervisorPath, helperPath: clientPath, helperArgs, env,
        timers: { stopGraceMs, termGraceMs, killWaitMs }, groupBeforeReap: false,
      })
    },
  }
}

export function applyDevSupervisor(base: MirrorDeps, o: DevSupervisorOptions): MirrorDeps {
  const fsx = o.fs ?? nodeSupDevFs()
  const decision = decideSupervisorMode({ packaged: o.packaged, env: o.env, fs: fsx })
  if (decision.mode === 'direct') return base
  if (decision.mode === 'refused') {
    const reason = decision.reason
    return {
      ...base,
      availability: (): HelperAvailability => ({ ok: false, code: 'HELPER_MISSING', reason }),
      spawn: (): HelperProcess => { throw new Error(reason) },
    }
  }
  return withSupervisor(base, { supervisorPath: decision.supervisorPath, port: o.port ?? createNodeSupPort(), fs: fsx, interactive: decision.interactive })
}

export function nodeSupDevFs(): SupDevFs {
  return {
    lstat(p) {
      try {
        const s = fs.lstatSync(p)
        return { isFile: s.isFile(), isSymlink: s.isSymbolicLink(), mode: s.mode, uid: s.uid, size: s.size }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },
    realpath: p => fs.realpathSync(p),
    readHead(p, bytes) {
      const fd = fs.openSync(p, 'r')
      try {
        const buf = Buffer.alloc(bytes)
        const n = fs.readSync(fd, buf, 0, bytes, 0)
        return buf.subarray(0, n)
      } finally { fs.closeSync(fd) }
    },
    currentUid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
    arch: process.arch,
  }
}
