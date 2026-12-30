// Electron main for the companion visual smoke (run through driver-companion-smoke.mjs after `npm run build`). It uses the
// real companion window, preload, page, pinned dwwin helper and controller, with a synthetic fixture window standing in
// for scrcpy. No phone, adb, supervisor or app mirror is involved; the nav handler records calls instead of sending keys.
import { app, BrowserWindow, ipcMain } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createCompanion } from '../../src/main/lib/mirror-companion.ts'
import { COMPANION_NAV_CHANNEL, handleCompanionNav, isValidCompanionSender } from '../../src/main/lib/mirror-companion-ipc.ts'
import { createNodeWinSpawn, startWinHelper } from '../../src/main/lib/mirror-win-helper.ts'
import type { WinEnd } from '../../src/main/lib/mirror-win-helper.ts'
import { nodeWinHelperFs, validateWinHelperPath } from '../../src/main/lib/mirror-win-pin.ts'
import { createCompanionWindowHandle, displaysInfo } from '../../src/main/companion-window.ts'

const [fixturePath, dwwinPath, layersPath, outJson, outPng] = process.argv.slice(-5)
app.on('window-all-closed', () => { /* the smoke ends itself */ })
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const result: Record<string, unknown> = { steps: [] as unknown[] }
const step = (name: string, data: unknown): void => {
  (result.steps as unknown[]).push({ name, data })
  try { writeFileSync(outJson, JSON.stringify(result, null, 2)) } catch { /* the final write reports it */ }
}
process.on('uncaughtException', e => step('uncaught', String(e.stack ?? e)))
process.on('unhandledRejection', e => step('unhandled', String(e)))

/** One dwwin sample for any pid, read from a short-lived second helper. */
function sampleOf(pid: number): Promise<string> {
  return new Promise(resolve => {
    const h = startWinHelper(createNodeWinSpawn(), { executable: dwwinPath, pid, intervalMs: 50, maxSamples: 2 })
    let last = 'no-sample'
    h.onSample(s => { last = JSON.stringify(s) })
    h.onEnd(() => resolve(last))
  })
}

async function main(): Promise<void> {
  await app.whenReady()
  app.dock?.hide()
  const checked = validateWinHelperPath(dwwinPath, nodeWinHelperFs())
  step('pin-check', checked.ok)
  if (!checked.ok) throw new Error(checked.reason)

  const fx = spawn(fixturePath, [], { stdio: ['pipe', 'pipe', 'ignore'] })
  const fxPid = await new Promise<number>((resolve, reject) => {
    let buf = ''
    const t = setTimeout(() => reject(new Error('fixture timeout')), 8000)
    fx.stdout.on('data', (d: Buffer) => { buf += d.toString(); const m = /READY (\d+)/.exec(buf); if (m) { clearTimeout(t); resolve(Number(m[1])) } })
  })
  step('fixture', { pid: fxPid })

  let target: { sessionId: string; pid: number } | null = { sessionId: 's1', pid: fxPid }
  const bar = createCompanionWindowHandle()
  const ends: WinEnd[] = []
  const navCalls: Array<[string, string]> = []
  const comp = createCompanion({
    target: () => target,
    startHelper: pid => {
      const v = validateWinHelperPath(dwwinPath, nodeWinHelperFs())
      if (!v.ok) throw new Error(v.reason)
      const h = startWinHelper(createNodeWinSpawn(), { executable: v.path, pid, intervalMs: 100 })
      h.onEnd(e => ends.push(e))
      return h
    },
    bar, displays: displaysInfo, ownPid: process.pid, log: m => step('log', m),
  })
  ipcMain.handle(COMPANION_NAV_CHANNEL, (e, action, ...rest) => handleCompanionNav(action, rest.length, {
    validSender: () => isValidCompanionSender({
      senderId: e.sender.id, companionId: bar.webContentsId(),
      isMainFrame: e.senderFrame !== null && e.senderFrame === e.sender.mainFrame, frameUrl: e.senderFrame?.url ?? '', allowedUrls: bar.allowedUrls(),
    }),
    boundSessionId: () => comp.boundSessionId(),
    nav: async (id, a) => { navCalls.push([id, a]); return { ok: true as const, value: { action: a } } },
  }))
  const barWindows = (): BrowserWindow[] => BrowserWindow.getAllWindows().filter(w => bar.isCompanionWindow(w))

  comp.reconcile()
  await sleep(1200)
  // phase A: the fixture is not the frontmost app, so the bar must stay hidden (fail closed)
  step('A-hidden-when-not-frontmost', { barWindows: barWindows().length, visible: barWindows().some(w => w.isVisible()), state: comp.state() })

  fx.stdin.write('ACTIVATE\n')
  await sleep(1500)
  const w = barWindows()[0]
  step('B-shown-when-frontmost', { visible: !!w && w.isVisible(), bounds: w?.getBounds(), focusable: w ? w.isFocusable() : null, alwaysOnTop: w ? w.isAlwaysOnTop() : null })
  step('B-fixture-bounds', await sampleOf(fxPid))
  step('B-bar-window-layers', spawnSync(layersPath, [String(process.pid)], { encoding: 'utf8' }).stdout.trim())
  if (w) {
    const img = await w.webContents.capturePage()
    writeFileSync(outPng, img.toPNG())
    step('B-page-state', await w.webContents.executeJavaScript(`JSON.stringify({ api: Object.keys(window.companion || {}), buttons: [...document.querySelectorAll('button')].map(b => b.dataset.action), node: typeof require, process: typeof process })`))
    await w.webContents.executeJavaScript(`document.querySelector('[data-action=home]').click()`)
    await sleep(300)
    await w.webContents.executeJavaScript(`document.querySelector('[data-action=back]').click()`)
    await sleep(300)
    step('B-nav-calls', navCalls)
    // a window that is not the bar cannot use the channel
    const other = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
    await other.loadURL('about:blank')
    const forged = await other.webContents.executeJavaScript(`typeof window.companion`)
    step('B-other-window-has-no-api', forged)
    other.destroy()
  }

  fx.stdin.write('MOVE\n')
  await sleep(1500)
  step('C-fixture-after-move', await sampleOf(fxPid))
  step('C-bar-window-layers', spawnSync(layersPath, [String(process.pid)], { encoding: 'utf8' }).stdout.trim())

  target = null
  comp.reconcile()
  await sleep(1500)
  step('D-after-session-end', { barWindows: barWindows().length, helperEnds: ends.map(e => e.reason), state: comp.state(), bound: comp.boundSessionId() })
  const pg = spawnSync('pgrep', ['-f', dwwinPath], { encoding: 'utf8' })
  step('D-leftover-dwwin-pids', pg.stdout.trim())

  await comp.shutdown()
  fx.stdin.end()
  writeFileSync(outJson, JSON.stringify(result, null, 2))
  app.exit(0)
}

main().catch(err => {
  step('error', String(err instanceof Error ? err.stack : err))
  try { writeFileSync(outJson, JSON.stringify(result, null, 2)) } catch { /* nothing more to do */ }
  app.exit(1)
})
