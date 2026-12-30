import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SupDevFs } from './mirror-sup-dev.ts'
import { nodeSupDevFs } from './mirror-sup-dev.ts'

// The one dwwin build the companion accepts (native/mirror-win, built by native/mirror-win/build.sh). A helper is usable
// only when it is a regular, non-symlink, owner-executable, non-group/world-writable arm64 Mach-O file at an absolute
// normalised path called "dwwin" AND its SHA-256 equals the pin. Development only: a packaged build never resolves it.
// The hash depends on the Swift toolchain; the recorded one is below. Three further clean builds in separate output
// directories reproduced it (wave 54; again for the version 2 helper in wave 59), so a different hash means a different source or toolchain, not noise.

export const WINHELPER_PIN = {
  sha256: '5461daf5909012fbf91655d578364d6638f51b7cbb48374a3c2f7303e53d7170',
  toolchain: 'Apple Swift 6.3.3 (swiftlang-6.3.3.1.3), Xcode 26.6 (17F113), macOS 27.0.1, arm64, deployment target 12.0',
} as const

/** Main-process-only opt-in for the companion bar. Meaningful only beside the supervisor and control flags. */
export const COMPANION_FLAG_ENV = 'DROIDWIRE_DEV_MIRROR_COMPANION'
export const COMPANION_PATH_ENV = 'DROIDWIRE_DEV_MIRROR_COMPANION_PATH'

export interface WinHelperFs extends SupDevFs {
  sha256(p: string): string
}

export type WinHelperDecision =
  | { mode: 'off' }
  | { mode: 'on'; helperPath: string }
  | { mode: 'refused'; reason: string }

const BAD = 'The companion bar helper is not usable.'
const hasControl = (s: string): boolean => /[\u0000-\u001f\u007f]/.test(s)

export function validateWinHelperPath(p: unknown, fsx: WinHelperFs): { ok: true; path: string } | { ok: false; reason: string } {
  const bad = { ok: false as const, reason: BAD }
  try {
    if (typeof p !== 'string' || p.length < 1 || p.length > 1024 || hasControl(p)) return bad
    if (!path.posix.isAbsolute(p) || p.endsWith('/') || path.posix.normalize(p) !== p) return bad
    if (path.posix.basename(p) !== 'dwwin') return bad
    const st = fsx.lstat(p)
    if (!st || !st.isFile || st.isSymlink) return bad
    if (fsx.realpath(p) !== p) return bad
    if ((st.mode & 0o100) === 0 || (st.mode & 0o022) !== 0) return bad
    if (st.uid !== fsx.currentUid()) return bad
    if (!(st.size >= 4096 && st.size <= 4 * 1024 * 1024)) return bad
    const head = fsx.readHead(p, 8)
    if (!head || head.length < 8 || head[0] !== 0xcf || head[1] !== 0xfa || head[2] !== 0xed || head[3] !== 0xfe) return bad
    const cpu = (head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24)) >>> 0
    if (fsx.arch !== 'arm64' || cpu !== 0x0100000c) return bad
    if (fsx.sha256(p) !== WINHELPER_PIN.sha256) return { ok: false, reason: 'The companion bar helper does not match the pinned build.' }
    return { ok: true, path: p }
  } catch {
    return bad
  }
}

/** Decides whether the companion may run. `interactive` must already be true (supervisor plus control flags). */
export function decideCompanion(input: { packaged: boolean; interactive: boolean; env: Record<string, string | undefined>; fs: WinHelperFs }): WinHelperDecision {
  try {
    const flag = input.env[COMPANION_FLAG_ENV]
    if (flag === undefined) return { mode: 'off' }
    if (input.packaged) return { mode: 'refused', reason: 'The companion bar is not available in packaged builds.' }
    if (flag !== '1') return { mode: 'refused', reason: 'The companion bar setting is not valid.' }
    if (!input.interactive) return { mode: 'refused', reason: 'The companion bar needs the interactive mirror preview.' }
    const v = validateWinHelperPath(input.env[COMPANION_PATH_ENV], input.fs)
    return v.ok ? { mode: 'on', helperPath: v.path } : { mode: 'refused', reason: v.reason }
  } catch {
    return { mode: 'refused', reason: BAD }
  }
}

export function nodeWinHelperFs(): WinHelperFs {
  return {
    ...nodeSupDevFs(),
    sha256: p => createHash('sha256').update(fs.readFileSync(p)).digest('hex'),
  }
}
