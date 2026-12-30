// Wave 18: development-only supervisor branch.
// Written before the implementation exists. No real adb, no real process, no real dwsup, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SUP_DEV_FLAG_ENV,
  SUP_DEV_PATH_ENV,
  applyDevSupervisor,
  decideSupervisorMode,
  forceViewOnlyArgs,
  validateSupervisorPath,
  withSupervisor,
} from '../src/main/lib/mirror-sup-dev.ts'
import type { SupDevFs } from '../src/main/lib/mirror-sup-dev.ts'
import { createMirrorDeps } from '../src/main/lib/mirror-runtime.ts'
import { buildMirrorArgs } from '../src/main/lib/mirror-args.ts'
import type { HelperAvailability, MirrorDeps } from '../src/main/lib/mirror-deps.ts'
import { FakePort, T, enc } from './fixtures/mirror-sup-fakes.ts'
import {
  BASE_HELPER, FakeDevFs, GOOD_PATH, MACHO_ARM64, MACHO_X64, SECRET, machoHead, recordingBase, validFs,
} from './fixtures/mirror-sup-dev-fakes.ts'
import type { FsMethod } from './fixtures/mirror-sup-dev-fakes.ts'
import { DEFAULT_OPTIONS, SERIAL, flush } from './mirror-harness.ts'

const FLAG = SUP_DEV_FLAG_ENV
const PATHVAR = SUP_DEV_PATH_ENV
const FIXED_ARGS_MESSAGE = 'The mirror helper arguments are not allowed.'

function reasonOf(r: { ok: true; path: string } | { ok: false; reason: string }): string {
  assert.equal(r.ok, false, 'expected a refusal')
  return r.ok ? '' : r.reason
}

function assertNoEcho(text: string, ...needles: string[]): void {
  assert.equal(typeof text, 'string')
  assert.ok(text.length > 0, 'a reason is never empty')
  assert.ok(!/[\r\n\0]/.test(text), 'a reason is a single clean line')
  for (const n of [SECRET, ...needles]) assert.ok(!text.includes(n), `reason must not contain ${JSON.stringify(n)}: ${text}`)
}

// ---------------------------------------------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------------------------------------------

test('env variable names are exactly the specified strings', () => {
  assert.equal(SUP_DEV_FLAG_ENV, 'DROIDWIRE_DEV_MIRROR_SUPERVISOR')
  assert.equal(SUP_DEV_PATH_ENV, 'DROIDWIRE_DEV_MIRROR_SUPERVISOR_PATH')
})

// ---------------------------------------------------------------------------------------------------------------
// validateSupervisorPath
// ---------------------------------------------------------------------------------------------------------------

test('a fully valid supervisor path is accepted and echoed back unchanged', () => {
  const fs = validFs()
  const r = validateSupervisorPath(GOOD_PATH, fs)
  assert.deepEqual(r, { ok: true, path: GOOD_PATH })
})

test('validation asks readHead for exactly the first 8 bytes', () => {
  const fs = validFs()
  validateSupervisorPath(GOOD_PATH, fs)
  assert.deepEqual(fs.headRequests, [8])
})

test('validation does not modify the fs fixtures (read only)', () => {
  const fs = validFs()
  const before = JSON.stringify([...fs.stats.entries()])
  validateSupervisorPath(GOOD_PATH, fs)
  assert.equal(JSON.stringify([...fs.stats.entries()]), before)
})

interface PathCase { name: string; path: unknown; setup?: (fs: FakeDevFs, p: string) => void }

function longPath(total: number): string {
  const tail = '/dwsup'
  return '/' + 'a'.repeat(total - 1 - tail.length) + tail
}

const BAD_PATHS: PathCase[] = [
  { name: 'undefined', path: undefined },
  { name: 'null', path: null },
  { name: 'number', path: 12345 },
  { name: 'object with a secret toString', path: { toString: () => GOOD_PATH } },
  { name: 'array holding a good path', path: [GOOD_PATH] },
  { name: 'String object', path: new String(GOOD_PATH) },
  { name: 'empty string', path: '' },
  { name: 'relative path', path: `${SECRET}/build/dwsup` },
  { name: 'dot-relative path', path: `./${SECRET}/dwsup` },
  { name: 'dot dot segment', path: `/opt/${SECRET}/../dwsup` },
  { name: 'leading dot dot', path: `/../${SECRET}/dwsup` },
  { name: 'single dot segment', path: `/opt/./${SECRET}/dwsup` },
  { name: 'double slash in the middle', path: `/opt//${SECRET}/dwsup` },
  { name: 'double slash at the start', path: `//opt/${SECRET}/dwsup` },
  { name: 'trailing slash', path: `/opt/${SECRET}/dwsup/` },
  { name: 'NUL byte', path: `/opt/${SECRET}/dw\0sup` },
  { name: 'trailing NUL', path: `/opt/${SECRET}/dwsup\0` },
  { name: 'newline', path: `/opt/${SECRET}/dwsup\n` },
  { name: 'carriage return', path: `/opt/${SECRET}\r/dwsup` },
  { name: 'tab', path: `/opt/${SECRET}\t/dwsup` },
  { name: 'escape control character', path: `/opt/${SECRET}\u001b[0m/dwsup` },
  { name: 'DEL control character', path: `/opt/${SECRET}\u007f/dwsup` },
  { name: 'length 1025', path: longPath(1025) },
  { name: 'wrong basename suffix', path: `/opt/${SECRET}/dwsup2` },
  { name: 'wrong basename prefix', path: `/opt/${SECRET}/xdwsup` },
  { name: 'wrong basename case', path: `/opt/${SECRET}/DWSUP` },
  { name: 'wrong basename extension', path: `/opt/${SECRET}/dwsup.bin` },
  { name: 'basename is a different tool', path: `/opt/${SECRET}/scrcpy` },
  { name: 'root only', path: '/' },
  { name: 'missing file', path: GOOD_PATH, setup: (fs, p) => fs.remove(p) },
  { name: 'symlink', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { isSymlink: true }) },
  { name: 'symlink that also reports isFile false', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { isFile: false, isSymlink: true }) },
  { name: 'directory', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { isFile: false }) },
  { name: 'symlinked parent (realpath differs)', path: GOOD_PATH, setup: (fs, p) => fs.reals.set(p, `/elsewhere/${SECRET}/dwsup`) },
  { name: 'realpath differs only by case', path: GOOD_PATH, setup: (fs, p) => fs.reals.set(p, p.toUpperCase()) },
  { name: 'no owner execute bit', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o644 }) },
  { name: 'only group execute bit', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o655 }) },
  { name: 'group writable', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o775 }) },
  { name: 'world writable', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o757 }) },
  { name: 'group and world writable with type bits', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o100777 }) },
  { name: 'group writable only', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o720 }) },
  { name: 'world writable only', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { mode: 0o702 }) },
  { name: 'owned by root while running as a user', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { uid: 0 }) },
  { name: 'owned by another user', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { uid: 31337 }) },
  { name: 'size 0', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { size: 0 }) },
  { name: 'size 4095', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { size: 4095 }) },
  { name: 'size one byte over 8 MiB', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { size: 8 * 1024 * 1024 + 1 }) },
  { name: 'size far too large', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { size: 987654321 }) },
  { name: 'negative size', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { size: -1 }) },
  { name: 'NaN size', path: GOOD_PATH, setup: (fs, p) => fs.install(p, { size: Number.NaN }) },
  { name: 'readHead returns null', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, null) },
  { name: 'head shorter than 8 bytes', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, machoHead(MACHO_ARM64).subarray(0, 7)) },
  { name: 'empty head', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, new Uint8Array(0)) },
  { name: 'shell script header', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, enc('#!/bin/sh\n')) },
  { name: 'fat universal header', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, Uint8Array.of(0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2)) },
  { name: 'fat universal header little endian spelling', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, Uint8Array.of(0xbe, 0xba, 0xfe, 0xca, 0, 0, 0, 2)) },
  { name: '32-bit little endian Mach-O', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, Uint8Array.of(0xce, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 0)) },
  { name: '64-bit big endian Mach-O', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, Uint8Array.of(0xfe, 0xed, 0xfa, 0xcf, 0x01, 0, 0, 0x0c)) },
  { name: 'ELF header', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, Uint8Array.of(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0)) },
  { name: 'x64 binary on an arm64 host', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, machoHead(MACHO_X64)) },
  { name: 'arm64 binary on an x64 host', path: GOOD_PATH, setup: (fs, p) => { fs.arch = 'x64'; fs.install(p, {}, machoHead(MACHO_ARM64)) } },
  { name: '32-bit arm cputype', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, machoHead(0x0000000c)) },
  { name: 'unknown cputype', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, machoHead(0x0100000d)) },
  { name: 'cputype big endian spelling of arm64', path: GOOD_PATH, setup: (fs, p) => fs.install(p, {}, Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, 0x01, 0, 0, 0x0c)) },
  { name: 'host arch ia32', path: GOOD_PATH, setup: (fs, p) => { fs.arch = 'ia32'; fs.install(p, {}, machoHead(MACHO_X64)) } },
  { name: 'host arch arm', path: GOOD_PATH, setup: (fs, p) => { fs.arch = 'arm'; fs.install(p, {}, machoHead(MACHO_ARM64)) } },
  { name: 'host arch empty', path: GOOD_PATH, setup: (fs, p) => { fs.arch = ''; fs.install(p, {}, machoHead(MACHO_ARM64)) } },
  { name: 'host arch uppercase ARM64', path: GOOD_PATH, setup: (fs, p) => { fs.arch = 'ARM64'; fs.install(p, {}, machoHead(MACHO_ARM64)) } },
]

