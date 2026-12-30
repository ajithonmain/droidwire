// Wave 49: interactive development preview. The supervised scrcpy keeps its native control channel only when main opts in
// with DROIDWIRE_DEV_MIRROR_CONTROL=1 beside the supervisor flag; every other path stays view-only. Fakes only: no electron,
// adb, phone, process or network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { DeviceIdentity } from '@droidwire/shared'
import type { HelperAvailability } from '../src/main/lib/mirror-deps.ts'
import { buildMirrorArgs } from '../src/main/lib/mirror-args.ts'
import { createMirrorController } from '../src/main/lib/mirror-ipc.ts'
import { createMirrorContract } from '../src/main/lib/mirror-contract.ts'
import {
  INTERACTIVE_SHORTCUTS_TEXT, buildCapabilities, buildDevPreviewCapabilities,
} from '../src/main/lib/mirror-probe.ts'
import {
  SUP_DEV_CONTROL_ENV, SUP_DEV_FLAG_ENV, SUP_DEV_PATH_ENV, applyDevSupervisor, decideSupervisorMode, forceViewOnlyArgs, interactiveArgs,
} from '../src/main/lib/mirror-sup-dev.ts'
import { FakePort } from './fixtures/mirror-sup-fakes.ts'
import { GOOD_PATH, recordingBase, validFs } from './fixtures/mirror-sup-dev-fakes.ts'
import { DEFAULT_OPTIONS, SERIAL } from './mirror-harness.ts'

const FLAG = SUP_DEV_FLAG_ENV
const PATHVAR = SUP_DEV_PATH_ENV
const CONTROL = SUP_DEV_CONTROL_ENV
const MESSAGE = 'The mirror helper arguments are not allowed.'
const EXTRAS = [
  '--record=/tmp/x.mp4', '-r', '--audio-source=output', '--no-audio-playback', '--otg', '--keyboard=uhid', '--keyboard=aoa', '--mouse=uhid',
  '--mouse=aoa', '--gamepad=uhid', '--clipboard-autosync', '--legacy-paste', '--turn-screen-off', '--stay-awake', '--push-target=/sdcard/x',
  '--start-app=com.example', '--shortcut-mod=lctrl', '--tcpip=1.2.3.4', '--no-control', '--control', '--raw-key-events', '--forward-all-clicks',
  '--keyboard=sdk;rm', '--mouse=disabled', '--new-display', '--camera-id=0', '--video-source=camera', '', ' ',
]
const BASE_ARGS = buildMirrorArgs(SERIAL, 'Pixel', 's9', DEFAULT_OPTIONS)
const INTERACTIVE_TAIL = ['--keyboard=sdk', '--mouse=sdk', '--gamepad=disabled']
const GOOD_HELPER: HelperAvailability = {
  ok: true, version: '5.0.1',
  helper: { clientPath: '/pin/scrcpy', serverPath: '/pin/scrcpy-server', clientSha256: 'a'.repeat(64), serverSha256: 'b'.repeat(64) },
} as unknown as HelperAvailability
const DEV: DeviceIdentity = { label: 'Pixel Test', deviceKey: 'k'.repeat(16), trust: 'verified' }

// ---- argv: positive ----
test('interactiveArgs: the real buildMirrorArgs output passes, has no --no-control, and gains the pinned input path', () => {
  const out = interactiveArgs(BASE_ARGS)
  assert.ok(!out.includes('--no-control'))
  for (const f of ['--no-audio', '--no-clipboard-autosync', '--print-fps', ...INTERACTIVE_TAIL]) assert.equal(out.filter(a => a === f).length, 1, f)
  assert.deepEqual(out.slice(0, BASE_ARGS.length), BASE_ARGS)
})

test('interactiveArgs: input is never mutated and the result is a new array', () => {
  const input = [...BASE_ARGS]
  const out = interactiveArgs(input)
  assert.notEqual(out, input)
  assert.deepEqual(input, BASE_ARGS)
})

