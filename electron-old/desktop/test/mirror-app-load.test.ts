// Regression for the HW15 first launch: ipc/mirror.ts builds its controller at module load, and the companion wiring read a
// `let` that was declared after that call (TDZ), so the whole app threw during load whenever the supervisor mode was on.
// (1) an always-on source-order guard, (2) a real launch of the BUILT app (opt-in: opens a window briefly, never touches adb or a
// phone: the adb override is /usr/bin/false) with the full development env, requiring a clean load.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const desk = path.resolve(import.meta.dirname, '..')
const repo = path.resolve(desk, '..')

test('ipc/mirror.ts: every top-level `let` is declared before the module-load call to buildController()', () => {
  const src = fs.readFileSync(path.join(desk, 'src/main/ipc/mirror.ts'), 'utf8')
  const call = src.indexOf('const controller = buildController()')
  assert.ok(call > 0, 'module-load call found')
  const lets = [...src.matchAll(/^let\s+([A-Za-z_$][\w$]*)/gm)]
  assert.ok(lets.length >= 4, 'the companion state variables are present')
  for (const m of lets) assert.ok((m.index ?? Infinity) < call, `top-level let ${m[1]} must be declared before buildController() runs`)
  // and nothing that buildController() reaches may read a top-level `const` declared after it
  const after = src.slice(call + 1)
  const laterConsts = [...after.matchAll(/^const\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1])
  const before = src.slice(0, call)
  for (const name of laterConsts) assert.ok(!new RegExp(`\\b${name}\\b`).test(before.slice(before.indexOf('function buildLive'))), `${name} is used by code that runs at load but declared after it`)
})

const optIn = process.env.DROIDWIRE_APP_LOAD_TEST === '1'
const built = fs.existsSync(path.join(desk, 'out/main/index.js'))
const dwsup = path.join(repo, 'native/mirror-sup/build/dwsup')
const dwwin = path.join(repo, 'native/.out/mirror-win/dwwin')

function launchOnce(extraEnv: Record<string, string>): Promise<{ stdout: string; stderr: string; exitedEarly: boolean }> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-appload-profile-'))
  const env: Record<string, string> = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '/tmp', LANG: 'en_US.UTF-8', DROIDWIRE_OFFLINE: '1', DROIDWIRE_ADB: '/usr/bin/false', ...extraEnv }
  const child = spawn(path.join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), [path.join(desk, 'out/main/index.js'), `--user-data-dir=${profile}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
  let exited = false
  child.on('exit', () => { exited = true })
  return new Promise(resolve => {
    setTimeout(() => {
      const earlyExit = exited
      // only the process this test spawned is ever signalled
      if (!exited) child.kill('SIGTERM')
      const done = (): void => { fs.rmSync(profile, { recursive: true, force: true }); resolve({ stdout, stderr, exitedEarly: earlyExit }) }
      if (exited) done(); else { child.once('exit', done); setTimeout(() => { if (!exited) child.kill('SIGKILL') }, 6000) }
    }, 7000)
  })
}

test('built app loads cleanly in supervisor + control + companion mode (opt-in: DROIDWIRE_APP_LOAD_TEST=1)', { skip: !optIn || !built || !fs.existsSync(dwsup) || !fs.existsSync(dwwin) ? 'opt-in real launch (needs the build and both native helpers)' : false, timeout: 40_000 }, async () => {
  const r = await launchOnce({
    DROIDWIRE_DEV_MIRROR_SUPERVISOR: '1', DROIDWIRE_DEV_MIRROR_SUPERVISOR_PATH: dwsup, DROIDWIRE_DEV_MIRROR_CONTROL: '1',
    DROIDWIRE_DEV_MIRROR_COMPANION: '1', DROIDWIRE_DEV_MIRROR_COMPANION_PATH: dwwin,
  })
  assert.doesNotMatch(r.stderr, /App threw an error during load|ReferenceError|Cannot access/)
  assert.equal(r.exitedEarly, false, 'the app stayed up')
  assert.match(r.stdout, /development supervisor preview enabled \(interactive\)/)
  assert.match(r.stdout, /development companion bar enabled/)
})

test('built app loads cleanly with no development flags (opt-in)', { skip: !optIn || !built ? 'opt-in real launch' : false, timeout: 40_000 }, async () => {
  const r = await launchOnce({})
  assert.doesNotMatch(r.stderr, /App threw an error during load|ReferenceError/)
  assert.equal(r.exitedEarly, false)
  assert.match(r.stdout, /Droidwire .* starting/)
})
