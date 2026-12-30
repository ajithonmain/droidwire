// Focus-transition smoke for the companion bar: a regular (non-accessory) Electron app, the real companion window handle and
// controller, and a synthetic fixture standing in for scrcpy. Records whether the bar survives the app being deactivated by the
// fixture taking focus, and being reactivated. No phone, adb or supervisor involved.
import { app, BrowserWindow } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createCompanion } from '../../src/main/lib/mirror-companion.ts'
import { createNodeWinSpawn, startWinHelper } from '../../src/main/lib/mirror-win-helper.ts'
import { nodeWinHelperFs, validateWinHelperPath } from '../../src/main/lib/mirror-win-pin.ts'
import { createCompanionWindowHandle, displaysInfo } from '../../src/main/companion-window.ts'

const [fixturePath, dwwinPath, layersPath, outJson] = process.argv.slice(-4)
app.on('window-all-closed', () => { /* the smoke ends itself */ })
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const result: Record<string, unknown> = { steps: [] as unknown[] }
const step = (name: string, data: unknown): void => { (result.steps as unknown[]).push({ name, data }); try { writeFileSync(outJson, JSON.stringify(result, null, 2)) } catch { /* final write reports */ } }

async function main(): Promise<void> {
  await app.whenReady()
  // deliberately no app.dock.hide(): production Droidwire is a regular app
  const win = new BrowserWindow({ width: 500, height: 300, show: true })
  await win.loadURL('about:blank')
  app.focus({ steal: true })
  const regular = process.env.FOCUS_SMOKE_REGULAR === '1'
  const fx = regular ? spawn('/bin/sh', ['-c', 'exec "$0" --regular', fixturePath], { stdio: ['pipe', 'pipe', 'ignore'] }) : spawn(fixturePath, [], { stdio: ['pipe', 'pipe', 'ignore'] })
  const fxPid = await new Promise<number>((resolve, reject) => {
    let buf = ''
    const t = setTimeout(() => reject(new Error('fixture timeout')), 8000)
    fx.stdout.on('data', (d: Buffer) => { buf += d.toString(); const m = /READY (\d+)/.exec(buf); if (m) { clearTimeout(t); resolve(Number(m[1])) } })
  })
  const fx2 = spawn(fixturePath, regular ? ['--regular'] : [], { stdio: ['pipe', 'pipe', 'ignore'] })
  const otherPid = await new Promise<number>((resolve, reject) => {
    let buf = ''
    const t = setTimeout(() => reject(new Error('fixture2 timeout')), 8000)
    fx2.stdout.on('data', (d: Buffer) => { buf += d.toString(); const m = /READY (\d+)/.exec(buf); if (m) { clearTimeout(t); resolve(Number(m[1])) } })
  })
  const v = validateWinHelperPath(dwwinPath, nodeWinHelperFs())
  if (!v.ok) throw new Error(v.reason)
  let lastFront: number | null = -1
  const raw = startWinHelper(createNodeWinSpawn(), { executable: v.path, pid: fxPid, intervalMs: 100 })
  raw.onSample(x => { if (x.kind === 'win') lastFront = x.frontPid })
  const bar = createCompanionWindowHandle()
  const target = { sessionId: 's1', pid: fxPid }
  const comp = createCompanion({
    target: () => target,
    startHelper: pid => startWinHelper(createNodeWinSpawn(), { executable: v.path, pid, intervalMs: 100 }),
    bar, displays: displaysInfo, ownPid: process.pid, log: m => step('log', m),
  })
  const barWin = (): BrowserWindow | undefined => BrowserWindow.getAllWindows().find(w => bar.isCompanionWindow(w))
  const snap = (name: string): void => {
    const w = barWin()
    step(name, {
      appActive: BrowserWindow.getFocusedWindow() !== null,
      barVisible: w ? w.isVisible() : null,
      layers: spawnSync(layersPath, [String(process.pid)], { encoding: 'utf8' }).stdout.trim().split('\n').filter(l => l.includes('h=44')),
      state: comp.state(), dwwinFront: lastFront, fixturePid: fxPid, otherPid, ownPid: process.pid, lsappinfo: spawnSync('/usr/bin/lsappinfo', ['front'], { encoding: 'utf8' }).stdout.trim(),
    })
  }
  comp.reconcile()
  fx.stdin.write('ACTIVATE\n'); await sleep(1500); snap('1-fixture-front')
  await sleep(2000); snap('2-fixture-front-later')
  app.focus({ steal: true }); await sleep(1500); snap('3-droidwire-front')
  fx.stdin.write('ACTIVATE\n'); await sleep(1500); snap('4-fixture-front-again')
  await sleep(2000); snap('5-fixture-front-later')
  fx.stdin.write('SECOND\n'); await sleep(1500); snap('5b-second-window-same-owner')
  fx.stdin.write('ACTIVATE\n'); await sleep(1000); snap('5c-second-window-activated')
  fx2.stdin.write('ACTIVATE\n'); await sleep(1500); snap('6-other-front')
  fx.stdin.write('ACTIVATE\n'); await sleep(1500); snap('7-fixture-front-after-other')
  await comp.shutdown(); await raw.stop().catch(() => null); fx.stdin.end(); fx2.stdin.end()
  app.exit(0)
}
main().catch(err => { step('error', String(err instanceof Error ? err.stack : err)); app.exit(1) })