for (const c of BAD_PATHS) {
  test(`validateSupervisorPath refuses: ${c.name}`, () => {
    const fs = validFs()
    if (typeof c.path === 'string') c.setup?.(fs, c.path)
    const r = validateSupervisorPath(c.path, fs)
    const reason = reasonOf(r)
    assertNoEcho(reason, '31337', '987654321', '4095')
    // A pure input-shape refusal must not even consult the filesystem.
  })
}

test('input shape refusals do not touch the filesystem at all', () => {
  const shapeOnly = BAD_PATHS.filter((c) => c.setup === undefined)
  for (const c of shapeOnly) {
    const fs = validFs()
    validateSupervisorPath(c.path, fs)
    assert.deepEqual(fs.calls, [], `no fs call for ${c.name}`)
  }
})

test('boundary values are accepted: length 1024, size 4096, size 8 MiB, mode with type bits, owner-only modes', () => {
  const long = longPath(1024)
  assert.equal(long.length, 1024)
  assert.equal(validateSupervisorPath(long, validFs(long)).ok, true)
  assert.equal(validateSupervisorPath(GOOD_PATH, validFs().install(GOOD_PATH, { size: 4096 })).ok, true)
  assert.equal(validateSupervisorPath(GOOD_PATH, validFs().install(GOOD_PATH, { size: 8 * 1024 * 1024 })).ok, true)
  for (const mode of [0o100755, 0o755, 0o750, 0o700, 0o555, 0o100500, 0o751, 0o754, 0o705]) {
    assert.equal(validateSupervisorPath(GOOD_PATH, validFs().install(GOOD_PATH, { mode })).ok, true, `mode ${mode.toString(8)}`)
  }
})

test('x64 host with an x64 Mach-O is accepted; arm64 host with an arm64 Mach-O is accepted', () => {
  const x = new FakeDevFs()
  x.arch = 'x64'
  x.install(GOOD_PATH)
  assert.deepEqual(validateSupervisorPath(GOOD_PATH, x), { ok: true, path: GOOD_PATH })
  const a = new FakeDevFs()
  a.install(GOOD_PATH)
  assert.deepEqual(validateSupervisorPath(GOOD_PATH, a), { ok: true, path: GOOD_PATH })
})

test('a head longer than 8 bytes is not a reason to refuse', () => {
  const head = new Uint8Array(32)
  head.set(machoHead(MACHO_ARM64))
  assert.equal(validateSupervisorPath(GOOD_PATH, validFs().install(GOOD_PATH, {}, head)).ok, true)
})

test('a different uid on the file than the current user is refused, and the current uid is what is compared', () => {
  const fs = validFs().install(GOOD_PATH, { uid: 0 })
  fs.uid = 0
  assert.equal(validateSupervisorPath(GOOD_PATH, fs).ok, true)
})

const FS_METHODS: FsMethod[] = ['lstat', 'realpath', 'readHead', 'currentUid']
const THROWN_VALUES: { name: string; value: unknown }[] = [
  { name: 'an Error carrying the secret', value: new Error(`boom ${SECRET}`) },
  { name: 'a string carrying the secret', value: `string ${SECRET}` },
  { name: 'an object carrying the secret', value: { path: GOOD_PATH, secret: SECRET } },
  { name: 'undefined', value: undefined },
]

for (const method of FS_METHODS) {
  for (const t of THROWN_VALUES) {
    test(`a throwing fs.${method} (${t.name}) never throws out of validateSupervisorPath`, () => {
      const fs = validFs()
      fs.throwOn.add(method)
      fs.thrown = t.value
      let r: ReturnType<typeof validateSupervisorPath> | undefined
      assert.doesNotThrow(() => { r = validateSupervisorPath(GOOD_PATH, fs) })
      assert.ok(r)
      assertNoEcho(reasonOf(r))
    })
  }
}

