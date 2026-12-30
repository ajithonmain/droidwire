// F7 real-phone run: uploads, downloads, cancellation, crash, quit, disconnect, source and destination changes, and
// disk-full, against the PACKAGED app and ONE connected phone, using only generated fixtures.
//
//   node scripts/gen-fixtures.mjs --out <dir named droidwire-fixtures*>      (full set: 300 MB, 2 GB, small, names, longpath)
//   env -u ELECTRON_RUN_AS_NODE node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON driver-hw-jobs.mjs \
//        --app release/mac-arm64/Droidwire.app --fixtures <dir> --out <file>.json \
//        [--reps 5] [--only large,names,cancel,crash,quit,disconnect,source,dest,diskfull,unplug] [--cleanup-phone]
//
// Everything on the phone lives under /sdcard/DroidwireFixtures-F7 (marker-protected); nothing else is read or written.
// Everything on the Mac lives under a throwaway profile/HOME and a throwaway disk image. Every result, pass or fail, is
// recorded; a failed repetition does not stop the run.
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { sha256File } from './scripts/lib/fixtures.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const appBundle = path.resolve(opt('app', 'release/mac-arm64/Droidwire.app'))
const FX = path.resolve(opt('fixtures', ''))
const OUT = path.resolve(opt('out', path.join(os.tmpdir(), 'f7-hardware.json')))
const REPS = Number(opt('reps', '5'))
const ONLY = new Set((opt('only', 'large,names,cancel,crash,quit,disconnect,source,dest,diskfull')).split(','))
const executablePath = path.join(appBundle, 'Contents', 'MacOS', 'Droidwire')
const ADB = path.join(appBundle, 'Contents', 'Resources', 'adb')
const PHONE = '/sdcard/DroidwireFixtures-F7'
if (!path.basename(FX).startsWith('droidwire-fixtures') || !fs.existsSync(path.join(FX, 'manifest.json'))) throw new Error('--fixtures must be a generated droidwire-fixtures* folder')
const manifest = JSON.parse(fs.readFileSync(path.join(FX, 'manifest.json'), 'utf8'))
const item = rel => manifest.items.find(i => i.path === rel)
const BIG = item('large/fixture-2GB.bin'), MID = item('large/fixture-300MB.bin')

