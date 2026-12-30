// Drives the real window of a harness build (cargo build --profile harness --features harness,tauri/custom-protocol).
//   node harness/run.mjs [--small <path>] [--big <path>] [--script files.js]
// Paths are on the phone for main.js and quit.js, on the Mac for files.js, tools.js, quit-upload.js, crash.js and checksum.js.
// Uses a throwaway home folder, so downloads and settings of the installed app are never touched.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
const bin = process.env.DROIDWIRE_BIN ?? path.join(here, '../src-tauri/target/harness/droidwire')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-harness-'))
const files = arg('--dir') ? fs.readdirSync(arg('--dir'), { recursive: true }).filter(f => fs.statSync(path.join(arg('--dir'), f)).isFile()) : []
const editFolders = () => fs.readdirSync(os.tmpdir()).filter(d => d.startsWith(`droidwire-edit-${child.pid}-`)).map(d => path.join(os.tmpdir(), d))
/** Saves the way most Mac editors do: a new file renamed over the old one. */
const save = text => {
  const [dir] = editFolders()
  const [name] = fs.readdirSync(dir)
  fs.writeFileSync(path.join(root, 'new'), text)
  fs.renameSync(path.join(root, 'new'), path.join(dir, name))
}
const compareZip = () => {
  const out = path.join(root, 'unzipped')
  const [zip] = fs.readdirSync(path.join(root, 'Downloads/Droidwire')).filter(f => f.endsWith('.zip'))
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' })
  try {
    run('/usr/bin/unzip', ['-q', path.join(root, 'Downloads/Droidwire', zip), '-d', out])
    run('/usr/bin/diff', ['-r', arg('--dir'), path.join(out, zip.replace(/\.zip$/, ''))])
    console.log(`ok the zip holds the same ${files.length} files as the Mac folder`)
  } catch (e) { failed++; console.log(`FAIL zip: ${e.stdout || e.message}`) }
}
/** What tools.js cannot see or do from inside the window. Touches only the throwaway app. */
const onPhone = what => {
  const adb = args => execFileSync(path.join(here, '../resources/adb'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const pkg = 'com.droidwire.installtest'
  if (what === 'UNINSTALL') { adb(['uninstall', pkg]); return }
  const top = adb(['shell', 'dumpsys activity activities | grep -E "ResumedActivity" | head -1']).includes(pkg)
  const ok = top === (what === 'TOP')
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} the test app is ${top ? '' : 'not '}in front on the phone`)
}
/** The mirror of this build only; the pattern is its full path. */
// The desktop and app windows run the same program under a name of their own, from a folder with the number of our process
const mirrors = () => {
  const ours = `${path.join(path.dirname(bin), 'mirror/Droidwire Mirror')}|/droidwire-icon-${child.pid}-[^/]+/name/`
  try { return execFileSync('/usr/bin/pgrep', ['-f', ours], { encoding: 'utf8' }).trim().split('\n') } catch { return [] }
}
const mirror = what => {
  const expect = (ok, name) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`) }
  if (/^COUNT /.test(what)) expect(mirrors().length === Number(what.slice(6)), `${what.slice(6)} phone windows run (${mirrors().length})`)
  if (what === 'RUNS') expect(mirrors().length === 1, 'one mirror program runs')
  if (what === 'FRONT') execFile('/usr/bin/osascript', ['-e', `tell application "System Events" to set frontmost of (first process whose unix id is ${child.pid}) to true`])
  if (what === 'IS_FRONT') {
    const front = execFileSync('/usr/bin/osascript', ['-e', 'tell application "System Events" to get unix id of first process whose frontmost is true'], { encoding: 'utf8' }).trim()
    expect(front === mirrors()[0], 'the mirror comes to the front')
  }
  // Opens the phone's own Settings, or tells what became of them. Changes nothing in them.
  if (/^SETTINGS/.test(what)) {
    const adb = cmd => execFileSync(path.join(here, '../resources/adb'), ['shell', cmd], { encoding: 'utf8' })
    if (what === 'SETTINGS') adb('am start -W -a android.settings.SETTINGS >/dev/null')
    else {
      // Behind the overview Android still names the app that was in front
      const open = /com\.android\.settings/.test(adb('dumpsys activity activities | grep ResumedActivity'))
      const overview = /recents_?animation/i.test(adb('dumpsys window windows | grep -i -E "recents_?animation" || true'))
      const now = overview ? 'RECENTS' : open ? 'OPEN' : 'LEFT'
      expect(what.endsWith(now), `${what.toLowerCase()} on the phone (${now.toLowerCase()})`)
    }
  }
  if (what === 'GONE') expect(mirrors().length === 0, 'no mirror program is left')
  if (what === 'CLOSE_WINDOW') execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(mirrors()[0])}).terminate`])
  if (what === 'LOSE_PHONE') execFile(path.join(here, '../resources/adb'), ['shell', 'pkill -f com.genymobile.scrcpy.Server'])
  if (what === 'RECORDINGS') {
    const dir = path.join(root, 'Downloads/Droidwire')
    const all = fs.readdirSync(dir).filter(f => /^Phone recording .*\.mp4$/.test(f))
    expect(all.length === 3, `three recordings (${all.length})`)
    let sound = 0
    for (const f of all) {
      const said = execFileSync('/usr/bin/avmediainfo', [path.join(dir, f)], { encoding: 'utf8' })
      expect(/with 0 error/.test(said) && /'vide'/.test(said), 'the recording has a valid picture')
      if (/'soun'/.test(said)) sound++
    }
    expect(sound === 2, `sound only in the two made while the mirror played it (${sound})`)
  }
}
/** For windows.js: what is on the phone's other displays, its own screen, and the files on the Mac. */
const windows = text => {
  const expect = (ok, name) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`) }
  const adb = cmd => execFileSync(path.join(here, '../resources/adb'), ['shell', cmd], { encoding: 'utf8' })
  const [what, ...rest] = text.split(' ')
  if (what === 'PHONE_SLEEP') adb('input keyevent 223')
  if (what === 'PHONE_WAKE') adb('input keyevent 224; wm dismiss-keyguard')
  if (what === 'TOUCH') fs.utimesSync(path.join(arg('--dir'), rest[0]), new Date(), new Date())
  if (what === 'DISPLAY') {
    const others = adb('dumpsys activity activities').split(/^(?=Display #)/m).filter(d => /^Display #[1-9]/.test(d)).join('')
    const tasks = others.split('\n').filter(l => /^ {2}\* Task/.test(l) && l.includes(rest[0]))
    expect(tasks.some(t => t.includes('visible=true') && (!rest[1] || t.includes(`mode=${rest[1]}`))), `${rest[0]} is visible on a display of its own ${rest[1] ?? ''}`)
  }
  if (what === 'DATED') {
    const dir = path.join(root, 'Downloads/Droidwire', rest.join(' '))
    const found = fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.jpg'))
    const [here_, there] = [fs.statSync(path.join(dir, found[0])).mtimeMs, fs.statSync(path.join(arg('--dir'), 'photo.jpg')).mtimeMs].map(t => Math.floor(t / 1000))
    expect(found.length === 1 && /^\d{4}-\d{2}\/new\.jpg$/.test(found[0]), `only the new photo came, into its month: ${found}`)
    expect(here_ === there, `it kept its date (${here_ - there} s off)`)
  }
}
const script = path.join(root, 'main.js')
fs.writeFileSync(script, `window.__HARNESS_FILES__=${JSON.stringify({ small: arg('--small'), big: arg('--big'), dir: arg('--dir'), files, pair: process.argv.includes('--pair'), clipboard: process.argv.includes('--clipboard') })};\n${fs.readFileSync(path.join(here, arg('--script') ?? 'main.js'), 'utf8')}`)

if (arg('--script') === 'settings.js') { // what an Electron version left behind, for the first-launch import
  const old = path.join(root, 'Library/Application Support/@droidwire/desktop')
  fs.mkdirSync(old, { recursive: true })
  fs.writeFileSync(path.join(old, 'settings.json'), '{"checkForUpdatesOnLaunch":false}')
  fs.writeFileSync(path.join(old, 'bookmarks.json'), '[{"name":"Old bookmark","path":"/sdcard/Old"}]')
}

const env = {}
if (arg('--script') === 'bar.js') { // the real files, with our own window in place of scrcpy
  const dir = env.DROIDWIRE_MIRROR_DIR = path.join(root, 'mirror')
  fs.cpSync(path.join(here, '../resources/mirror'), dir, { recursive: true })
  execFileSync('/usr/bin/swiftc', [path.join(here, 'window.swift'), '-o', path.join(dir, 'Droidwire Mirror')], { stdio: 'inherit' })
}

let failed = 0, buffer = '', done = false, crashed = false, child
const launch = () => {
  child = spawn(bin, [], {
    env: { ...process.env, ...env, HOME: root, DROIDWIRE_OFFLINE: '1', DROIDWIRE_HARNESS_MAIN: script, DROIDWIRE_HARNESS_MENUBAR: path.join(here, 'menubar.js') },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  console.log(`pid ${child.pid} home ${root}`)
  child.stdout.on('data', read)
  child.on('exit', () => {
    if (!crashed) return finish()
    crashed = false
    launch() // same home folder, so the same saved transfers
  })
}
const read = d => {
  buffer += d
  const lines = buffer.split('\n')
  buffer = lines.pop()
  for (const l of lines.filter(l => l.startsWith('HARNESS '))) {
    const text = l.slice(8)
    if (text.startsWith('DROP ')) { // end the Wi-Fi connection behind the app's back; the address stays off the screen
      execFile(path.join(here, '../resources/adb'), ['disconnect', text.slice(5)])
      continue
    }
    if (/^(UNINSTALL|TOP|NOT_TOP) com\.droidwire\.installtest$/.test(text)) { onPhone(text.split(' ')[0]); continue }
    if (text.startsWith('CLIP IS ')) {
      const ok = execFileSync('/usr/bin/pbpaste', { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8' } }) === text.slice(8)
      if (!ok) failed++
      console.log(`${ok ? 'ok  ' : 'FAIL'} the Mac has the phone's text`)
      continue
    }
    if (text.startsWith('CLIP ')) { execFileSync('/usr/bin/pbcopy', { input: text.slice(5), env: { ...process.env, LANG: 'en_US.UTF-8' } }); continue }
    if (/^(PHONE_|TOUCH |DISPLAY |DATED )/.test(text)) { windows(text); continue }
    if (text.startsWith('MIRROR ')) { mirror(text.slice(7)); continue }
    console.log(text)
    if (text.startsWith('FAIL')) failed++
    // Put another app in front, so the panel check can tell whether opening it activates Droidwire
    if (text === 'NEED_BACKGROUND') execFile('/usr/bin/open', ['-a', 'Finder'])
    if (text === 'ZIP') compareZip()
    if (text.startsWith('SAVE ')) save(text.slice(5))
    if (text === 'KILL_ME') { crashed = true; child.kill('SIGKILL') }
    if (text === 'DONE') { done = true; if (!arg('--script')) child.kill('SIGTERM') }
  }
}
const timer = setTimeout(() => { console.log('FAIL harness timed out'); failed++; child.kill('SIGKILL') }, Number(process.env.HARNESS_TIMEOUT ?? 180000))
const finish = () => {
  clearTimeout(timer)
  if (arg('--script') === 'mirror.js') for (const what of ['GONE', 'RECORDINGS']) mirror(what)
  if (['windows.js', 'desk.js'].includes(arg('--script'))) mirror('GONE')
  const dir = path.join(root, 'Downloads/Droidwire')
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = path.join(dir, f)
    if (fs.statSync(file).isDirectory()) continue
    const hash = fs.statSync(file).size < 400e6 ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'too big to hash'
    console.log(`left ${f} ${hash}`)
    if (f.endsWith('.part')) { console.log('FAIL a partial file was left behind'); failed++ }
  }
  for (const d of editFolders()) fs.rmSync(d, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true }) // copies of personal files
  process.exit(failed || !done ? 1 : 0)
}
launch()