test('reasons are fixed strings: the same failure with different input yields the same reason', () => {
  const a = reasonOf(validateSupervisorPath('/opt/AAA-one/dwsupx', validFs()))
  const b = reasonOf(validateSupervisorPath('/srv/BBB-two/dwsupy', validFs()))
  assert.equal(a, b)
  const u1 = validFs().install(GOOD_PATH, { uid: 31337 })
  const u2 = validFs().install(GOOD_PATH, { uid: 424242 })
  assert.equal(reasonOf(validateSupervisorPath(GOOD_PATH, u1)), reasonOf(validateSupervisorPath(GOOD_PATH, u2)))
  const s1 = validFs().install(GOOD_PATH, { size: 17 })
  const s2 = validFs().install(GOOD_PATH, { size: 9_999_999_999 })
  assert.equal(reasonOf(validateSupervisorPath(GOOD_PATH, s1)), reasonOf(validateSupervisorPath(GOOD_PATH, s2)))
})

test('reasons never contain stat values, mode digits or the head bytes', () => {
  const fs = validFs().install(GOOD_PATH, { uid: 31337, size: 987654321, mode: 0o100777 })
  const reason = reasonOf(validateSupervisorPath(GOOD_PATH, fs))
  assertNoEcho(reason, '31337', '987654321', '777', '33279', 'cffaedfe')
})

test('validation is pure: the same input twice gives the same answer and does not accumulate state', () => {
  const fs = validFs()
  const r1 = validateSupervisorPath(GOOD_PATH, fs)
  const r2 = validateSupervisorPath(GOOD_PATH, fs)
  assert.deepEqual(r1, r2)
  fs.remove()
  assert.equal(validateSupervisorPath(GOOD_PATH, fs).ok, false)
  fs.install()
  assert.equal(validateSupervisorPath(GOOD_PATH, fs).ok, true)
})

// ---------------------------------------------------------------------------------------------------------------
// decideSupervisorMode
// ---------------------------------------------------------------------------------------------------------------

type Env = Record<string, string | undefined>

test('flag unset: direct, whatever the path variable holds, and the filesystem is never consulted', () => {
  for (const env of [{}, { [PATHVAR]: GOOD_PATH }, { [PATHVAR]: 'garbage' }, { [PATHVAR]: '' }, { [FLAG]: undefined, [PATHVAR]: GOOD_PATH }] as Env[]) {
    const fs = validFs()
    assert.deepEqual(decideSupervisorMode({ packaged: false, env, fs }), { mode: 'direct' })
    assert.deepEqual(fs.calls, [])
  }
})

test('packaged with the flag unset is direct (the path variable stays ignored)', () => {
  const fs = validFs()
  assert.deepEqual(decideSupervisorMode({ packaged: true, env: { [PATHVAR]: GOOD_PATH }, fs }), { mode: 'direct' })
  assert.deepEqual(fs.calls, [])
})

const FLAG_VALUES = ['0', '', 'true', 'TRUE', 'false', 'yes', 'on', ' 1', '1 ', '01', '1\n', '1\0', '11', '2', '-1', 'one', '１']

for (const value of FLAG_VALUES) {
  test(`malformed flag value ${JSON.stringify(value)} is refused (fail closed) even with a valid path, and fs is not consulted`, () => {
    const fs = validFs()
    const d = decideSupervisorMode({ packaged: false, env: { [FLAG]: value, [PATHVAR]: GOOD_PATH }, fs })
    assert.equal(d.mode, 'refused')
    if (d.mode === 'refused') assertNoEcho(d.reason, JSON.stringify(value).slice(1, -1) || 'nonexistent-needle')
    assert.deepEqual(fs.calls, [])
  })
}

for (const value of ['1', ...FLAG_VALUES]) {
  test(`packaged build refuses flag value ${JSON.stringify(value)}, with a valid path, and never returns supervisor`, () => {
    const fs = validFs()
    const d = decideSupervisorMode({ packaged: true, env: { [FLAG]: value, [PATHVAR]: GOOD_PATH }, fs })
    assert.equal(d.mode, 'refused')
    if (d.mode === 'refused') {
      assert.match(d.reason, /packaged/i)
      assertNoEcho(d.reason)
    }
    assert.deepEqual(fs.calls, [], 'a packaged refusal needs no filesystem access')
  })
}

test('packaged refusal also applies when the path variable is absent or invalid', () => {
  for (const env of [{ [FLAG]: '1' }, { [FLAG]: '1', [PATHVAR]: 'relative/dwsup' }, { [FLAG]: '0' }] as Env[]) {
    const d = decideSupervisorMode({ packaged: true, env, fs: validFs() })
    assert.equal(d.mode, 'refused')
    if (d.mode === 'refused') assert.match(d.reason, /packaged/i)
  }
})

test('flag 1 without a path variable is refused; so is an undefined or empty path value', () => {
  for (const env of [{ [FLAG]: '1' }, { [FLAG]: '1', [PATHVAR]: undefined }, { [FLAG]: '1', [PATHVAR]: '' }] as Env[]) {
    const fs = validFs()
    const d = decideSupervisorMode({ packaged: false, env, fs })
    assert.equal(d.mode, 'refused')
    if (d.mode === 'refused') assertNoEcho(d.reason)
  }
})

test('flag 1 with a valid path selects supervisor mode with the validated path', () => {
  const fs = validFs()
  const d = decideSupervisorMode({ packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs })
  assert.deepEqual(d, { mode: 'supervisor', supervisorPath: GOOD_PATH, interactive: false })
})

test('flag 1 with an invalid path is refused and the reason does not echo the path', () => {
  for (const c of BAD_PATHS) {
    if (typeof c.path !== 'string') continue
    const fs = validFs()
    c.setup?.(fs, c.path)
    const d = decideSupervisorMode({ packaged: false, env: { [FLAG]: '1', [PATHVAR]: c.path }, fs })
    assert.equal(d.mode, 'refused', c.name)
    if (d.mode === 'refused') assertNoEcho(d.reason, '31337', '987654321')
  }
})

test('decideSupervisorMode never throws, even when every fs method throws', () => {
  for (const method of FS_METHODS) {
    const fs = validFs()
    fs.throwOn.add(method)
    let d: ReturnType<typeof decideSupervisorMode> | undefined
    assert.doesNotThrow(() => { d = decideSupervisorMode({ packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs }) })
    assert.equal(d?.mode, 'refused', method)
    if (d?.mode === 'refused') assertNoEcho(d.reason)
  }
})

test('decideSupervisorMode does not mutate the env object (frozen env works)', () => {
  const env = Object.freeze({ [FLAG]: '1', [PATHVAR]: GOOD_PATH }) as Env
  assert.equal(decideSupervisorMode({ packaged: false, env, fs: validFs() }).mode, 'supervisor')
  assert.deepEqual(env, { [FLAG]: '1', [PATHVAR]: GOOD_PATH })
})

test('only the two named variables matter: look-alike names are ignored', () => {
  const fs = validFs()
  const env: Env = { DROIDWIRE_MIRROR_SUPERVISOR: '1', droidwire_dev_mirror_supervisor: '1', DROIDWIRE_DEV_MIRROR_SUPERVISOR_PATH: GOOD_PATH }
  assert.deepEqual(decideSupervisorMode({ packaged: false, env, fs }), { mode: 'direct' })
})

