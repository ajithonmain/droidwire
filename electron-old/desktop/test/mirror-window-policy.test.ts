// Regression coverage for the companion bar's window-count policy: the bar must not count as a real window for the
// last-window mirror stop or for the Dock activate path. Fakes only; plus structural checks that the product code uses it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { installLastRealWindowGuard, needsMainWindow, realWindows } from '../src/main/lib/mirror-window-policy.ts'

class FakeWin extends EventEmitter {
  destroyed = false
  readonly name: string
  constructor(name: string) { super(); this.name = name }
  isDestroyed(): boolean { return this.destroyed }
}
class FakeApp extends EventEmitter {
  windows: FakeWin[] = []
  create(name: string): FakeWin {
    const w = new FakeWin(name)
    this.windows.push(w)
    this.emit('browser-window-created', {}, w)
    return w
  }
  /** Electron removes the window from getAllWindows() before it emits 'closed'. */
  close(w: FakeWin): void {
    w.destroyed = true
    this.windows = this.windows.filter(x => x !== w)
    w.emit('closed')
  }
}
const isBar = (w: FakeWin): boolean => w.name === 'bar'

function rig() {
  const app = new FakeApp()
  let stops = 0
  installLastRealWindowGuard(app, () => app.windows, isBar, () => { stops++ })
  return { app, stops: () => stops }
}

test('closing the only real window while the bar is alive stops the mirror', () => {
  const r = rig()
  const main = r.app.create('main'); r.app.create('bar')
  r.app.close(main)
  assert.equal(r.stops(), 1)
})

test('closing the bar while a real window remains does not stop the mirror', () => {
  const r = rig()
  r.app.create('main'); const bar = r.app.create('bar')
  r.app.close(bar)
  assert.equal(r.stops(), 0)
})

test('one of two real windows closing does not stop the mirror; the last one does', () => {
  const r = rig()
  const a = r.app.create('main'); const b = r.app.create('main'); r.app.create('bar')
  r.app.close(a)
  assert.equal(r.stops(), 0)
  r.app.close(b)
  assert.equal(r.stops(), 1)
})

test('the bar closing after the last real window repeats the (idempotent) stop and nothing else', () => {
  const r = rig()
  const main = r.app.create('main'); const bar = r.app.create('bar')
  r.app.close(main)
  r.app.close(bar)
  assert.equal(r.stops(), 2)
})

test('without a bar the guard still works and a window created later is also watched', () => {
  const r = rig()
  const first = r.app.create('main')
  const second = r.app.create('main')
  r.app.close(first)
  assert.equal(r.stops(), 0)
  r.app.close(second)
  assert.equal(r.stops(), 1)
})

test('a destroyed window never counts, even if it is still in the list', () => {
  const a = new FakeWin('main'); a.destroyed = true
  const bar = new FakeWin('bar')
  assert.deepEqual(realWindows([a, bar], isBar), [])
  assert.equal(needsMainWindow([a, bar], isBar), true)
})

test('activate: the bar alone is not a window, a real window is', () => {
  const main = new FakeWin('main'); const bar = new FakeWin('bar')
  assert.equal(needsMainWindow([], isBar), true)
  assert.equal(needsMainWindow([bar], isBar), true, 'a Dock click recreates the main window although the bar still exists')
  assert.equal(needsMainWindow([bar, main], isBar), false)
  assert.equal(needsMainWindow([main], isBar), false)
})

test('the product code uses the policy: no raw window-count checks for activate or the last-window guard', () => {
  const read = (p: string): string => fs.readFileSync(path.resolve(import.meta.dirname, '..', p), 'utf8')
  const index = read('src/main/index.ts')
  assert.match(index, /if \(needsMainWindowNow\(\)\) createWindow\(\)/)
  const windows = read('src/main/windows.ts')
  assert.match(windows, /needsMainWindow\(BrowserWindow\.getAllWindows\(\), isAuxiliaryWindow\)/)
  assert.doesNotMatch(index, /getAllWindows\(\)\.length\s*===\s*0/)
  const mirror = read('src/main/ipc/mirror.ts')
  assert.match(mirror, /installLastRealWindowGuard\(app, \(\) => BrowserWindow\.getAllWindows\(\), x => w\.isCompanionWindow\(x\), \(\) => \{ void controller\.stopForLastWindow\(\) \}\)/)
  assert.doesNotMatch(mirror, /browser-window-created/)
  assert.match(mirror, /setAuxiliaryWindowPredicate\(x => w\.isCompanionWindow\(x\)\)/)
})
