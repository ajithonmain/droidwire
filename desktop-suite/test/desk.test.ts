import test from 'node:test'
import assert from 'node:assert/strict'
import type { DeskApp, DeskWindow } from '../src/shared/types.ts'
import { findApps, menuSize, readPins, tasks } from '../src/renderer/lib/desk.ts'

const app = (pkg: string, name = pkg, single = false): DeskApp => ({ id: `${pkg}/.Main`, pkg, name, single })
const win = (id: number, pkg: string, title = ''): DeskWindow => ({ id, pkg, title, visible: true, focused: false, bounds: [0, 0, 1, 1] })

test('the taskbar shows pins in order, then open apps by age, each once', () => {
  const list = tasks([app('a'), app('b'), app('c')], [win(9, 'c'), win(5, 'b'), win(3, 'c')], ['b', 'gone', 'a'])
  assert.deepEqual(list.map(t => [t.app.pkg, t.windows.map(w => w.id)]), [['b', [5]], ['a', []], ['c', [3, 9]]])
})

test('a window of something without a launcher icon is not lost', () => {
  const [t] = tasks([], [win(1, 'com.x', 'Picker')], [])
  assert.deepEqual([t?.app.name, t?.app.id, t?.windows.length], ['Picker', '', 1])
})

test('pins: a few at first, an empty list stays empty, damage is left out', () => {
  assert.ok(readPins(null).length > 0)
  assert.deepEqual(readPins([]), [])
  assert.deepEqual(readPins(['a', 3, 'a', 'b']), ['a', 'b'])
})

test('the best match comes first, because Return opens it', () => {
  const all = [app('1', 'Google Maps'), app('2', 'Bitmap'), app('3', 'Maps Go'), app('4', 'Clock')]
  assert.deepEqual(findApps(all, ' map').map(a => a.pkg), ['3', '1', '2'])
  assert.equal(findApps(all, '').length, 4)
})

test('the menu grows with its windows', () => {
  assert.ok(menuSize(app('a'), 3).h > menuSize(app('a'), 1).h)
  assert.ok(menuSize(app('a', 'a', true), 1).h < menuSize(app('a'), 1).h)
})