test('refusal reasons are fixed strings per cause', () => {
  const a = decideSupervisorMode({ packaged: false, env: { [FLAG]: 'xx-one' }, fs: validFs() })
  const b = decideSupervisorMode({ packaged: false, env: { [FLAG]: 'yy-two' }, fs: validFs() })
  assert.deepEqual(a, b)
  const c = decideSupervisorMode({ packaged: true, env: { [FLAG]: 'xx-one' }, fs: validFs() })
  const d = decideSupervisorMode({ packaged: true, env: { [FLAG]: '1' }, fs: validFs() })
  assert.deepEqual(c, d)
})

// ---------------------------------------------------------------------------------------------------------------
// forceViewOnlyArgs
// ---------------------------------------------------------------------------------------------------------------

const FORCED_TAIL = ['--no-control', '--no-audio', '--no-clipboard-autosync', '--print-fps']

test('minimal input gets the four forced flags appended in the specified order', () => {
  assert.deepEqual(forceViewOnlyArgs(['--serial=A']), ['--serial=A', ...FORCED_TAIL])
})

test('the manager argv for every quality is accepted and only --no-control is added at the end', () => {
  for (const quality of ['low', 'balanced', 'high'] as const) {
    const argv = buildMirrorArgs(SERIAL, 'Pixel Test', 's1', { ...DEFAULT_OPTIONS, quality })
    assert.deepEqual(forceViewOnlyArgs(argv), [...argv, '--no-control'])
  }
})

test('input order of allowed args is preserved, absent forced flags follow in fixed order', () => {
  const input = ['--max-fps=30', '--print-fps', '--serial=A', '--no-audio', '--max-size=1600']
  assert.deepEqual(forceViewOnlyArgs(input), [
    '--max-fps=30', '--print-fps', '--serial=A', '--no-audio', '--max-size=1600', '--no-control', '--no-clipboard-autosync',
  ])
})

test('each forced flag is present exactly once whether or not the input had it', () => {
  const subsets: string[][] = [[], ['--no-control'], ['--no-audio'], ['--no-clipboard-autosync'], ['--print-fps'], FORCED_TAIL, [...FORCED_TAIL].reverse()]
  for (const subset of subsets) {
    const out = forceViewOnlyArgs(['--serial=A', ...subset])
    for (const flag of FORCED_TAIL) assert.equal(out.filter((a) => a === flag).length, 1, `${flag} with ${subset.join(',')}`)
    assert.equal(out.length, 1 + 4)
    assert.equal(out[0], '--serial=A')
  }
})

test('every allowed option with a valid value is accepted', () => {
  const ok = [
    '--serial=A', '--serial=' + 'x'.repeat(200), '--serial=192.168.1.5:5555', '--serial=emulator-5554', '--serial=has space',
    '--serial=with=equals', '--serial=ünïcode',
    '--window-title=Droidwire - Pixel 1a2b', '--window-title=' + 'T'.repeat(80), '--window-title= ~',
    '--max-size=1600', '--max-size=0', '--max-size=1920',
    '--video-bit-rate=6M', '--video-bit-rate=800K', '--video-bit-rate=800k', '--video-bit-rate=6m', '--video-bit-rate=8000000',
    '--max-fps=60', '--max-fps=1',
  ]
  for (const a of ok) {
    const argv = a.startsWith('--serial=') ? [a] : ['--serial=A', a]
    assert.doesNotThrow(() => forceViewOnlyArgs(argv), a)
    assert.ok(forceViewOnlyArgs(argv).includes(a), a)
  }
})

