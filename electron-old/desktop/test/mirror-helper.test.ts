import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildMirrorArgs, isReadyLine, safeLabel, unsupportedOption } from '../src/main/lib/mirror-args.ts'
import { buildHelperEnv } from '../src/main/lib/mirror-env.ts'
import { deriveIdentity, deviceKeyFor, isPlaceholderHardwareId } from '../src/main/lib/mirror-identity.ts'
import { SCRCPY_PIN } from '../src/main/lib/mirror-pin.ts'
import { buildCapabilities, helperCandidates, parseVersion, probeHelper, type ProbeDeps } from '../src/main/lib/mirror-probe.ts'

const options = { quality: 'balanced', audio: false, clipboard: false, screenOff: false, alwaysOnTop: false, record: false } as const

test('args are core-only, shell-free and never carry the serial in the window title', () => {
  const args = buildMirrorArgs('192.168.1.5:5555', 'Pixel 4a', 'm_AbCdEfGh', options)
  assert.ok(args.includes('--serial=192.168.1.5:5555'))
  assert.ok(args.includes('--no-audio') && args.includes('--no-clipboard-autosync') && args.includes('--print-fps'))
  const title = args.find(a => a.startsWith('--window-title='))
  assert.ok(title && title.includes('Pixel 4a') && !title.includes('192.168'))
  for (const forbidden of ['--kill-adb-on-close', '--no-control', '--always-on-top', '--turn-screen-off']) assert.ok(!args.includes(forbidden))
  assert.ok(!args.some(a => a.startsWith('--record')))
  // a hostile serial stays inside the = form and cannot become an option of its own
  const hostile = buildMirrorArgs('--kill-adb-on-close', 'x', 's1', options)
  assert.equal(hostile[0], '--serial=--kill-adb-on-close')
  assert.ok(!hostile.includes('--kill-adb-on-close'))
})

test('quality presets map to fixed values and gated options are refused by name', () => {
  assert.ok(buildMirrorArgs('s', 'l', 'x', { ...options, quality: 'low' }).includes('--max-size=1024'))
  assert.ok(buildMirrorArgs('s', 'l', 'x', { ...options, quality: 'high' }).includes('--video-bit-rate=12M'))
  assert.equal(unsupportedOption(options), null)
  for (const key of ['audio', 'clipboard', 'screenOff', 'alwaysOnTop', 'record'] as const) {
    assert.equal(unsupportedOption({ ...options, [key]: true }), key)
  }
})

test('labels are printable, bounded and never empty', () => {
  assert.equal(safeLabel('Pixel\u0000 4a\n'), 'Pixel 4a')
  assert.equal(safeLabel('​‮'), 'Phone')
  assert.equal(safeLabel('x'.repeat(100)).length, 40)
})

test('readiness needs a positive rendered-frame count and nothing else', () => {
  assert.equal(isReadyLine('INFO: 59 fps'), true)
  assert.equal(isReadyLine('[client] INFO: 60 fps (+2 frames skipped)'), true)
  for (const line of ['INFO: 0 fps', 'INFO: FPS counter started', '[server] INFO: Device: [Google] Pixel 4a', 'INFO: fps', 'INFO: 59 fps extra', 'WARN: 59 fps', '']) {
    assert.equal(isReadyLine(line), false, line)
  }
})

test('helper env pins ADB and the server, drops redirecting variables, and does not mutate the parent', () => {
  const base = { PATH: '/usr/bin', ANDROID_SERIAL: 'OTHER', SCRCPY_ICON_PATH: '/evil', ADB: '/usr/bin/adb', ADB_SERVER_SOCKET: 'tcp:5038' }
  const env = buildHelperEnv(base, '/app/adb', '/app/scrcpy/scrcpy-server')
  assert.equal(env.ADB, '/app/adb')
  assert.equal(env.SCRCPY_SERVER_PATH, '/app/scrcpy/scrcpy-server')
  assert.equal(env.ANDROID_SERIAL, undefined)
  assert.equal(env.SCRCPY_ICON_PATH, undefined)
  assert.equal(env.ADB_SERVER_SOCKET, 'tcp:5038', 'server selection is inherited so both sides agree')
  assert.equal(base.ADB, '/usr/bin/adb')
})

test('identity: verified key is opaque and stable; placeholders, short ids and duplicates are unverified', () => {
  const ok = deriveIdentity({ hardwareId: '8AB12CDE34', model: 'Pixel 4a', connection: 'usb', otherHardwareIds: [] })
  assert.equal(ok.trust, 'verified')
  assert.match(ok.deviceKey ?? '', /^[a-f0-9]{32}$/)
  assert.ok(!JSON.stringify(ok).includes('8AB12CDE34'))
  assert.equal(ok.deviceKey, deviceKeyFor('8AB12CDE34'))
  assert.notEqual(deviceKeyFor('8AB12CDE34'), deviceKeyFor('8AB12CDE35'))
  for (const hw of [null, '', 'unknown', '0123456789ABCDEF', '1234', 'aaaaaaaa', 'a b c d e f', 'UNKNOWN']) {
    const id = deriveIdentity({ hardwareId: hw, model: 'M', connection: 'wifi', otherHardwareIds: [] })
    assert.equal(id.trust, 'unverified', String(hw))
    assert.equal(id.deviceKey, null)
  }
  const dup = deriveIdentity({ hardwareId: '8AB12CDE34', model: 'M', connection: 'usb', otherHardwareIds: ['8ab12cde34'] })
  assert.equal(dup.trust, 'unverified')
  assert.equal(isPlaceholderHardwareId('8AB12CDE34'), false)
})