// --- adb helpers (the packaged app's own adb) ---------------------------------------------------------------------
const devices = execFileSync(ADB, ['devices'], { encoding: 'utf8', timeout: 20_000 }).split('\n').slice(1).filter(l => /\tdevice$/.test(l)).map(l => l.split('\t')[0])
if (devices.length !== 1) { console.error(`BLOCKED: need exactly one authorized phone, found ${devices.length}`); process.exit(3) }
const SERIAL = devices[0]
const adb = (...a) => execFileSync(ADB, ['-s', SERIAL, ...a], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120_000 })
const sh = cmd => adb('shell', cmd)
const q = s => `'${s.replace(/'/g, `'\\''`)}'`
const phoneHash = p => { const o = sh(`sha256sum ${q(p)}`).trim(); return o.split(/\s+/)[0] }
const phoneExists = p => sh(`[ -e ${q(p)} ] && echo y || echo n`).trim() === 'y'
const phoneLeftovers = dir => sh(`ls -A ${q(dir)} 2>/dev/null | grep -E 'droidwire-' || true`).trim()
const phoneRead = p => sh(`cat ${q(p)} 2>/dev/null`).toString()
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Bring the phone back if adb lost it: restart the adb server and ask it to reconnect offline devices, a few cycles.
async function ensurePhone() {
  for (let cycle = 0; cycle < 4; cycle++) {
    if (phoneUp()) return true
    if (cycle > 0) { try { execFileSync(ADB, ['kill-server'], { timeout: 20_000, stdio: 'ignore' }) } catch { /* ok */ } await sleep(1500) }
    try { execFileSync(ADB, ['start-server'], { timeout: 30_000, stdio: 'ignore' }) } catch { /* ok */ }
    for (let i = 0; i < 8; i++) {
      if (phoneUp()) return true
      try { execFileSync(ADB, ['reconnect', 'offline'], { timeout: 15_000, stdio: 'ignore' }) } catch { /* ok */ }
      await sleep(2000)
    }
  }
  return phoneUp()
}
const phoneUp = () => { try { return execFileSync(ADB, ['devices'], { encoding: 'utf8', timeout: 20_000 }).includes(`${SERIAL}\tdevice`) } catch { return false } }
const ctx = { transport: 'adb', serial: SERIAL }

// --- run record ------------------------------------------------------------------------------------------------------
const git = a => spawnSync('git', ['-C', path.join(here, '..'), ...a], { encoding: 'utf8' }).stdout.trim()
const run = {
  startedAt: new Date().toISOString(),
  appCommit: git(['rev-parse', 'HEAD']), workingTreeClean: git(['status', '--porcelain']) === '',
  appBundle: appBundle, appVersion: JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version,
  electron: JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).devDependencies.electron,
  adb: execFileSync(ADB, ['version'], { encoding: 'utf8', timeout: 20_000 }).split('\n')[0],
  mac: `${os.arch()} / macOS ${spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).stdout.trim()}`,
  phone: `${sh('getprop ro.product.manufacturer').trim()} ${sh('getprop ro.product.model').trim()} / Android ${sh('getprop ro.build.version.release').trim()} (${sh('getprop ro.build.id').trim()})`,
  phoneSerialTrusted: sh('getprop ro.serialno').trim().length >= 6,
  pairing: 'existing USB authorization; fresh app profile', transport: 'USB ADB', reps: REPS, scenarios: [],
}
// Status-only push (counts, no paths or device identifiers) so the run does not depend on anyone watching a terminal.
// Topic comes from --ntfy; it is public to anyone who knows the name, so nothing sensitive goes into it.
async function notify(text) {
  const topic = opt('ntfy', '')
  if (!topic) return
  try { await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: 'POST', body: text, headers: { Title: 'Droidwire F7 hardware run' }, signal: AbortSignal.timeout(15_000) }); console.log(`ntfy: sent "${text}"`) } catch (e) { console.log(`ntfy: could not send (${e.message})`) }
}
const summary = () => {
  const att = run.scenarios.reduce((n, s) => n + s.attempted, 0), ok = run.scenarios.reduce((n, s) => n + s.passed, 0)
  const bl = run.scenarios.reduce((n, s) => n + (s.blocked ?? 0), 0)
  return `${ok}/${att} repetitions passed, ${att - ok - bl} failed, ${bl} blocked${run.blocked ? ` (${run.blocked.replace(/\b\d{4}\.\.\./, '')})` : ''}`
}
process.on('uncaughtException', async e => { console.log(`CRASHED: ${e.message}`); await notify(`Run CRASHED: ${e.message.slice(0, 120)} (${summary()})`); process.exit(6) })
const save = () => fs.writeFileSync(OUT, JSON.stringify(run, null, 2))
const REP_LIMIT_MS = Number(opt('rep-timeout-min', '12')) * 60_000
const deadline = setTimeout(() => { console.log('GLOBAL DEADLINE REACHED: stopping'); try { run.finishedAt = new Date().toISOString(); run.aborted = 'global deadline'; save() } catch {} notify(`Run hit its time limit and stopped: ${summary()}`).finally(() => process.exit(4)) }, Number(opt('deadline-min', '75')) * 60_000)
deadline.unref()
const limited = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`watchdog: ${what} exceeded ${ms / 1000}s`)), ms).unref())])
async function scenario(name, reps, fn, limitMs = REP_LIMIT_MS) {
  const only = opt('scenario', ''); if (only && !name.toLowerCase().includes(only.toLowerCase())) return // optional finer filter within a group
  const rec = { name, attempted: reps, passed: 0, failures: [], notes: [] }
  console.log(`\n== ${name} (x${reps})`)
  for (let r = 1; r <= reps; r++) {
    if (run.blocked) { rec.blocked = (rec.blocked ?? 0) + 1; continue }
    if (!phoneUp()) {
      // a transport blip is not a missing phone: restart adb and give it time before declaring it gone
      if (!(await ensurePhone())) { run.blocked = `phone ${SERIAL.slice(0, 4)}... not connected before "${name}" rep ${r}`; console.log(`  BLOCKED: ${run.blocked}`); rec.blocked = (rec.blocked ?? 0) + 1; continue }
    }
    const t0 = Date.now()
    try { await limited(fn(r, rec.notes), limitMs, `rep ${r}`); rec.passed++; console.log(`  ok   rep ${r} (${((Date.now() - t0) / 1000).toFixed(1)}s)`) } catch (e) {
      rec.failures.push(`rep ${r}: ${e.message}`); console.log(`  FAIL rep ${r}: ${e.message}`)
    }
  }
  run.scenarios.push(rec); save()
}

// --- the app ---------------------------------------------------------------------------------------------------------
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-f7hw-'))
const profile = path.join(root, 'profile'), home = path.join(root, 'home')
fs.mkdirSync(profile); fs.mkdirSync(home)
const downloads = () => path.join(home, 'Downloads', 'Droidwire')
let S = null
async function launch() {
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8', DROIDWIRE_OFFLINE: '1' }
  const app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], env, timeout: 40_000 })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() => window.droidwire?.jobsStatus, null, { timeout: 20_000 })
  S = { app, page }
  return S
}
const call = (fn, ...args) => S.page.evaluate(([f, a]) => window.droidwire[f](...a), [fn, args])
const newId = p => `${p}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`
const snap = async () => call('queueSnapshot')
const entry = async id => (await snap()).find(t => t.id === id)
async function waitFor(id, pred, ms, what) {
  const t0 = Date.now(); let last
  while (Date.now() - t0 < ms) {
    last = await entry(id)
    if (last && pred(last)) return last
    if (!last) { // the panel auto-dismisses finished entries after 5 s; the job record is the durable answer
      const j = await job(id)
      if (j?.state === 'completed') { const t = { id, status: 'done', transferredBytes: j.bytesDone, error: undefined }; if (pred(t)) return t }
    }
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${what} (last: ${JSON.stringify(last && { s: last.status, b: last.transferredBytes, e: last.error })})`)
}
const terminal = (id, ms = 25 * 60_000) => waitFor(id, t => ['done', 'error', 'cancelled'].includes(t.status), ms, `${id} to finish`)
const bytes = (id, n) => waitFor(id, t => t.transferredBytes >= n || ['done', 'error'].includes(t.status), 120_000, `${id} to pass ${n} bytes`)
const up = async (local, dir, name) => { const id = newId('ul'); await call('queueUpload', local, dir, name, id, ctx); return id }
const dl = async (remote, name, kind = 'file') => { const id = newId('dl'); await call('queueDownload', remote, name, id, ctx, kind); return id }
const job = async id => (await call('jobsList')).find(j => j.id === id)
const rows = async () => call('jobsList')
async function crash() { S.app.process().kill('SIGKILL'); await sleep(1500); S = null }
async function quit() { await limited(S.app.close(), 30_000, 'app close').catch(() => S.app.process().kill('SIGKILL')); S = null }