const REJECTED: { name: string; args: string[] }[] = [
  // unsafe options
  { name: '--record', args: ['--serial=A', '--record'] },
  { name: '--record=file', args: ['--serial=A', '--record=/tmp/x.mp4'] },
  { name: '--audio-source', args: ['--serial=A', '--audio-source=mic'] },
  { name: '--audio-codec', args: ['--serial=A', '--audio-codec=opus'] },
  { name: '--audio', args: ['--serial=A', '--audio'] },
  { name: '--forward-all-clipboard', args: ['--serial=A', '--forward-all-clipboard'] },
  { name: '--keyboard', args: ['--serial=A', '--keyboard=uhid'] },
  { name: '--mouse', args: ['--serial=A', '--mouse=uhid'] },
  { name: '--gamepad', args: ['--serial=A', '--gamepad=uhid'] },
  { name: '--otg', args: ['--serial=A', '--otg'] },
  { name: '--tcpip', args: ['--serial=A', '--tcpip'] },
  { name: '--tcpip=addr', args: ['--serial=A', '--tcpip=10.0.0.5'] },
  { name: '--time-limit', args: ['--serial=A', '--time-limit=5'] },
  { name: 'bare double dash', args: ['--serial=A', '--'] },
  { name: 'double dash then a command', args: ['--serial=A', '--', 'sh', '-c', 'id'] },
  { name: '--control', args: ['--serial=A', '--control'] },
  { name: '--no-video', args: ['--serial=A', '--no-video'] },
  { name: '--push-target', args: ['--serial=A', '--push-target=/sdcard'] },
  { name: '--select-usb', args: ['--select-usb'] },
  { name: '--pause-on-exit', args: ['--serial=A', '--pause-on-exit'] },
  { name: 'short option', args: ['--serial=A', '-n'] },
  // shapes
  { name: 'bare word', args: ['--serial=A', 'extra'] },
  { name: 'a path-like word', args: ['--serial=A', '/etc/passwd'] },
  { name: 'empty string argument', args: ['--serial=A', ''] },
  { name: 'only an empty string', args: [''] },
  { name: 'empty argv', args: [] },
  { name: 'no serial', args: ['--no-audio', '--print-fps'] },
  { name: 'serial with an empty value', args: ['--serial='] },
  { name: 'serial too long (201)', args: ['--serial=' + 'x'.repeat(201)] },
  { name: 'serial with a newline', args: ['--serial=A\nB'] },
  { name: 'serial with a tab', args: ['--serial=A\tB'] },
  { name: 'serial with an escape', args: ['--serial=A\u001bB'] },
  { name: 'serial with NUL', args: ['--serial=A\0B'] },
  { name: 'serial with DEL', args: ['--serial=A\u007fB'] },
  { name: 'serial in two arguments', args: ['--serial', 'A'] },
  { name: 'serial two arguments plus forced flags', args: ['--serial', 'A', '--no-control'] },
  { name: 'serial duplicated', args: ['--serial=A', '--serial=B'] },
  { name: 'serial duplicated with the same value', args: ['--serial=A', '--serial=A'] },
  { name: 'serial prefix only', args: ['--serialx=A'] },
  { name: 'upper case option name', args: ['--SERIAL=A'] },
  { name: 'window title non ASCII', args: ['--serial=A', '--window-title=café'] },
  { name: 'window title with newline', args: ['--serial=A', '--window-title=a\nb'] },
  { name: 'window title with tab', args: ['--serial=A', '--window-title=a\tb'] },
  { name: 'window title with DEL', args: ['--serial=A', '--window-title=a\u007fb'] },
  { name: 'window title with NUL', args: ['--serial=A', '--window-title=a\0b'] },
  { name: 'window title 81 chars', args: ['--serial=A', '--window-title=' + 'T'.repeat(81)] },
  { name: 'window title duplicated', args: ['--serial=A', '--window-title=a', '--window-title=b'] },
  { name: 'window title in two arguments', args: ['--serial=A', '--window-title', 'a'] },
  { name: 'max-size empty', args: ['--serial=A', '--max-size='] },
  { name: 'max-size not digits', args: ['--serial=A', '--max-size=12a'] },
  { name: 'max-size negative', args: ['--serial=A', '--max-size=-1'] },
  { name: 'max-size decimal', args: ['--serial=A', '--max-size=1.5'] },
  { name: 'max-size with a space', args: ['--serial=A', '--max-size= 12'] },
  { name: 'max-size trailing newline', args: ['--serial=A', '--max-size=12\n'] },
  { name: 'max-size full-width digits', args: ['--serial=A', '--max-size=１２'] },
  { name: 'max-size hex', args: ['--serial=A', '--max-size=0x10'] },
  { name: 'max-size duplicated', args: ['--serial=A', '--max-size=1', '--max-size=2'] },
  { name: 'bit-rate empty', args: ['--serial=A', '--video-bit-rate='] },
  { name: 'bit-rate suffix only', args: ['--serial=A', '--video-bit-rate=M'] },
  { name: 'bit-rate with MB', args: ['--serial=A', '--video-bit-rate=6MB'] },
  { name: 'bit-rate with G', args: ['--serial=A', '--video-bit-rate=6G'] },
  { name: 'bit-rate with a space', args: ['--serial=A', '--video-bit-rate=6 M'] },
  { name: 'bit-rate negative', args: ['--serial=A', '--video-bit-rate=-6M'] },
  { name: 'bit-rate decimal', args: ['--serial=A', '--video-bit-rate=6.5M'] },
  { name: 'bit-rate double suffix', args: ['--serial=A', '--video-bit-rate=6MM'] },
  { name: 'bit-rate duplicated', args: ['--serial=A', '--video-bit-rate=6M', '--video-bit-rate=8M'] },
  { name: 'max-fps empty', args: ['--serial=A', '--max-fps='] },
  { name: 'max-fps not digits', args: ['--serial=A', '--max-fps=fast'] },
  { name: 'max-fps decimal', args: ['--serial=A', '--max-fps=29.97'] },
  { name: 'max-fps negative', args: ['--serial=A', '--max-fps=-5'] },
  { name: 'max-fps duplicated', args: ['--serial=A', '--max-fps=30', '--max-fps=60'] },
  // exact flags with a value, or duplicated
  { name: '--no-control with a value', args: ['--serial=A', '--no-control=x'] },
  { name: '--no-control with empty value', args: ['--serial=A', '--no-control='] },
  { name: '--no-audio with a value', args: ['--serial=A', '--no-audio=1'] },
  { name: '--no-clipboard-autosync with a value', args: ['--serial=A', '--no-clipboard-autosync=1'] },
  { name: '--print-fps with a value', args: ['--serial=A', '--print-fps=1'] },
  { name: '--no-control duplicated', args: ['--serial=A', '--no-control', '--no-control'] },
  { name: '--no-audio duplicated', args: ['--serial=A', '--no-audio', '--no-audio'] },
  { name: '--no-clipboard-autosync duplicated', args: ['--serial=A', '--no-clipboard-autosync', '--no-clipboard-autosync'] },
  { name: '--print-fps duplicated', args: ['--serial=A', '--print-fps', '--print-fps'] },
  { name: 'a contradicting flag', args: ['--serial=A', '--audio', '--no-audio'] },
  { name: 'a contradicting clipboard flag', args: ['--serial=A', '--clipboard-autosync'] },
  { name: 'flag with trailing space', args: ['--serial=A', '--no-audio '] },
  { name: 'flag with leading space', args: ['--serial=A', ' --no-audio'] },
  { name: 'flag in upper case', args: ['--serial=A', '--NO-AUDIO'] },
  // embedded echo checks: the offending value carries the secret
  { name: 'unknown option carrying a secret', args: ['--serial=A', `--evil=${SECRET}`] },
  { name: 'bare word carrying a secret', args: ['--serial=A', SECRET] },
  { name: 'serial too long carrying a secret', args: [`--serial=${SECRET}${'x'.repeat(250)}`] },
  { name: 'bad max-size carrying a secret', args: ['--serial=A', `--max-size=${SECRET}`] },
]

for (const c of REJECTED) {
  test(`forceViewOnlyArgs rejects: ${c.name}`, () => {
    assert.throws(() => forceViewOnlyArgs(c.args), (e: unknown) => {
      assert.ok(e instanceof Error)
      assert.equal(e.message, FIXED_ARGS_MESSAGE)
      assert.ok(!e.message.includes(SECRET))
      return true
    })
  })
}

test('non-string array elements are rejected with the fixed message', () => {
  for (const bad of [undefined, null, 5, {}, ['--no-audio']] as unknown[]) {
    const args = ['--serial=A', bad] as unknown as string[]
    assert.throws(() => forceViewOnlyArgs(args), (e: unknown) => e instanceof Error && e.message === FIXED_ARGS_MESSAGE)
  }
})

test('the error never echoes any part of the offending argument', () => {
  const evil = [`--record=${SECRET}`, `--window-title=é${SECRET}`, `--serial=${SECRET}\n`, SECRET, `--no-control=${SECRET}`]
  for (const arg of evil) {
    try {
      forceViewOnlyArgs(['--serial=A', arg])
      assert.fail('expected a throw')
    } catch (e: unknown) {
      assert.ok(e instanceof Error)
      assert.ok(!e.message.includes(SECRET))
      assert.equal(e.message, FIXED_ARGS_MESSAGE)
    }
  }
})

test('forceViewOnlyArgs returns a new array and never mutates its input', () => {
  const input = Object.freeze(['--serial=A', '--print-fps']) as readonly string[]
  const copy = [...input]
  const out = forceViewOnlyArgs(input)
  assert.notEqual(out, input as unknown)
  assert.deepEqual([...input], copy)
  out.push('--record')
  assert.deepEqual([...input], copy)
  const again = forceViewOnlyArgs(input)
  assert.deepEqual(again, [...copy, '--no-control', '--no-audio', '--no-clipboard-autosync'])
})

test('a rejected call leaves the input untouched too', () => {
  const input = ['--serial=A', '--record']
  assert.throws(() => forceViewOnlyArgs(input))
  assert.deepEqual(input, ['--serial=A', '--record'])
})

