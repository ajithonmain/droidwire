import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPANION_FLAG_ENV, COMPANION_PATH_ENV, WINHELPER_PIN, decideCompanion, validateWinHelperPath } from '../src/main/lib/mirror-win-pin.ts'
import type { WinHelperFs } from '../src/main/lib/mirror-win-pin.ts'

const P = '/repo/native/.out/mirror-win/dwwin'
const MACHO_ARM64 = Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01)
function fakeFs(over: Partial<WinHelperFs> = {}): WinHelperFs {
  return {
    lstat: () => ({ isFile: true, isSymlink: false, mode: 0o755, uid: 501, size: 60000 }),
    realpath: p => p,
    readHead: () => MACHO_ARM64,
    currentUid: () => 501,
    arch: 'arm64',
    sha256: () => WINHELPER_PIN.sha256,
    ...over,
  }
}
const ok = (p: unknown, f: WinHelperFs = fakeFs()): boolean => validateWinHelperPath(p, f).ok

test('the pin is the post-QA reproducible build hash', () => {
  assert.match(WINHELPER_PIN.sha256, /^[0-9a-f]{64}$/)
  assert.equal(WINHELPER_PIN.sha256, '5461daf5909012fbf91655d578364d6638f51b7cbb48374a3c2f7303e53d7170')
})

test('accepts the pinned file and rejects a hash mismatch with a distinct reason', () => {
  assert.equal(ok(P), true)
  const r = validateWinHelperPath(P, fakeFs({ sha256: () => 'a'.repeat(64) }))
  assert.equal(r.ok, false)
  assert.match(r.ok ? '' : r.reason, /pinned build/)
})

test('rejects bad paths, names, symlinks, permissions, owners, sizes, formats and architectures', () => {
  for (const p of [undefined, '', 'dwwin', 'rel/dwwin', '/a/../b/dwwin', '/a//dwwin', '/a/dwwin/', '/a/other', '/a/dwwin\n', 'x'.repeat(2000)]) assert.equal(ok(p), false, String(p))
  const st = { isFile: true, isSymlink: false, mode: 0o755, uid: 501, size: 60000 }
  assert.equal(ok(P, fakeFs({ lstat: () => null })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, isSymlink: true }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, isFile: false }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, mode: 0o644 }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, mode: 0o775 }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, mode: 0o757 }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, uid: 0 }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, size: 100 }) })), false)
  assert.equal(ok(P, fakeFs({ lstat: () => ({ ...st, size: 99_000_000 }) })), false)
  assert.equal(ok(P, fakeFs({ realpath: () => '/elsewhere/dwwin' })), false)
  assert.equal(ok(P, fakeFs({ readHead: () => Uint8Array.of(0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0) })), false)
  assert.equal(ok(P, fakeFs({ readHead: () => Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, 0x07, 0, 0, 0x01) })), false)
  assert.equal(ok(P, fakeFs({ arch: 'x64' })), false)
  assert.equal(ok(P, fakeFs({ sha256: () => { throw new Error('read failed') } })), false)
})

test('decideCompanion: off without the flag, refused when packaged or malformed or not interactive or unusable', () => {
  const env = (e: Record<string, string>): Record<string, string | undefined> => e
  const base = { packaged: false, interactive: true, fs: fakeFs() }
  assert.deepEqual(decideCompanion({ ...base, env: env({}) }), { mode: 'off' })
  assert.deepEqual(decideCompanion({ ...base, packaged: true, env: env({}) }), { mode: 'off' })
  assert.equal(decideCompanion({ ...base, packaged: true, env: env({ [COMPANION_FLAG_ENV]: '1', [COMPANION_PATH_ENV]: P }) }).mode, 'refused')
  assert.equal(decideCompanion({ ...base, env: env({ [COMPANION_FLAG_ENV]: 'true', [COMPANION_PATH_ENV]: P }) }).mode, 'refused')
  assert.equal(decideCompanion({ ...base, interactive: false, env: env({ [COMPANION_FLAG_ENV]: '1', [COMPANION_PATH_ENV]: P }) }).mode, 'refused')
  assert.equal(decideCompanion({ ...base, env: env({ [COMPANION_FLAG_ENV]: '1' }) }).mode, 'refused')
  assert.equal(decideCompanion({ ...base, fs: fakeFs({ sha256: () => 'b'.repeat(64) }), env: env({ [COMPANION_FLAG_ENV]: '1', [COMPANION_PATH_ENV]: P }) }).mode, 'refused')
  assert.deepEqual(decideCompanion({ ...base, env: env({ [COMPANION_FLAG_ENV]: '1', [COMPANION_PATH_ENV]: P }) }), { mode: 'on', helperPath: P })
})