test('interactiveArgs output is exactly the allowlist: every element is a known flag or a validated value flag', () => {
  const known = /^(--serial=.+|--window-title=.*|--max-size=\d+|--video-bit-rate=\d+[KkMm]?|--max-fps=\d+|--no-audio|--no-clipboard-autosync|--print-fps|--keyboard=sdk|--mouse=sdk|--gamepad=disabled)$/
  for (const a of interactiveArgs(BASE_ARGS)) assert.match(a, known, a)
})

// ---- argv: negative ----
for (const extra of EXTRAS) {
  test(`interactiveArgs refuses ${JSON.stringify(extra)} with the fixed message`, () => {
    assert.throws(() => interactiveArgs([...BASE_ARGS, extra]), (e: unknown) => e instanceof Error && e.message === MESSAGE)
  })
}

test('interactiveArgs refuses the wrapper-pinned flags when the caller supplies them (no alternate injection path)', () => {
  for (const f of INTERACTIVE_TAIL) assert.throws(() => interactiveArgs([...BASE_ARGS, f]), (e: unknown) => e instanceof Error && e.message === MESSAGE, f)
})

test('interactiveArgs refuses a duplicate, a missing serial and non-string entries', () => {
  assert.throws(() => interactiveArgs([...BASE_ARGS, '--print-fps']))
  assert.throws(() => interactiveArgs([...BASE_ARGS, `--serial=${SERIAL}`]))
  assert.throws(() => interactiveArgs(BASE_ARGS.filter(a => !a.startsWith('--serial='))))
  assert.throws(() => interactiveArgs([...BASE_ARGS, 5 as unknown as string]))
})

test('forceViewOnlyArgs is unchanged: still always carries --no-control and none of the interactive pins', () => {
  const out = forceViewOnlyArgs(BASE_ARGS)
  assert.equal(out.filter(a => a === '--no-control').length, 1)
  for (const f of INTERACTIVE_TAIL) assert.ok(!out.includes(f), f)
  assert.throws(() => forceViewOnlyArgs([...BASE_ARGS, '--keyboard=sdk']))
})

// ---- mode decision ----
const envOn = (control?: string) => ({ [FLAG]: '1', [PATHVAR]: GOOD_PATH, ...(control === undefined ? {} : { [CONTROL]: control }) })

test('decideSupervisorMode: control absent is view-only; control=1 is interactive', () => {
  assert.deepEqual(decideSupervisorMode({ packaged: false, env: envOn(), fs: validFs() }), { mode: 'supervisor', supervisorPath: GOOD_PATH, interactive: false })
  assert.deepEqual(decideSupervisorMode({ packaged: false, env: envOn('1'), fs: validFs() }), { mode: 'supervisor', supervisorPath: GOOD_PATH, interactive: true })
})

test('decideSupervisorMode: any other control value is refused with a safe reason', () => {
  for (const v of ['0', '', 'true', 'yes', ' 1', '1 ', 'on']) {
    const d = decideSupervisorMode({ packaged: false, env: envOn(v), fs: validFs() })
    assert.equal(d.mode, 'refused', JSON.stringify(v))
    if (d.mode === 'refused') assert.ok(!d.reason.includes(GOOD_PATH))
  }
})

test('decideSupervisorMode: control alone never enables anything (direct), and packaged builds still refuse the supervisor flag', () => {
  assert.deepEqual(decideSupervisorMode({ packaged: false, env: { [CONTROL]: '1' }, fs: validFs() }), { mode: 'direct' })
  assert.deepEqual(decideSupervisorMode({ packaged: false, env: { [CONTROL]: '1', [PATHVAR]: GOOD_PATH }, fs: validFs() }), { mode: 'direct' })
  assert.equal(decideSupervisorMode({ packaged: true, env: envOn('1'), fs: validFs() }).mode, 'refused')
  assert.deepEqual(decideSupervisorMode({ packaged: true, env: { [CONTROL]: '1' }, fs: validFs() }), { mode: 'direct' })
})