test('no contradicting flag can survive: the output never holds anything outside the allowlist', () => {
  const allowed = /^(?:--serial=.+|--window-title=[\x20-\x7e]*|--max-size=\d+|--video-bit-rate=\d+[KMkm]?|--max-fps=\d+|--no-audio|--no-clipboard-autosync|--print-fps|--no-control)$/
  const out = forceViewOnlyArgs(buildMirrorArgs(SERIAL, 'Pixel', 's9', DEFAULT_OPTIONS))
  for (const a of out) assert.match(a, allowed)
  assert.ok(!out.some((a) => /record|audio-|keyboard|mouse|otg|tcpip|time-limit|forward/.test(a)))
})

// ---------------------------------------------------------------------------------------------------------------
// withSupervisor
// ---------------------------------------------------------------------------------------------------------------

const HELPER_MISSING = 'HELPER_MISSING'

function wrapped(over: { fs?: FakeDevFs; port?: FakePort; path?: string; base?: ReturnType<typeof recordingBase> } = {}) {
  const base = over.base ?? recordingBase()
  const fs = over.fs ?? validFs()
  const port = over.port ?? new FakePort()
  const deps = withSupervisor(base.deps, { supervisorPath: over.path ?? GOOD_PATH, port, fs })
  return { base, fs, port, deps }
}

test('constructing the wrapper touches neither fs nor port (even for an invalid path)', () => {
  const fs = new FakeDevFs()
  const port = new FakePort()
  const base = recordingBase()
  withSupervisor(base.deps, { supervisorPath: 'not/absolute', port, fs })
  assert.deepEqual(fs.calls, [])
  assert.equal(port.specs.length, 0)
  assert.deepEqual(base.calls, {})
})

test('withSupervisor returns a new object and does not mutate base', () => {
  const base = recordingBase()
  const before = { ...base.deps }
  const keys = Object.keys(base.deps)
  const { deps } = wrapped({ base })
  assert.notEqual(deps, base.deps)
  assert.deepEqual(Object.keys(base.deps), keys)
  for (const k of keys) assert.equal((base.deps as unknown as Record<string, unknown>)[k], (before as unknown as Record<string, unknown>)[k], k)
})

test('every member except availability and spawn behaves as the base member', async () => {
  const { base, deps } = wrapped()
  const ac = new AbortController()
  assert.equal(await deps.resolveIdentity(SERIAL, ac.signal), base.identity)
  assert.deepEqual(deps.buildEnv(BASE_HELPER), { ADB: '/pin/adb' })
  assert.equal(deps.now(), 1234)
  assert.equal(deps.newSessionId(), 'sid')
  const handle = deps.setTimer(() => undefined, 5)
  assert.equal(handle, 1)
  deps.clearTimer(handle)
  assert.equal(deps.isReady('x'), true)
  const status = { generation: 1, sessionId: null, state: 'idle', device: null, error: null, reason: null, startedAt: null } as const
  deps.publish({ ...status })
  assert.equal(base.published.length, 1)
  assert.deepEqual(deps.timers, base.deps.timers)
  for (const name of ['resolveIdentity', 'buildEnv', 'now', 'newSessionId', 'setTimer', 'clearTimer', 'isReady', 'publish']) {
    assert.equal(base.calls[name], 1, name)
  }
})

test('availability: a not-ok base result is returned unchanged and the supervisor is not validated', () => {
  const base = recordingBase()
  base.availability = { ok: false, code: 'HELPER_VERSION', reason: 'old helper' }
  const fs = validFs()
  const { deps } = wrapped({ base, fs })
  assert.deepEqual(deps.availability(), { ok: false, code: 'HELPER_VERSION', reason: 'old helper' })
  assert.deepEqual(fs.calls, [])
})

test('availability: ok base with a valid supervisor returns the base result unchanged', () => {
  const { base, deps } = wrapped()
  assert.deepEqual(deps.availability(), base.availability)
  assert.equal(base.calls.availability, 1)
})

test('availability: re-validates on every call (a deleted supervisor is noticed, a restored one is accepted)', () => {
  const { fs, deps } = wrapped()
  assert.equal(deps.availability().ok, true)
  fs.remove()
  let a = deps.availability()
  assert.equal(a.ok, false)
  if (!a.ok) {
    assert.equal(a.code, HELPER_MISSING)
    assertNoEcho(a.reason)
  }
  fs.install()
  assert.equal(deps.availability().ok, true)
  fs.install(GOOD_PATH, { isSymlink: true })
  a = deps.availability()
  assert.equal(a.ok, false)
})

test('availability: replaced supervisor (wrong arch, writable, other uid, throwing fs) is refused with HELPER_MISSING and no path in the reason', () => {
  const mutations: ((fs: FakeDevFs) => void)[] = [
    (fs) => fs.install(GOOD_PATH, {}, machoHead(MACHO_X64)),
    (fs) => fs.install(GOOD_PATH, { mode: 0o777 }),
    (fs) => fs.install(GOOD_PATH, { uid: 31337 }),
    (fs) => fs.install(GOOD_PATH, {}, enc('#!/bin/sh\n')),
    (fs) => fs.reals.set(GOOD_PATH, '/other/dwsup'),
    (fs) => fs.throwOn.add('lstat'),
    (fs) => fs.throwOn.add('readHead'),
  ]
  for (const m of mutations) {
    const { fs, deps } = wrapped()
    assert.equal(deps.availability().ok, true)
    m(fs)
    const a = deps.availability()
    assert.equal(a.ok, false)
    if (!a.ok) {
      assert.equal(a.code, HELPER_MISSING)
      assertNoEcho(a.reason, '31337')
    }
  }
})

test('availability: an invalid supervisor path given at construction is reported only when availability() runs', () => {
  const { deps } = wrapped({ path: '/relative/dwsup' })
  const a = deps.availability()
  assert.equal(a.ok, false)
  if (!a.ok) assert.equal(a.code, HELPER_MISSING)
})

test('spawn: an invalid supervisor throws before the port is touched', () => {
  const { fs, port, deps } = wrapped()
  fs.remove()
  assert.throws(() => deps.spawn('/pin/scrcpy', ['--serial=A'], {}), Error)
  assert.equal(port.specs.length, 0)
})

test('spawn: a thrown error never echoes the supervisor path', () => {
  const { fs, deps } = wrapped()
  fs.remove()
  try {
    deps.spawn('/pin/scrcpy', ['--serial=A'], {})
    assert.fail('expected a throw')
  } catch (e: unknown) {
    assert.ok(e instanceof Error)
    assert.ok(!e.message.includes(SECRET))
  }
})

test('spawn: an unsafe argv throws the fixed message before the port is touched', () => {
  const { port, deps } = wrapped()
  for (const args of [['--serial=A', '--record'], ['--serial=A', 'extra'], [], ['--serial', 'A']]) {
    assert.throws(() => deps.spawn('/pin/scrcpy', args, {}), (e: unknown) => e instanceof Error && e.message === FIXED_ARGS_MESSAGE)
  }
  assert.equal(port.specs.length, 0)
})

test('spawn: both the supervisor and the argv bad still throws before the port', () => {
  const { fs, port, deps } = wrapped()
  fs.remove()
  assert.throws(() => deps.spawn('/pin/scrcpy', ['--record'], {}))
  assert.equal(port.specs.length, 0)
})