// --- phone workspace ---------------------------------------------------------------------------------------------------
function preparePhone() {
  if (phoneExists(PHONE) && !phoneExists(`${PHONE}/.droidwire-f7-marker`)) throw new Error(`${PHONE} exists and is not ours; refusing to use it`)
  sh(`mkdir -p ${PHONE}/up ${PHONE}/src ${PHONE}/race && echo f7 > ${PHONE}/.droidwire-f7-marker`)
}
const freshRemote = p => sh(`rm -f ${q(p)}`)

// =====================================================================================================================
console.log(`Phone ${run.phone} (${SERIAL.slice(0, 4)}...)  Mac ${run.mac}  commit ${run.appCommit.slice(0, 7)}${run.workingTreeClean ? '' : '+uncommitted'}`)
preparePhone()
await launch()

if (ONLY.has('large')) {
  await scenario('upload then download the 300 MB and 2 GB fixtures, hash-verified on the phone and back on the Mac', 1, async (_r, notes) => {
    for (const f of [MID, BIG]) {
      const name = path.basename(f.path), remote = `${PHONE}/up/${name}`
      freshRemote(remote)
      const t0 = Date.now()
      const id = await up(path.join(FX, f.path), `${PHONE}/up`, name)
      const t = await terminal(id)
      assert.equal(t.status, 'done', `upload ${name}: ${t.status} ${t.error ?? ''}`)
      const secs = (Date.now() - t0) / 1000
      assert.equal(phoneHash(remote), f.sha256, `${name}: sha256 on the phone differs`)
      const j = await job(id); assert.equal(j.state, 'completed'); assert.equal(j.verify, 'size')
      assert.equal(phoneLeftovers(`${PHONE}/up`), '')
      notes.push(`upload ${name}: ${(f.bytes / 1048576 / secs).toFixed(1)} MB/s, sha256 on phone == manifest`)
    }
    for (const f of [MID, BIG]) {
      const name = path.basename(f.path)
      fs.rmSync(path.join(downloads(), name), { force: true })
      const t0 = Date.now()
      const id = await dl(`${PHONE}/up/${name}`, name)
      const t = await terminal(id)
      assert.equal(t.status, 'done', `download ${name}: ${t.status} ${t.error ?? ''}`)
      const secs = (Date.now() - t0) / 1000
      const got = path.join(downloads(), name)
      assert.equal(fs.statSync(got).size, f.bytes)
      assert.equal(sha256File(got), f.sha256, `${name}: sha256 on the Mac differs`)
      notes.push(`download ${name}: ${(f.bytes / 1048576 / secs).toFixed(1)} MB/s, sha256 on Mac == manifest`)
      fs.rmSync(got)
    }
    sh(`cp ${PHONE}/up/fixture-300MB.bin ${PHONE}/src/base-300MB.bin`)
  }, 25 * 60_000)
}
if (!phoneExists(`${PHONE}/src/base-300MB.bin`) && ONLY.size && [...ONLY].some(s => ['source', 'dest', 'disconnect', 'cancel'].includes(s))) {
  const id = await up(path.join(FX, MID.path), `${PHONE}/src`, 'base-300MB.bin'); await terminal(id)
}