// ---- the removal reaches the owned supervisor spawn ----
function spawnedArgs(env: Record<string, string>, args: string[]): string[] {
  const base = recordingBase()
  const port = new FakePort()
  const deps = applyDevSupervisor(base.deps, { packaged: false, env, fs: validFs(), port })
  deps.spawn('/pin/scrcpy', args, {})
  assert.equal(port.specs.length, 1)
  assert.equal(port.specs[0]!.executable, GOOD_PATH)
  const spec = port.specs[0]!
  const dd = spec.args.indexOf('--')
  assert.equal(spec.args[dd + 1], '/pin/scrcpy')
  return spec.args.slice(dd + 2)
}

test('interactive supervisor spawn: --no-control is absent from the argv that reaches the owned supervisor, pins present', () => {
  const forwarded = spawnedArgs(envOn('1'), BASE_ARGS)
  assert.ok(!forwarded.includes('--no-control'))
  for (const f of ['--no-audio', '--no-clipboard-autosync', ...INTERACTIVE_TAIL]) assert.ok(forwarded.includes(f), f)
  assert.deepEqual(forwarded, interactiveArgs(BASE_ARGS))
})

test('view-only supervisor spawn (control absent) still carries --no-control and no interactive pins', () => {
  const forwarded = spawnedArgs(envOn(), BASE_ARGS)
  assert.equal(forwarded.filter(a => a === '--no-control').length, 1)
  for (const f of INTERACTIVE_TAIL) assert.ok(!forwarded.includes(f), f)
})

test('interactive supervisor spawn refuses every extra before any process exists', () => {
  for (const extra of EXTRAS) {
    const base = recordingBase()
    const port = new FakePort()
    const deps = applyDevSupervisor(base.deps, { packaged: false, env: envOn('1'), fs: validFs(), port })
    assert.throws(() => deps.spawn('/pin/scrcpy', [...BASE_ARGS, extra], {}), (e: unknown) => e instanceof Error && e.message === MESSAGE, extra)
    assert.equal(port.specs.length, 0, extra)
    assert.equal(base.spawned, 0)
  }
})

test('interactive mode keeps the supervisor re-validation: a removed supervisor cannot spawn', () => {
  const base = recordingBase()
  const f = validFs()
  const deps = applyDevSupervisor(base.deps, { packaged: false, env: envOn('1'), fs: f, port: new FakePort() })
  f.stats.set(GOOD_PATH, null)
  assert.throws(() => deps.spawn('/pin/scrcpy', BASE_ARGS, {}))
})

// ---- capabilities / truthful text ----
const entry = (c: ReturnType<typeof buildDevPreviewCapabilities>, id: string) => c.capabilities.find(x => x.id === id)!

test('dev preview capabilities: default call is unchanged view-only; no controls claim', () => {
  const c = buildDevPreviewCapabilities(GOOD_HELPER, DEV, 1)
  assert.match(entry(c, 'mirror').reason, /view-only/)
  assert.deepEqual(entry(c, 'controls.navigation'), entry(buildCapabilities(GOOD_HELPER, DEV, 1), 'controls.navigation'))
})

test('dev preview capabilities: interactive says interactive, drops the view-only claim, and lists the verified shortcuts', () => {
  const c = buildDevPreviewCapabilities(GOOD_HELPER, DEV, 1, { interactive: true })
  assert.doesNotMatch(entry(c, 'mirror').reason, /view-only/i)
  assert.match(entry(c, 'mirror').reason, /interactive/)
  const nav = entry(c, 'controls.navigation')
  assert.equal(nav.state, 'experimental'); assert.equal(nav.evidence, 'assumed'); assert.equal(nav.reason, INTERACTIVE_SHORTCUTS_TEXT)
  for (const s of ['Option+B', 'Option+H', 'Option+S', 'right-click', 'middle-click']) assert.ok(nav.reason.includes(s), s)
})

test('dev preview capabilities: interactive leaves audio, clipboard, screen-off, always-on-top, record unavailable', () => {
  const c = buildDevPreviewCapabilities(GOOD_HELPER, DEV, 1, { interactive: true })
  for (const id of ['mirror.audio', 'mirror.clipboard', 'mirror.screenOff', 'mirror.alwaysOnTop', 'mirror.record']) assert.equal(entry(c, id).state, 'unavailable', id)
})