test('spawn: the supervisor is re-validated on every spawn', () => {
  const { fs, port, deps } = wrapped()
  deps.spawn('/pin/scrcpy', ['--serial=A'], {})
  assert.equal(port.specs.length, 1)
  fs.remove()
  assert.throws(() => deps.spawn('/pin/scrcpy', ['--serial=A'], {}))
  assert.equal(port.specs.length, 1)
})

test('spawn goes through createSupHelper: supervisor executable and exact argv derived from timers', () => {
  const { port, deps } = wrapped()
  const helper = deps.spawn('/pin/scrcpy', ['--serial=SER-1', '--max-fps=60'], { ADB: '/pin/adb' })
  assert.ok(helper)
  assert.equal(port.specs.length, 1)
  const spec = port.specs[0]!
  assert.equal(spec.executable, GOOD_PATH)
  assert.deepEqual(spec.args, [
    '--int-ms', '2500', '--term-ms', '1500', '--kill-ms', '1500',
    '--', '/pin/scrcpy', '--serial=SER-1', '--max-fps=60', '--no-control', '--no-audio', '--no-clipboard-autosync', '--print-fps',
  ])
  assert.ok(!spec.args.includes('--group-before-reap'))
})

test('spawn: timer derivation follows base.timers (margin 500 ms, floor 100 ms)', () => {
  const base = recordingBase({ timers: { startTimeoutMs: 1, stopGraceMs: 10000, termGraceMs: 300, killWaitMs: 600 } })
  const { port, deps } = wrapped({ base })
  deps.spawn('/pin/scrcpy', ['--serial=A'], {})
  const a = port.specs[0]!.args
  assert.deepEqual(a.slice(0, 6), ['--int-ms', '9500', '--term-ms', '100', '--kill-ms', '100'])
})

test('spawn: the --serial value is passed after the double dash and the client path comes right after it', () => {
  const { port, deps } = wrapped()
  deps.spawn('/pin/scrcpy', ['--serial=A'], {})
  const a = port.specs[0]!.args
  const dd = a.indexOf('--')
  assert.ok(dd > 0)
  assert.equal(a[dd + 1], '/pin/scrcpy')
  assert.equal(a.filter((x) => x === '--').length, 1)
  assert.ok(a.slice(dd + 2).includes('--no-control'))
})

test('spawn: env reaches the port unchanged', () => {
  const { port, deps } = wrapped()
  const env = { ADB: '/pin/adb', SCRCPY_SERVER_PATH: '/pin/scrcpy-server', ODD: undefined }
  deps.spawn('/pin/scrcpy', ['--serial=A'], env)
  assert.deepEqual(port.specs[0]!.env, env)
})

test('spawn: the base spawn is not used by the wrapper', () => {
  const { base, deps } = wrapped()
  deps.spawn('/pin/scrcpy', ['--serial=A'], {})
  assert.equal(base.spawned, 0)
})

test('spawn: the returned helper is the sup adapter (GO after HELLO, STOP on SIGINT, outcome becomes close)', async () => {
  const { port, deps } = wrapped()
  const helper = deps.spawn('/pin/scrcpy', ['--serial=A'], {})
  const closes: Array<[number | null, string | null]> = []
  const spawns: number[] = []
  helper.on('close', (c, s) => closes.push([c, s]))
  helper.on('spawn', () => spawns.push(1))
  const sup = port.sup
  sup.feed(T.hello(), T.started(77))
  await flush()
  assert.deepEqual(sup.writes, ['GO\n'])
  assert.equal(spawns.length, 1)
  assert.equal(helper.kill('SIGINT'), true)
  assert.deepEqual(sup.writes, ['GO\n', 'STOP\n'])
  assert.equal(helper.kill('SIGKILL'), false, 'the adapter never sends SIGKILL')
  sup.feed(T.exited(0), T.end())
  sup.closeProcess(0)
  assert.deepEqual(closes, [[0, null]])
})

test('spawn: a port failure surfaces as a throw from the adapter or an error event, never a silent success without the port', () => {
  const port = new FakePort()
  port.throwOnSpawn = new Error(`port failed ${SECRET}`)
  const { deps } = wrapped({ port })
  let threw = false
  try { deps.spawn('/pin/scrcpy', ['--serial=A'], {}) } catch { threw = true }
  assert.equal(threw, true)
})

// ---------------------------------------------------------------------------------------------------------------
// applyDevSupervisor
// ---------------------------------------------------------------------------------------------------------------

test('applyDevSupervisor: direct returns base itself and touches neither fs nor port', () => {
  const base = recordingBase()
  const fs = validFs()
  const port = new FakePort()
  const out = applyDevSupervisor(base.deps, { packaged: false, env: {}, fs, port })
  assert.equal(out, base.deps)
  assert.deepEqual(fs.calls, [])
  assert.equal(port.specs.length, 0)
  assert.deepEqual(base.calls, {})
})

test('applyDevSupervisor: direct also when only the path variable is set', () => {
  const base = recordingBase()
  const out = applyDevSupervisor(base.deps, { packaged: true, env: { [PATHVAR]: GOOD_PATH }, fs: validFs(), port: new FakePort() })
  assert.equal(out, base.deps)
})

const REFUSING_ENVS: { name: string; packaged: boolean; env: Env }[] = [
  { name: 'packaged with flag 1', packaged: true, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH } },
  { name: 'packaged with flag 0', packaged: true, env: { [FLAG]: '0' } },
  { name: 'malformed flag', packaged: false, env: { [FLAG]: 'true', [PATHVAR]: GOOD_PATH } },
  { name: 'empty flag', packaged: false, env: { [FLAG]: '' } },
  { name: 'flag 1 without a path', packaged: false, env: { [FLAG]: '1' } },
  { name: 'flag 1 with a relative path', packaged: false, env: { [FLAG]: '1', [PATHVAR]: 'dwsup' } },
  { name: 'flag 1 with a missing file', packaged: false, env: { [FLAG]: '1', [PATHVAR]: `/nope/${SECRET}/dwsup` } },
]

for (const c of REFUSING_ENVS) {
  test(`applyDevSupervisor: refused (${c.name}) gives HELPER_MISSING availability and a spawn that always throws`, () => {
    const base = recordingBase()
    const fs = validFs()
    const port = new FakePort()
    const decision = decideSupervisorMode({ packaged: c.packaged, env: c.env, fs: validFs() })
    assert.equal(decision.mode, 'refused')
    const out = applyDevSupervisor(base.deps, { packaged: c.packaged, env: c.env, fs, port })
    assert.notEqual(out, base.deps)
    for (let i = 0; i < 3; i++) {
      const a = out.availability()
      assert.equal(a.ok, false)
      if (!a.ok) {
        assert.equal(a.code, HELPER_MISSING)
        assert.equal(a.reason, decision.mode === 'refused' ? decision.reason : '')
        assertNoEcho(a.reason)
      }
    }
    assert.throws(() => out.spawn('/pin/scrcpy', ['--serial=A'], {}), Error)
    assert.throws(() => out.spawn('/pin/scrcpy', ['--serial=A'], {}), Error)
    assert.equal(port.specs.length, 0)
    assert.equal(base.spawned, 0)
  })
}

