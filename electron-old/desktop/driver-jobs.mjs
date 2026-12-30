// Persistent-jobs check against the real app (no phone needed).
//
//   npm run build && env -u ELECTRON_RUN_AS_NODE node driver-jobs.mjs          the built dev bundle
//   env -u ELECTRON_RUN_AS_NODE node driver-jobs.mjs --app release/mac-arm64/Droidwire.app    the PACKAGED app
//
// Seeds a throwaway profile with a job a "crashed" process left running, an interrupted upload and a completed job,
// then launches the app twice on that profile. Proves, inside the real Electron runtime (packaged or not):
//   * node:sqlite opens, migrates and reports itself through jobs:status
//   * startup recovery turns the running job into an honest "interrupted" and removes its temp file
//   * the unfinished jobs are shown in the UI, with no restart offered while their phone is absent
//   * a normal quit and relaunch keeps them; discarding one removes only that one
// It cannot restart a transfer: that needs a phone (docs/HARDWARE-CHECKLIST.md).
import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { openJobStore } from './src/main/jobs/store.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const argv = process.argv.slice(2)
const appArg = argv.indexOf('--app') >= 0 ? path.resolve(argv[argv.indexOf('--app') + 1]) : null
const shotDir = process.env.DROIDWIRE_SHOT_DIR ?? path.join(os.tmpdir(), 'droidwire-shots')
fs.mkdirSync(shotDir, { recursive: true })

const executablePath = appArg ? path.join(appArg, 'Contents', 'MacOS', 'Droidwire') : require('electron')
const launchArgs = appArg ? [] : [path.join(here, 'out', 'main', 'index.js')]

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-jobs-smoke-'))
const profile = path.join(root, 'profile')
const home = path.join(root, 'home')
fs.mkdirSync(profile); fs.mkdirSync(home)

