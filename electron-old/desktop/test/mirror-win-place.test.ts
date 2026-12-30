import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BAR_HEIGHT, coversDisplay, displayForWindow, placeBar } from '../src/main/lib/mirror-win-place.ts'
import type { DisplayInfo, Rect } from '../src/main/lib/mirror-win-place.ts'

const R = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h })
// primary 1440x900 with a 25 px menu bar and a 70 px dock; a second display to the left (negative x) and one above (negative y)
const primary: DisplayInfo = { bounds: R(0, 0, 1440, 900), workArea: R(0, 25, 1440, 805) }
const left: DisplayInfo = { bounds: R(-1920, 0, 1920, 1080), workArea: R(-1920, 25, 1920, 1055) }
const above: DisplayInfo = { bounds: R(0, -1080, 1920, 1080), workArea: R(0, -1055, 1920, 1055) }

test('plain case with room below', () => {
  assert.deepEqual(placeBar(R(200, 100, 400, 500), [primary]), { x: 200, y: 600, w: 400, h: BAR_HEIGHT })
})

test('no room above the dock: the bar overlaps the window bottom instead of leaving the work area', () => {
  const r = placeBar(R(200, 100, 400, 740), [primary])
  assert.deepEqual(r, { x: 200, y: 830 - BAR_HEIGHT, w: 400, h: BAR_HEIGHT })
})

test('window partly beyond the right edge: bar is clamped into the work area', () => {
  const r = placeBar(R(1200, 100, 400, 500), [primary])
  assert.ok(r)
  assert.equal(r.w, 400)
  assert.equal(r.x, 1040)
})

test('display left of the primary uses negative coordinates', () => {
  assert.deepEqual(placeBar(R(-1500, 200, 400, 600), [primary, left]), { x: -1500, y: 800, w: 400, h: BAR_HEIGHT })
})

test('display above the primary uses negative y', () => {
  assert.deepEqual(placeBar(R(300, -900, 400, 600), [primary, above]), { x: 300, y: -300, w: 400, h: BAR_HEIGHT })
})

test('window straddling two displays uses the one holding most of it', () => {
  const win = R(-300, 100, 400, 600) // 300 px on the left display, 100 px on the primary
  assert.equal(displayForWindow(win, [primary, left]), left)
  const r = placeBar(win, [primary, left])
  assert.ok(r && r.x >= left.workArea.x && r.x + r.w <= left.workArea.x + left.workArea.w)
})

test('window mostly off-screen or on no display hides the bar', () => {
  assert.equal(placeBar(R(5000, 5000, 400, 600), [primary]), null)
  assert.equal(placeBar(R(1380, 100, 400, 600), [primary]), null) // only 60 of 400 px visible
  assert.equal(placeBar(R(100, 100, 400, 600), []), null)
})

test('fullscreen and display-covering windows hide the bar', () => {
  assert.equal(coversDisplay(R(0, 0, 1440, 900), primary), true)
  assert.equal(placeBar(R(0, 0, 1440, 900), [primary]), null)
  assert.equal(placeBar(R(-10, -10, 1500, 950), [primary]), null)
  assert.equal(coversDisplay(R(10, 10, 1000, 800), primary), false)
})

test('window wider than the work area is clamped to its width', () => {
  const small: DisplayInfo = { bounds: R(0, 0, 800, 600), workArea: R(0, 0, 800, 560) }
  const r = placeBar(R(-50, 20, 900, 400), [small])
  assert.ok(r)
  assert.equal(r.w, 800)
  assert.equal(r.x, 0)
})

test('work area too short for the bar, and non-finite or empty windows, hide the bar', () => {
  const tiny: DisplayInfo = { bounds: R(0, 0, 800, 600), workArea: R(0, 0, 800, 30) }
  assert.equal(placeBar(R(10, 10, 300, 400), [tiny]), null)
  for (const w of [R(NaN, 0, 300, 400), R(0, 0, 0, 400), R(0, 0, 300, -4), R(0, Infinity, 300, 400)]) assert.equal(placeBar(w, [primary]), null)
})

test('result is whole points', () => {
  const r = placeBar(R(200.4, 100.6, 400.2, 500.4), [primary])
  assert.ok(r)
  for (const v of [r.x, r.y, r.w, r.h]) assert.equal(v, Math.round(v))
})