test('applyDevSupervisor: a refused result stays refused even if the file becomes valid later', () => {
  const base = recordingBase()
  const fs = new FakeDevFs()
  const out = applyDevSupervisor(base.deps, { packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs, port: new FakePort() })
  assert.equal(out.availability().ok, false)
  fs.install()
  assert.equal(out.availability().ok, false)
})

test('applyDevSupervisor: refused never reaches the base availability or spawn', () => {
  const base = recordingBase()
  const out = applyDevSupervisor(base.deps, { packaged: true, env: { [FLAG]: '1' }, fs: validFs(), port: new FakePort() })
  out.availability()
  assert.throws(() => out.spawn('/pin/scrcpy', ['--serial=A'], {}))
  assert.equal(base.calls.spawn, undefined)
})

test('applyDevSupervisor: supervisor mode wraps base; spawn goes to the given port with the validated path', () => {
  const base = recordingBase()
  const fs = validFs()
  const port = new FakePort()
  const out = applyDevSupervisor(base.deps, { packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs, port })
  assert.notEqual(out, base.deps)
  assert.deepEqual(out.availability(), base.availability)
  out.spawn('/pin/scrcpy', ['--serial=A'], {})
  assert.equal(port.specs.length, 1)
  assert.equal(port.specs[0]!.executable, GOOD_PATH)
  assert.equal(base.spawned, 0)
})

test('applyDevSupervisor: supervisor mode re-validates later (the file is removed after construction)', () => {
  const base = recordingBase()
  const fs = validFs()
  const port = new FakePort()
  const out = applyDevSupervisor(base.deps, { packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs, port })
  fs.remove()
  assert.equal(out.availability().ok, false)
  assert.throws(() => out.spawn('/pin/scrcpy', ['--serial=A'], {}))
  assert.equal(port.specs.length, 0)
})

test('applyDevSupervisor: the base object is never mutated in any mode', () => {
  for (const env of [{}, { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, { [FLAG]: 'x' }] as Env[]) {
    const base = recordingBase()
    const snapshot = { ...base.deps }
    applyDevSupervisor(base.deps, { packaged: false, env, fs: validFs(), port: new FakePort() })
    assert.deepEqual(Object.keys(base.deps), Object.keys(snapshot))
    for (const k of Object.keys(snapshot)) {
      assert.equal((base.deps as unknown as Record<string, unknown>)[k], (snapshot as unknown as Record<string, unknown>)[k], k)
    }
  }
})

// ---------------------------------------------------------------------------------------------------------------
// createMirrorDeps (runtime wiring). Nothing here spawns a process or runs adb.
// ---------------------------------------------------------------------------------------------------------------

function runtimeOptions(extra: Record<string, unknown> = {}) {
  const availability: () => HelperAvailability = () => ({ ok: true, helper: { ...BASE_HELPER }, version: '5.0.1' })
  const published: unknown[] = []
  const opts = {
    lookup: undefined as unknown as Parameters<typeof createMirrorDeps>[0]['lookup'],
    publish: (s: unknown) => { published.push(s) },
    otherHardwareIds: () => [] as readonly string[],
    availability,
    ...extra,
  }
  return { opts: opts as Parameters<typeof createMirrorDeps>[0], availability, published }
}

test('createMirrorDeps without devSupervisor keeps the direct deps: availability and publish pass straight through, real timers', () => {
  const { opts, availability } = runtimeOptions()
  const deps: MirrorDeps = createMirrorDeps(opts)
  assert.equal(deps.availability, availability)
  assert.equal(deps.publish, opts.publish)
  assert.equal(typeof deps.spawn, 'function')
  assert.equal(deps.timers.startTimeoutMs, 20_000)
  assert.equal(deps.timers.stopGraceMs, 3_000)
  const id = deps.newSessionId()
  assert.match(id, /^m_/)
})

test('createMirrorDeps without devSupervisor does not consult any supervisor machinery (spawn is the direct spawn)', () => {
  const { opts } = runtimeOptions()
  const deps = createMirrorDeps(opts)
  assert.equal(deps.spawn.length, 3)
})

test('createMirrorDeps with devSupervisor in direct mode behaves like the plain deps', () => {
  const fs = validFs()
  const port = new FakePort()
  const { opts, availability } = runtimeOptions({ devSupervisor: { packaged: false, env: {}, fs, port } })
  const deps = createMirrorDeps(opts)
  assert.equal(deps.availability, availability)
  assert.deepEqual(fs.calls, [])
  assert.equal(port.specs.length, 0)
})

test('createMirrorDeps with a refused devSupervisor reports HELPER_MISSING and cannot spawn', () => {
  const port = new FakePort()
  const { opts } = runtimeOptions({ devSupervisor: { packaged: true, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs: validFs(), port } })
  const deps = createMirrorDeps(opts)
  const a = deps.availability()
  assert.equal(a.ok, false)
  if (!a.ok) {
    assert.equal(a.code, HELPER_MISSING)
    assert.match(a.reason, /packaged/i)
  }
  assert.throws(() => deps.spawn('/pin/scrcpy', ['--serial=A'], {}))
  assert.equal(port.specs.length, 0)
})

test('createMirrorDeps with a valid devSupervisor spawns through the injected port only', () => {
  const fs = validFs()
  const port = new FakePort()
  const { opts } = runtimeOptions({ devSupervisor: { packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs, port } })
  const deps = createMirrorDeps(opts)
  assert.equal(deps.availability().ok, true)
  deps.spawn('/pin/scrcpy', ['--serial=A'], { ADB: '/pin/adb' })
  assert.equal(port.specs.length, 1)
  assert.equal(port.specs[0]!.executable, GOOD_PATH)
  assert.deepEqual(port.specs[0]!.env, { ADB: '/pin/adb' })
})

test('createMirrorDeps keeps its custom timers when wrapped', () => {
  const fs = validFs()
  const port = new FakePort()
  const timers = { startTimeoutMs: 5000, stopGraceMs: 1500, termGraceMs: 1200, killWaitMs: 900 }
  const { opts } = runtimeOptions({ timers, devSupervisor: { packaged: false, env: { [FLAG]: '1', [PATHVAR]: GOOD_PATH }, fs, port } })
  const deps = createMirrorDeps(opts)
  assert.deepEqual(deps.timers, timers)
  deps.spawn('/pin/scrcpy', ['--serial=A'], {})
  assert.deepEqual(port.specs[0]!.args.slice(0, 6), ['--int-ms', '1000', '--term-ms', '700', '--kill-ms', '400'])
})

// A type-level sanity check that the SupDevFs shape used by the fakes matches the exported interface.
test('FakeDevFs satisfies SupDevFs', () => {
  const fs: SupDevFs = validFs()
  assert.equal(fs.arch, 'arm64')
})