if (ONLY.has('names')) {
  await scenario('names, long path and 200 small files: upload through the queue, hashes on the phone, download back, hashes on the Mac', 1, async (_r, notes) => {
    const ANDROID_REJECTS = /["*:<>?\\|\x00-\x1f]/ // characters Android's FUSE layer refuses in file names: a phone limit, recorded rather than worked around
    const skipped = manifest.items.filter(i => i.path.startsWith('names/') && ANDROID_REJECTS.test(path.posix.basename(i.path))).map(i => path.posix.basename(i.path))
    if (skipped.length) notes.push(`skipped (Android refuses these characters): ${skipped.join(' | ')}`)
    const items = manifest.items.filter(i => !ANDROID_REJECTS.test(path.posix.basename(i.path))).filter(i => i.path.startsWith('names/') || i.path.startsWith('longpath/') || (i.path.startsWith('small/') && Number(i.path.match(/f(\d+)\.dat/)[1]) < 200))
    const dirs = new Set(items.map(i => path.posix.dirname(i.path)))
    for (const d of dirs) sh(`mkdir -p ${q(`${PHONE}/tree/${d}`)}`)
    const ids = []
    for (const i of items) ids.push(await up(path.join(FX, ...i.path.split('/')), `${PHONE}/tree/${path.posix.dirname(i.path)}`, path.posix.basename(i.path)))
    const finals = await Promise.all(ids.map(id => terminal(id, 20 * 60_000)))
    const bad = finals.filter(t => t.status !== 'done')
    assert.equal(bad.length, 0, `${bad.length} uploads failed, first: ${bad[0]?.fileName} ${bad[0]?.error}`)
    let checked = 0
    for (const i of items) { assert.equal(phoneHash(`${PHONE}/tree/${i.path}`), i.sha256, `phone hash ${i.path}`); checked++ }
    notes.push(`${checked}/${items.length} files uploaded and hashed on the phone (names: ${items.filter(i => i.path.startsWith('names/')).length}, long path: 1, small: 200)`)
    fs.rmSync(downloads(), { recursive: true, force: true })
    const dls = []
    for (const i of items) dls.push(await dl(`${PHONE}/tree/${i.path}`, path.posix.basename(i.path)))
    const dfin = await Promise.all(dls.map(id => terminal(id, 20 * 60_000)))
    assert.equal(dfin.filter(t => t.status !== 'done').length, 0, `downloads failed: ${dfin.find(t => t.status !== 'done')?.error}`)
    for (const i of items) assert.equal(sha256File(path.join(downloads(), path.posix.basename(i.path))), i.sha256, `mac hash ${i.path}`)
    notes.push(`${items.length}/${items.length} downloaded back and hashed on the Mac`)
    fs.rmSync(downloads(), { recursive: true, force: true })
  })
}

if (ONLY.has('cancel')) {
  await scenario('cancel an upload mid-transfer: stops, no final file, no temp file on the phone, record says cancelled', REPS, async (r, notes) => {
    const name = `cancel-${r}.bin`, dir = `${PHONE}/up`
    freshRemote(`${dir}/${name}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    await bytes(id, 20 << 20)
    const t0 = Date.now(); await call('queueCancel', id)
    const t = await terminal(id, 60_000)
    assert.equal(t.status, 'cancelled', `status ${t.status} ${t.error ?? ''}`)
    notes.push(`stop took ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    assert.equal((await job(id)).state, 'cancelled')
    await sleep(1000)
    assert.equal(phoneExists(`${dir}/${name}`), false, 'a final file exists')
    assert.equal(phoneLeftovers(dir), '', 'temp file left on the phone')
    await call('queueDismiss', id)
  })
  await scenario('cancel a download mid-transfer: stops, no destination, no .part file, record says cancelled', REPS, async (r) => {
    const name = `cancel-dl-${r}.bin`
    const id = await dl(`${PHONE}/src/base-300MB.bin`, name)
    await bytes(id, 20 << 20)
    await call('queueCancel', id)
    const t = await terminal(id, 60_000)
    assert.equal(t.status, 'cancelled', `status ${t.status} ${t.error ?? ''}`)
    assert.equal(fs.existsSync(path.join(downloads(), name)), false)
    assert.deepEqual(fs.existsSync(downloads()) ? fs.readdirSync(downloads()).filter(n => n.includes('.part-') || n.includes('.droidwire-')) : [], [])
    await call('queueDismiss', id)
  })
}

if (ONLY.has('crash')) {
  await scenario('crash (SIGKILL) during an upload: relaunch shows an interrupted job, restart completes, phone hash matches, no leftovers', REPS, async (r, notes) => {
    const name = `crash-ul-${r}.bin`, dir = `${PHONE}/up`
    freshRemote(`${dir}/${name}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    await bytes(id, 30 << 20)
    await crash(); await launch()
    const j = await job(id)
    assert.equal(j.state, 'interrupted', `state ${j.state}`); assert.equal(j.failureCode, 'crash')
    assert.equal(j.tracked, false); assert.equal(j.deviceConnected, true, 'the phone should be recognised by identity')
    assert.equal(phoneExists(`${dir}/${name}`), false, 'nothing may be published by a crash')
    await call('jobsRestart', id)
    const t = await terminal(id)
    assert.equal(t.status, 'done', `${t.status} ${t.error ?? ''}`)
    assert.equal(phoneHash(`${dir}/${name}`), MID.sha256)
    await sleep(3000)
    assert.equal(phoneLeftovers(dir), '', 'leftover temp on the phone')
    notes.push(`attempts after restart: ${(await job(id)).attempts}`)
  })
  await scenario('crash (SIGKILL) during a download: partial file removed on relaunch, restart completes, Mac hash matches', REPS, async (r) => {
    const name = `crash-dl-${r}.bin`
    const id = await dl(`${PHONE}/src/base-300MB.bin`, name)
    await bytes(id, 30 << 20)
    await crash(); await launch()
    const j = await job(id)
    assert.equal(j.state, 'interrupted'); assert.equal(j.failureCode, 'crash')
    assert.deepEqual(fs.readdirSync(downloads()).filter(n => n.includes('.part-') || n.includes('.droidwire-')), [], 'partial file survived recovery')
    assert.equal(fs.existsSync(path.join(downloads(), name)), false)
    await call('jobsRestart', id)
    const t = await terminal(id); assert.equal(t.status, 'done', t.error)
    assert.equal(sha256File(path.join(downloads(), name)), MID.sha256)
    fs.rmSync(path.join(downloads(), name))
  })
  await scenario('crash with 5 uploads queued (3 running, 2 never started): all 5 recoverable after relaunch, all restart and verify', 1, async (_r, notes) => {
    const dir = `${PHONE}/up`, names = [1, 2, 3, 4, 5].map(i => `batch-${i}.bin`)
    names.forEach(n => freshRemote(`${dir}/${n}`))
    const ids = []
    for (const n of names) ids.push(await up(path.join(FX, MID.path), dir, n))
    await bytes(ids[0], 20 << 20)
    await crash(); await launch()
    const js = await Promise.all(ids.map(job))
    assert.ok(js.every(j => j && j.state === 'interrupted'), `states ${js.map(j => j?.state)}`)
    const notStarted = js.filter(j => j.failureCode === 'not-started').length
    notes.push(`after crash: ${js.length - notStarted} interrupted mid-transfer, ${notStarted} never started`)
    assert.ok(notStarted >= 1, 'expected queued-but-not-started jobs')
    for (const id of ids) await call('jobsRestart', id)
    for (const id of ids) { const t = await terminal(id); assert.equal(t.status, 'done', t.error) }
    for (const n of names) assert.equal(phoneHash(`${dir}/${n}`), MID.sha256, n)
    await sleep(3000); assert.equal(phoneLeftovers(dir), '')
  })
}

if (ONLY.has('quit')) {
  await scenario('normal quit during an upload: relaunch shows "interrupted by quit", restart completes and verifies', REPS, async (r) => {
    const name = `quit-${r}.bin`, dir = `${PHONE}/up`
    freshRemote(`${dir}/${name}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    await bytes(id, 30 << 20)
    await quit(); await launch()
    const j = await job(id)
    assert.equal(j.state, 'interrupted'); assert.equal(j.failureCode, 'app-quit', `code ${j.failureCode}`)
    assert.equal(phoneExists(`${dir}/${name}`), false)
    await call('jobsRestart', id)
    const t = await terminal(id); assert.equal(t.status, 'done', t.error)
    assert.equal(phoneHash(`${dir}/${name}`), MID.sha256)
    await sleep(2000); assert.equal(phoneLeftovers(dir), '')
  })
}

if (ONLY.has('disconnect')) {
  // A transport drop that leaves the phone attached: the adb server dies mid-transfer and is started again.
  // (`adb reconnect` was tried first: it can leave this phone offline until it is physically replugged.)
  const reconnect = async () => {
    try { execFileSync(ADB, ['kill-server'], { timeout: 20_000 }) } catch { /* already gone */ }
    await sleep(1000)
    assert.ok(await ensurePhone(), 'the phone did not come back after the adb server was restarted')
    await sleep(1500)
  }
  await scenario('adb server dies during an upload (transport drop): interrupted, retry as the same job completes, hash matches', REPS, async (r, notes) => {
    const name = `drop-ul-${r}.bin`, dir = `${PHONE}/up`
    freshRemote(`${dir}/${name}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    await bytes(id, 30 << 20)
    await reconnect()
    const t = await terminal(id, 120_000)
    const j = await job(id)
    notes.push(`classified as ${j.state}/${j.failureCode}: "${(j.failureMessage ?? '').slice(0, 70)}"`)
    assert.equal(t.status, 'error'); assert.equal(j.state, 'interrupted', `state ${j.state} code ${j.failureCode}`); assert.equal(j.failureCode, 'device-disconnected')
    assert.equal(phoneExists(`${dir}/${name}`), false)
    await call('queueRetry', id)
    const t2 = await terminal(id); assert.equal(t2.status, 'done', t2.error)
    assert.equal(phoneHash(`${dir}/${name}`), MID.sha256)
    assert.equal(phoneLeftovers(dir), '')
  })
  await scenario('adb server dies during a download: interrupted, partial removed, retry completes, hash matches', REPS, async (r, notes) => {
    const name = `drop-dl-${r}.bin`
    const id = await dl(`${PHONE}/src/base-300MB.bin`, name)
    await bytes(id, 30 << 20)
    await reconnect()
    await terminal(id, 120_000)
    const j = await job(id)
    notes.push(`classified as ${j.state}/${j.failureCode}; raw message: ${JSON.stringify((j.failureMessage ?? '').slice(0, 300))}`)
    const raw = (await entry(id))?.error
    if (raw) notes.push(`entry error text: ${JSON.stringify(raw.slice(0, 300))}`)
    assert.equal(j.state, 'interrupted', `state ${j.state} code ${j.failureCode}`)
    assert.equal(fs.existsSync(path.join(downloads(), name)), false)
    assert.deepEqual(fs.readdirSync(downloads()).filter(n => n.includes('.part-') || n.includes('.droidwire-')), [])
    await call('queueRetry', id)
    const t2 = await terminal(id); assert.equal(t2.status, 'done', t2.error)
    assert.equal(sha256File(path.join(downloads(), name)), MID.sha256)
    fs.rmSync(path.join(downloads(), name))
  })
}

if (ONLY.has('source')) {
  await scenario('source changes on the phone during a download: nothing published; retry needs confirmation; confirmed restart completes', REPS, async (r, notes) => {
    const src = `${PHONE}/src/chg-${r}.bin`, name = `chg-${r}.bin`
    sh(`cp ${PHONE}/src/base-300MB.bin ${q(src)}`)
    const id = await dl(src, name)
    await bytes(id, 20 << 20)
    sh(`touch ${q(src)}`)
    const t = await terminal(id)
    const j = await job(id)
    assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'source-changed', `code ${j.failureCode}`)
    assert.equal(fs.existsSync(path.join(downloads(), name)), false)
    await call('queueRetry', id).catch(() => {})
    const j2 = await job(id)
    assert.equal(j2.tracked, false, 'a retry that needs a decision leaves the queue'); assert.equal(j2.needsConfirm, 'source')
    await assert.rejects(call('jobsRestart', id), /source file changed|Confirm/)
    await call('jobsRestart', id, { acceptSourceChange: true })
    const t2 = await terminal(id); assert.equal(t2.status, 'done', t2.error)
    assert.equal(sha256File(path.join(downloads(), name)), MID.sha256)
    notes.push('touch changed mtime only; content identical, so the confirmed restart verifies against the fixture hash')
    fs.rmSync(path.join(downloads(), name)); sh(`rm -f ${q(src)}`)
  })
}

if (ONLY.has('dest')) {
  await scenario('upload: a file appears at the destination mid-transfer - not overwritten, no leftovers', REPS, async (r) => {
    const name = `race-new-${r}.bin`, dir = `${PHONE}/race`
    freshRemote(`${dir}/${name}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    await bytes(id, 20 << 20)
    sh(`echo racer > ${q(`${dir}/${name}`)}`)
    const t = await terminal(id); const j = await job(id)
    assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'dest-appeared', `code ${j.failureCode}: ${j.failureMessage}`)
    assert.equal(phoneRead(`${dir}/${name}`).trim(), 'racer')
    assert.equal(phoneLeftovers(dir), '')
  })
  await scenario('upload: replacing an existing file the user approved - replaced, verified, no parked copy left', REPS, async (r) => {
    const name = `race-replace-${r}.bin`, dir = `${PHONE}/race`
    sh(`echo old > ${q(`${dir}/${name}`)}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    const t = await terminal(id); assert.equal(t.status, 'done', t.error)
    assert.equal(phoneHash(`${dir}/${name}`), MID.sha256)
    assert.equal(phoneLeftovers(dir), '')
  })
  await scenario('upload: the file to be replaced is edited mid-transfer - not overwritten, edit preserved, no leftovers', REPS, async (r) => {
    const name = `race-edit-${r}.bin`, dir = `${PHONE}/race`
    sh(`echo old > ${q(`${dir}/${name}`)}`)
    const id = await up(path.join(FX, MID.path), dir, name)
    await bytes(id, 20 << 20)
    sh(`echo edited-meanwhile >> ${q(`${dir}/${name}`)}`)
    const t = await terminal(id); const j = await job(id)
    assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'dest-changed', `code ${j.failureCode}: ${j.failureMessage}`)
    assert.match(phoneRead(`${dir}/${name}`), /edited-meanwhile/)
    assert.equal(phoneLeftovers(dir), '')
  })
  await scenario('download: a file appears at the destination mid-transfer - not overwritten, no .part left', REPS, async (r) => {
    const name = `race-dl-${r}.bin`
    const id = await dl(`${PHONE}/src/base-300MB.bin`, name)
    await bytes(id, 20 << 20)
    fs.writeFileSync(path.join(downloads(), name), 'racer')
    const t = await terminal(id); const j = await job(id)
    assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'dest-appeared')
    assert.equal(fs.readFileSync(path.join(downloads(), name), 'utf8'), 'racer')
    assert.deepEqual(fs.readdirSync(downloads()).filter(n => n.includes('.part-') || n.includes('.droidwire-')), [])
    fs.rmSync(path.join(downloads(), name))
  })
}

if (ONLY.has('diskfull')) {
  const img = path.join(root, 'dwf7.dmg'), mnt = path.join(root, 'mnt')
  fs.mkdirSync(mnt)
  execFileSync('hdiutil', ['create', '-size', '900m', '-fs', 'APFS', '-volname', 'DWF7', '-ov', img], { stdio: 'ignore', timeout: 120_000 })
  execFileSync('hdiutil', ['attach', img, '-mountpoint', mnt, '-nobrowse'], { stdio: 'ignore', timeout: 120_000 })
  const free = () => { const s = fs.statfsSync(mnt); return Number(s.bavail) * Number(s.bsize) }
  const fill = (name, bytes) => bytes < 1048576 ? undefined : fs.writeFileSync(path.join(mnt, name), Buffer.alloc(0)) || execFileSync('/bin/dd', ['if=/dev/zero', `of=${path.join(mnt, name)}`, 'bs=1m', `count=${Math.floor(bytes / 1048576)}`], { stdio: 'ignore', timeout: 120_000 })
  try {
    await call('setDownloadDir', mnt)
    await scenario('Mac volume too small (disk full before copying): refused at once with no data written, restarts after space is freed', REPS, async (r, notes) => {
      fill(`filler-${r}`, Math.max(1, free() - 200 * 1048576))
      notes.push(`free before: ${(free() / 1048576).toFixed(0)} MB, file needs 300 MB`)
      const name = `full-${r}.bin`
      const id = await dl(`${PHONE}/src/base-300MB.bin`, name)
      const t = await terminal(id, 60_000); const j = await job(id)
      assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'no-space', `code ${j.failureCode}`)
      assert.deepEqual(fs.readdirSync(mnt).filter(n => !n.startsWith('filler') && !n.startsWith('.')), [], 'no partial file')
      fs.rmSync(path.join(mnt, `filler-${r}`))
      await call('queueRetry', id)
      const t2 = await terminal(id); assert.equal(t2.status, 'done', t2.error)
      assert.equal(sha256File(path.join(mnt, name)), MID.sha256)
      fs.rmSync(path.join(mnt, name))
    })
    await scenario('Mac volume fills up in the middle of a copy: failed no-space, partial removed, existing destination untouched', 2, async (r, notes) => {
      const name = `fillmid-${r}.bin`
      fs.writeFileSync(path.join(mnt, name), 'previous contents'); fs.utimesSync(path.join(mnt, name), 1000, 1000)
      assert.ok(free() > 360 * 1048576, `volume too small for this test (${(free() / 1048576).toFixed(0)} MB free)`)
      fill(`pad-${r}`, free() - 340 * 1048576)
      const id = await dl(`${PHONE}/src/base-300MB.bin`, name)
      await bytes(id, 40 << 20)
      try { fill(`eat-${r}`, free() - 1048576) } catch { /* the volume is full: expected */ }
      const t = await terminal(id, 120_000); const j = await job(id)
      notes.push(`classified as ${j.state}/${j.failureCode}: "${(j.failureMessage ?? '').slice(0, 80)}"`)
      assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'no-space', `code ${j.failureCode}`)
      assert.equal(fs.readFileSync(path.join(mnt, name), 'utf8'), 'previous contents')
      assert.deepEqual(fs.readdirSync(mnt).filter(n => n.includes('.part-') || n.includes('.droidwire-')), [])
      for (const f of [`pad-${r}`, `eat-${r}`, name]) fs.rmSync(path.join(mnt, f), { force: true })
    })
  } finally {
    await call('setDownloadDir', downloads()).catch(() => {})
    execFileSync('hdiutil', ['detach', mnt, '-force'], { stdio: 'ignore', timeout: 60_000 })
  }
}


if (ONLY.has('zip')) {
  // Folder (ZIP) downloads. Sources are generated folders on the phone: the 200 small files and the hostile-name files
  // uploaded by the "names" scenario, plus a "big" folder made on the phone by copying the 300 MB fixture twice.
  const Z = `${PHONE}/zipsrc`
  const tmpRoot = process.env.TMPDIR || os.tmpdir()
  const scratch = () => fs.readdirSync(tmpRoot).filter(n => n.startsWith('droidwire-zip-'))
  const bigReady = () => { sh(`mkdir -p ${Z}/big && cp -n ${PHONE}/src/base-300MB.bin ${Z}/big/a.bin; cp -n ${PHONE}/src/base-300MB.bin ${Z}/big/b.bin`) }
  const unzipTo = (zip, dir) => { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); execFileSync('/usr/bin/unzip', ['-q', zip, '-d', dir], { timeout: 300_000 }) }
  const zipDest = name => path.join(downloads(), `${name}.zip`)
  const clean = name => fs.rmSync(zipDest(name), { force: true })
  const noTemps = () => assert.deepEqual(fs.readdirSync(downloads()).filter(n => n.includes('.droidwire-') || n.includes('.part-')), [], 'temp or parked file left in the downloads folder')
  if (!phoneExists(`${PHONE}/tree/small`)) { console.log('zip: tree/small is missing on the phone (run the "names" scenario first)'); }
  bigReady()

  await scenario('ZIP completion: 200 small files, hostile names and a 600 MB folder - archive is valid and every member hash matches the manifest', 1, async (_r, notes) => {
    const small = manifest.items.filter(i => i.path.startsWith('small/') && Number(i.path.match(/f(\d+)\.dat/)[1]) < 200)
    clean('small')
    let id = await dl(`${PHONE}/tree/small`, 'small.zip', 'folder'); let t = await terminal(id, 10 * 60_000)
    assert.equal(t.status, 'done', t.error)
    const dir = path.join(root, 'unz-small'); unzipTo(zipDest('small'), dir)
    for (const i of small) assert.equal(sha256File(path.join(dir, 'small', ...i.path.split('/').slice(1))), i.sha256, i.path)
    notes.push(`small.zip: ${small.length}/${small.length} members match the manifest`)
    clean('names')
    id = await dl(`${PHONE}/tree/names`, 'names.zip', 'folder'); t = await terminal(id, 10 * 60_000)
    assert.equal(t.status, 'done', t.error)
    const nd = path.join(root, 'unz-names'); unzipTo(zipDest('names'), nd)
    const have = fs.readdirSync(path.join(nd, 'names')), want = manifest.items.filter(i => i.path.startsWith('names/') && !/["*:<>?\\|\x00-\x1f]/.test(path.posix.basename(i.path)))
    for (const i of want) assert.ok(have.includes(path.posix.basename(i.path).normalize('NFC')) || have.includes(path.posix.basename(i.path)), `missing ${i.path}`)
    notes.push(`names.zip: ${want.length} hostile-name files present`)
    clean('big')
    id = await dl(`${Z}/big`, 'big.zip', 'folder'); t = await terminal(id, 15 * 60_000)
    assert.equal(t.status, 'done', t.error)
    execFileSync('/usr/bin/unzip', ['-tq', zipDest('big')], { timeout: 300_000 })
    const bd = path.join(root, 'unz-big'); unzipTo(zipDest('big'), bd)
    for (const f of ['a.bin', 'b.bin']) assert.equal(sha256File(path.join(bd, 'big', f)), MID.sha256)
    const j = await job(id); assert.equal(j.state, 'completed'); assert.equal(j.verify, 'none', 'a zip must not claim content verification')
    notes.push('big.zip: unzip -t ok, both 300 MB members match the manifest hash; job verify=none (archive created, contents not verified by the app)')
    noTemps(); ['small', 'names', 'big'].forEach(clean)
  }, 25 * 60_000)

  await scenario('ZIP conflicts: replace of an approved archive, a file appearing mid-transfer, an edit mid-transfer', REPS > 3 ? 3 : REPS, async (r, notes) => {
    clean('big')
    // (a) approved replace of an existing archive
    fs.writeFileSync(zipDest('big'), 'old archive'); fs.utimesSync(zipDest('big'), 1000, 1000)
    let id = await dl(`${Z}/big`, 'big.zip', 'folder'); let t = await terminal(id, 15 * 60_000)
    assert.equal(t.status, 'done', `replace: ${t.error}`)
    execFileSync('/usr/bin/unzip', ['-tq', zipDest('big')], { timeout: 300_000 }); noTemps(); clean('big')
    // (b) a file appears at the destination while the archive is being built
    id = await dl(`${Z}/big`, 'big.zip', 'folder'); await bytes(id, 30 << 20)
    fs.writeFileSync(zipDest('big'), 'racer')
    t = await terminal(id, 15 * 60_000); let j = await job(id)
    assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'dest-appeared', `code ${j.failureCode}`)
    assert.equal(fs.readFileSync(zipDest('big'), 'utf8'), 'racer'); noTemps(); clean('big')
    // (c) the archive the user agreed to replace is edited while the new one is being built
    fs.writeFileSync(zipDest('big'), 'old archive'); fs.utimesSync(zipDest('big'), 1000, 1000)
    id = await dl(`${Z}/big`, 'big.zip', 'folder'); await bytes(id, 30 << 20)
    fs.writeFileSync(zipDest('big'), 'edited by the user, longer than before')
    t = await terminal(id, 15 * 60_000); j = await job(id)
    assert.equal(t.status, 'error'); assert.equal(j.failureCode, 'dest-changed', `code ${j.failureCode}`)
    assert.equal(fs.readFileSync(zipDest('big'), 'utf8'), 'edited by the user, longer than before'); noTemps(); clean('big')
    if (r === 1) notes.push('replace ok; racer kept (dest-appeared); user edit kept (dest-changed); no temp or parked files')
  }, 20 * 60_000)

  await scenario('ZIP cancellation mid-transfer: cancelled, no archive, no temp file, no scratch folder left', REPS > 3 ? 3 : REPS, async (r, notes) => {
    clean('big'); const before = scratch().length
    const id = await dl(`${Z}/big`, 'big.zip', 'folder'); await bytes(id, 40 << 20)
    const t0 = Date.now(); await call('queueCancel', id)
    const t = await terminal(id, 120_000)
    assert.equal(t.status, 'cancelled', `${t.status} ${t.error ?? ''}`)
    await sleep(1500)
    assert.equal(fs.existsSync(zipDest('big')), false); noTemps()
    assert.equal(scratch().length, before, 'scratch folder left in the temp directory')
    assert.equal((await job(id)).state, 'cancelled')
    if (r === 1) notes.push(`stopped in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    await call('queueDismiss', id)
  }, 10 * 60_000)

  await scenario('ZIP crash (SIGKILL) mid-transfer: interrupted on relaunch, nothing published, restart rebuilds a valid archive', REPS > 3 ? 3 : REPS, async (r, notes) => {
    clean('big'); const before = scratch().length
    const id = await dl(`${Z}/big`, 'big.zip', 'folder'); await bytes(id, 40 << 20)
    await crash(); await launch()
    const j = await job(id)
    assert.equal(j.state, 'interrupted'); assert.equal(j.failureCode, 'crash'); assert.equal(j.tracked, false)
    assert.equal(fs.existsSync(zipDest('big')), false, 'nothing may be published by a crash'); noTemps()
    notes.push(`scratch folders in TMPDIR after the crash: ${scratch().length - before} (a killed process cannot clean its own scratch; the app removes ones older than a day at startup)`)
    await call('jobsRestart', id)
    const t = await terminal(id, 15 * 60_000); assert.equal(t.status, 'done', t.error)
    execFileSync('/usr/bin/unzip', ['-tq', zipDest('big')], { timeout: 300_000 })
    const bd = path.join(root, `unz-crash-${r}`); unzipTo(zipDest('big'), bd)
    for (const f of ['a.bin', 'b.bin']) assert.equal(sha256File(path.join(bd, 'big', f)), MID.sha256)
    noTemps(); clean('big')
    for (const d of scratch().slice(before)) fs.rmSync(path.join(tmpRoot, d), { recursive: true, force: true }) // our own test debris
  }, 20 * 60_000)
}

if (ONLY.has('unplug')) {
  await scenario('PHYSICAL unplug of the USB cable during a 2 GB upload, then replug: interrupted, restart completes, hash matches', 1, async (_r, notes) => {
    const name = 'unplug-2GB.bin', dir = `${PHONE}/up`
    freshRemote(`${dir}/${name}`)
    const id = await up(path.join(FX, BIG.path), dir, name)
    await bytes(id, 100 << 20)
    console.log('\n>>> UNPLUG_NOW: transfer is running; pull the USB cable out now <<<')
    await notify('UNPLUG the USB cable NOW (a 2 GB upload is running). Wait about 10 seconds, then plug it back in.')
    const t = await terminal(id, 240_000)
    const j = await job(id)
    notes.push(`classified as ${j.state}/${j.failureCode}: "${(j.failureMessage ?? '').slice(0, 80)}"`)
    assert.equal(t.status, 'error'); assert.equal(j.state, 'interrupted', `state ${j.state}`)
    console.log('>>> REPLUG_NOW: plug the cable back in and accept any prompt on the phone <<<')
    await notify('The cable is detected as unplugged. Plug it back in now and accept any prompt on the phone.')
    for (let i = 0; i < 180; i++) { if (execFileSync(ADB, ['devices'], { encoding: 'utf8', timeout: 20_000 }).includes(`${SERIAL}\tdevice`)) break; await sleep(1000) }
    await sleep(2500)
    await call('queueRetry', id)
    const t2 = await terminal(id); assert.equal(t2.status, 'done', t2.error)
    assert.equal(phoneHash(`${dir}/${name}`), BIG.sha256)
    assert.equal(phoneLeftovers(dir), '')
  })
}

if (argv.includes('--cleanup-phone')) {
  if (phoneExists(`${PHONE}/.droidwire-f7-marker`)) { sh(`rm -rf ${q(PHONE)}`); console.log(`removed ${PHONE} from the phone`) }
}
run.finishedAt = new Date().toISOString(); save()
if (S) await S.app.close().catch(() => {})
fs.rmSync(root, { recursive: true, force: true })
const failed = run.scenarios.reduce((n, s) => n + s.failures.length, 0) + (run.blocked ? 1 : 0)
console.log(`\n${run.scenarios.map(s => `${s.passed}/${s.attempted}${s.blocked ? ` (${s.blocked} blocked)` : ''}  ${s.name}`).join('\n')}\n\nrecord: ${OUT}`)
await notify(`Run finished: ${summary()}.`)
process.exit(failed ? 1 : 0)