test('dev preview capabilities: an unavailable helper stays unavailable even when interactive is requested', () => {
  const bad = { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper is missing.' } as HelperAvailability
  const c = buildDevPreviewCapabilities(bad, DEV, 1, { interactive: true })
  assert.equal(entry(c, 'mirror').state, 'unavailable'); assert.equal(entry(c, 'controls.navigation').state, 'unknown')
})

test('controller: live.interactive reaches the capabilities; absent means view-only; a stub controller is never interactive', async () => {
  const mk = (interactive?: boolean) => createMirrorController({
    stub: createMirrorContract(() => undefined),
    live: {
      manager: {} as never, refreshProbe: async () => undefined, availability: () => GOOD_HELPER,
      listDevices: async () => [{ serial: SERIAL, state: 'device' }], readIdentity: async () => DEV, ...(interactive === undefined ? {} : { interactive }),
    },
    now: () => 1,
  })
  const ctx = { transport: 'adb' as const, serial: SERIAL }
  const on = await mk(true).capabilities(ctx); const off = await mk().capabilities(ctx)
  assert.ok(on.ok && off.ok)
  if (on.ok && off.ok) {
    assert.equal(entry(on.value, 'controls.navigation').state, 'experimental')
    assert.equal(entry(off.value, 'controls.navigation').state, 'unknown')
    assert.match(entry(off.value, 'mirror').reason, /view-only/)
  }
  const stub = createMirrorController({ stub: createMirrorContract(() => undefined), live: null, now: () => 1 })
  const sc = await stub.capabilities(ctx)
  assert.ok(sc.ok)
  if (sc.ok) assert.notEqual(entry(sc.value, 'controls.navigation').state, 'experimental')
})

// ---- structural: truthful UI, no expansion of shared/IPC/preload surface ----
const read = (p: string): string => fs.readFileSync(path.resolve(import.meta.dirname, '..', p), 'utf8')

test('MirrorPanel: interactive text is conditional on main advertising controls.navigation, with no view-only claim in that branch', () => {
  const src = read('src/renderer/components/MirrorPanel.tsx')
  assert.match(src, /isInteractivePreview = isDevPreview && navigationCap\.state === 'experimental'/)
  assert.match(src, /Mouse: click to tap, drag to swipe, scroll wheel to scroll\. Keyboard: type in the mirror window\./)
  assert.match(src, /previewKind = isInteractivePreview \? 'interactive' : 'view-only'/)
  assert.match(src, /Development preview \(\$\{previewKind\}\)/)
  assert.match(src, /Start development preview \(\$\{previewKind\}\)/)
  const hits = src.split('\n').filter(l => /view-only/i.test(l))
  for (const l of hits) assert.ok(/previewKind|isInteractivePreview|View-only development preview|'view-only'|^\s*\/\//.test(l), l)
  assert.match(src, /automatic clipboard sync/)
  assert.match(src, /mirror-interactive-caution/)
  assert.match(src, /Option\+V pastes the Mac clipboard[\s\S]*installs an APK[\s\S]*Option\+Q closes the mirror/)
})

test('the renderer never supplies a control flag: options builder and parser have no control/keyboard/mouse field', () => {
  const opts = read('src/main/lib/mirror-options.ts') + read('src/renderer/hooks/useMirrorSession.ts')
  assert.doesNotMatch(opts, /interactive:|control:|keyboard:|mouse:/)
  assert.match(read('../shared/types.ts'), /MirrorOptions/)
  assert.doesNotMatch(read('src/preload/index.ts'), /DROIDWIRE_DEV_MIRROR_CONTROL/)
  assert.doesNotMatch(read('src/main/lib/mirror-args.ts'), /--keyboard|--mouse|--gamepad|--control/)
})

test('the control env var is read only in main (ipc/mirror.ts through decideSupervisorMode), never by the renderer or preload', () => {
  for (const f of ['src/preload/index.ts', 'src/renderer/App.tsx', 'src/renderer/components/MirrorPanel.tsx']) assert.doesNotMatch(read(f), /DEV_MIRROR_CONTROL|SUP_DEV_CONTROL_ENV/, f)
  assert.match(read('src/main/ipc/mirror.ts'), /buildLive\(decision\.interactive\)/)
})