const failures = []
const check = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ok   ${name}`),
  err => { failures.push(name); console.log(`  FAIL ${name}: ${err.message}`) },
)

// --- seed ---------------------------------------------------------------------------
const now = Date.now()
const tempLeft = path.join(root, 'half.bin.part-dl-seed-running')
fs.writeFileSync(tempLeft, 'partial bytes from a process that died')
const base = {
  origin: 'ui', batchId: null, deviceTransport: 'adb', deviceConn: 'SEED', deviceId: 'adb:hw:SEEDED', deviceLabel: 'Seeded Phone',
  sourceFp: { size: 100, mtime: 1 }, destExisted: false, destFp: null, conflict: 'none', publishProof: null, backupPath: null, bytesTotal: 100, bytesDone: 40, attempts: 1,
  failureCode: null, failureMessage: null, verify: 'none', createdAt: now - 5000, updatedAt: now - 5000, finishedAt: null,
}
{
  const { store } = openJobStore(path.join(profile, 'jobs'))
  store.insert({ ...base, id: 'dl-seed-running', kind: 'pull', state: 'running', sourcePath: '/sdcard/DCIM/big video.mp4', destPath: path.join(root, 'big video.mp4'), tempPath: tempLeft })
  store.insert({ ...base, id: 'ul-seed-interrupted', kind: 'push', state: 'interrupted', failureCode: 'device-disconnected', failureMessage: 'The phone disconnected during the transfer', sourcePath: path.join(root, 'report.pdf'), destPath: '/sdcard/Download/report.pdf', tempPath: null })
  store.insert({ ...base, id: 'dl-seed-queued', kind: 'pull', state: 'queued', attempts: 0, bytesDone: 0, sourceFp: null, sourcePath: '/sdcard/Movies/queued clip.mp4', destPath: path.join(root, 'queued clip.mp4'), tempPath: null })
  store.insert({ ...base, id: 'dl-seed-done', kind: 'pull', state: 'completed', verify: 'size', sourcePath: '/sdcard/a.jpg', destPath: path.join(root, 'a.jpg'), tempPath: null, finishedAt: now - 4000 })
  store.close()
}

async function launch() {
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8', DROIDWIRE_OFFLINE: '1' }
  const app = await electron.launch({ executablePath, args: [...launchArgs, `--user-data-dir=${profile}`], env, timeout: 30_000 })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForTimeout(2500)
  return { app, page }
}

console.log(`Launching ${appArg ? 'PACKAGED app' : 'built bundle'} (first launch: recovery)...`)
{
  const { app, page } = await launch()
  const status = await page.evaluate(() => window.droidwire.jobsStatus())
  const list = await page.evaluate(() => window.droidwire.jobsList())
  const byId = Object.fromEntries(list.map(j => [j.id, j]))

  await check('node:sqlite opens in this runtime and reports engine, SQLite version and schema', () => {
    assert.equal(status.engine, 'sqlite', JSON.stringify(status))
    assert.match(status.sqliteVersion, /^3\.\d+\.\d+/)
    assert.equal(status.schemaVersion, 2)
    assert.equal(status.warning, null)
    console.log(`       ${JSON.stringify(status)}`)
  })
  await check('crash recovery: the job left running is now interrupted, never completed', () => {
    assert.equal(status.recoveredOnLaunch, 2)
    assert.equal(byId['dl-seed-running'].state, 'interrupted')
    assert.equal(byId['dl-seed-running'].failureCode, 'crash')
    assert.equal(byId['ul-seed-interrupted'].state, 'interrupted')
    assert.equal(byId['dl-seed-queued'].state, 'interrupted')
    assert.equal(byId['dl-seed-queued'].failureCode, 'not-started', 'a transfer that never started is recorded as such')
    assert.equal(byId['dl-seed-done'].state, 'completed')
  })
  await check('recovery removed the dead process\'s partial file', () => assert.equal(fs.existsSync(tempLeft), false))
  await page.screenshot({ path: path.join(shotDir, appArg ? 'jobs-packaged-pill.png' : 'jobs-pill.png') })
  await check('collapsed, transfers take one floating pill, not window space', async () => {
    const pill = page.getByRole('button', { name: /Transfers/ })
    const box = await pill.boundingBox()
    const win = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    assert.ok(box.height <= 34, `pill height ${box.height}`)
    assert.ok(box.x + box.width / 2 > win.width / 2, 'pill floats at the right, not a full-width bar')
    assert.match(await pill.innerText(), /Transfers\s+3/)
    assert.ok(box.width < 200, `pill is compact (${box.width}px)`)
  })
  await page.getByRole('button', { name: /Transfers/ }).click()
  await page.waitForTimeout(400)
  await check('opened, unfinished jobs show friendly reasons, one line each, and no restart without their phone', async () => {
    const text = await page.evaluate(() => document.body.innerText)
    assert.match(text, /Needs Attention/)
    assert.match(text, /big video\.mp4/)
    assert.match(text, /report\.pdf/)
    assert.match(text, /queued clip\.mp4/)
    assert.match(text, /Connect Seeded Phone/)
    assert.match(text, /Queued, but never started/)
    assert.equal(await page.getByRole('button', { name: 'Restart', exact: true }).count(), 0, 'no restart button without the phone')
    assert.ok(!/a\.jpg/.test(text), 'completed jobs are not listed as unfinished')
    const card = await page.getByRole('button', { name: /Transfers/ }).evaluate(el => el.parentElement.getBoundingClientRect().height)
    const win = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    assert.ok(card < win.height * 0.55, `card takes ${card}px of ${win.height}px`)
  })
  await page.screenshot({ path: path.join(shotDir, appArg ? 'jobs-packaged-recovered.png' : 'jobs-recovered.png') })
  await app.close() // normal quit
}

console.log('Relaunching on the same profile (normal quit, then persistence)...')
{
  const { app, page } = await launch()
  const list = await page.evaluate(() => window.droidwire.jobsList())
  await check('jobs survive a normal quit and relaunch with their state intact', () => {
    assert.deepEqual(list.map(j => `${j.id}:${j.state}`).sort(), ['dl-seed-done:completed', 'dl-seed-queued:interrupted', 'dl-seed-running:interrupted', 'ul-seed-interrupted:interrupted'])
  })
  await check('discarding one record removes only that one', async () => {
    const pillBtn = page.getByRole('button', { name: /Transfers/ })
    if ((await pillBtn.getAttribute('aria-expanded')) !== 'true') await pillBtn.click()
    await page.waitForTimeout(300)
    await page.getByRole('button', { name: 'Discard this record' }).first().click()
    await page.waitForTimeout(500)
    const after = await page.evaluate(() => window.droidwire.jobsList())
    assert.equal(after.length, 3)
    assert.equal(after.filter(j => j.state === 'interrupted').length, 2)
  })
  await app.close()
}

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) { console.log(`\n${failures.length} check(s) failed`); process.exit(1) }
console.log('\nAll persistent-jobs checks passed')