test('helper lookup: packaged is bundled-only; development may override but is still hash-pinned', () => {
  const env = { DROIDWIRE_SCRCPY_DIR: '/dev/scrcpy', PATH: '/opt/homebrew/bin' }
  assert.deepEqual(helperCandidates({ packaged: true, resourcesDir: '/app/Resources', env }).map(c => c.clientPath), ['/app/Resources/scrcpy/scrcpy'])
  assert.deepEqual(helperCandidates({ packaged: false, resourcesDir: '/app/Resources', env }).map(c => c.clientPath),
    ['/dev/scrcpy/scrcpy', '/app/Resources/scrcpy/scrcpy'])
  assert.deepEqual(helperCandidates({ packaged: false, env: { DROIDWIRE_SCRCPY_DIR: 'relative' } }), [])
  for (const c of [...helperCandidates({ packaged: true, resourcesDir: '/app/Resources', env }), ...helperCandidates({ packaged: false, env })]) {
    assert.ok(!c.clientPath.includes('homebrew') && !c.clientPath.includes('/usr/local'))
  }
})

function probeDeps(over: Partial<ProbeDeps> = {}): ProbeDeps {
  return {
    exists: () => true,
    isExecutable: () => true,
    sha256File: async p => (p.endsWith('scrcpy-server') ? SCRCPY_PIN.serverSha256 : SCRCPY_PIN.clientSha256),
    runVersion: async () => `scrcpy ${SCRCPY_PIN.version} <https://github.com/Genymobile/scrcpy>\n\nDependencies`,
    ...over,
  }
}
const lookup = { packaged: true, resourcesDir: '/app/Resources', env: {} }

test('probe accepts exactly the pinned client, server and version', async () => {
  const r = await probeHelper(lookup, probeDeps())
  assert.equal(r.ok, true)
  if (r.ok) { assert.equal(r.version, '5.0.1'); assert.equal(r.helper.serverPath, '/app/Resources/scrcpy/scrcpy-server') }
})

test('probe refuses missing, non-executable, wrong-hash and wrong-version helpers with typed codes', async () => {
  const cases: [Partial<ProbeDeps>, string][] = [
    [{ exists: () => false }, 'HELPER_MISSING'],
    [{ isExecutable: () => false }, 'HELPER_MISSING'],
    [{ sha256File: async () => 'f'.repeat(64) }, 'HELPER_VERSION'],
    [{ sha256File: async p => (p.endsWith('scrcpy-server') ? 'f'.repeat(64) : SCRCPY_PIN.clientSha256) }, 'HELPER_VERSION'],
    [{ runVersion: async () => 'scrcpy 5.1.0 <x>' }, 'HELPER_VERSION'],
    [{ runVersion: async () => 'garbage' }, 'HELPER_VERSION'],
    [{ runVersion: async () => { throw new Error('boom') } }, 'HELPER_MISSING'],
  ]
  for (const [over, code] of cases) {
    const r = await probeHelper(lookup, probeDeps(over))
    assert.equal(r.ok, false)
    if (!r.ok) { assert.equal(r.code, code); assert.ok(r.reason.length > 0) }
  }
})

test('version parsing', () => {
  assert.equal(parseVersion('scrcpy 5.0.1 <https://x>'), '5.0.1')
  assert.equal(parseVersion('Scrcpy 5.0.1'), null)
  assert.equal(parseVersion(''), null)
})

test('capabilities: a verified helper is unknown (not available); failures are unavailable; gated options never available', async () => {
  const ok = buildCapabilities(await probeHelper(lookup, probeDeps()), null, 7)
  const by = (s: typeof ok) => Object.fromEntries(s.capabilities.map(c => [c.id, c]))
  assert.equal(by(ok).mirror.state, 'unknown')
  assert.equal(by(ok).mirror.evidence, 'assumed')
  assert.equal(ok.helperVersion, '5.0.1')
  assert.equal(ok.helperServerVerified, true)
  const bad = buildCapabilities(await probeHelper(lookup, probeDeps({ exists: () => false })), null, 7)
  assert.equal(by(bad).mirror.state, 'unavailable')
  assert.equal(by(bad).mirror.evidence, 'probed')
  assert.equal(bad.helperVersion, null)
  for (const snap of [ok, bad]) {
    for (const id of ['mirror.audio', 'mirror.clipboard', 'mirror.screenOff', 'mirror.alwaysOnTop', 'mirror.record']) {
      assert.equal(by(snap)[id].state, 'unavailable')
    }
    assert.ok(!snap.capabilities.some(c => c.state === 'available'))
  }
})
