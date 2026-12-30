import test from 'node:test'
import assert from 'node:assert/strict'
import type { FileNode } from '../src/shared/types.ts'
import { ROOT, appName, byMonth, findContacts, folderLabel, inAlbum, isChatSound, numbered, phoneName, readLayouts, storageSlices } from '../src/renderer/lib/suite.ts'

const file = (path: string, modified = 0): FileNode => ({ name: path.split('/').pop() ?? '', path, size: 1, type: 'file', mimeType: 'image/jpeg', modified })

test('a package name becomes a readable app name', () => {
  assert.equal(appName('com.google.android.apps.maps'), 'Maps')
  assert.equal(appName('org.videolan.vlc'), 'Vlc')
  assert.equal(appName('com.example.photo_editor.pro'), 'Photo editor')
  assert.equal(appName('android'), 'Android')
})

test('the maker is not repeated in the phone name', () => {
  assert.equal(phoneName('motorola', 'motorola edge 20 fusion'), 'Motorola edge 20 fusion')
  assert.equal(phoneName('Google', 'Pixel 9'), 'Google Pixel 9')
})

test('albums go by folder', () => {
  assert.ok(inAlbum(file(`${ROOT}/DCIM/Camera/a.jpg`), 'camera'))
  assert.ok(!inAlbum(file(`${ROOT}/DCIM/Cameras/a.jpg`), 'camera'))
  assert.ok(inAlbum(file(`${ROOT}/Pictures/Screenshots/a.png`), 'shots'))
  assert.ok(inAlbum(file(`${ROOT}/Android/media/com.whatsapp/x/a.jpg`), 'chat'))
  assert.ok(inAlbum(file(`${ROOT}/Android/media/com.whatsapp.w4b/WhatsApp Business/Media/a.jpg`), 'chat'))
  assert.ok(inAlbum(file(`${ROOT}/WhatsApp/Media/a.jpg`), 'chat'))
  assert.ok(!inAlbum(file(`${ROOT}/DCIM/WhatsApp/a.jpg`), 'chat'))
})

test('photos are grouped by month in the order given', () => {
  const at = (y: number, m: number): number => new Date(y, m, 15).getTime()
  const groups = byMonth([file('/a', at(2026, 5)), file('/b', at(2026, 5)), file('/c', at(2025, 5))])
  assert.deepEqual(groups.map(g => g.files.length), [2, 1])
})

test('batch names keep each ending and pad the number', () => {
  assert.deepEqual(numbered([{ name: 'a.jpg' }, { name: 'b.tar.gz' }, { name: 'c' }], ' Trip ', 9), ['Trip 09.jpg', 'Trip 10.gz', 'Trip 11'])
})

test('storage parts never go below zero and leave out what is empty', () => {
  const parts = storageSlices([{ name: 'DCIM', bytes: 60, isDir: true }, { name: 'Notes', bytes: 5, isDir: true }], 50)
  assert.deepEqual(parts.map(p => [p.label, p.bytes]), [['Photos and videos', 60], ['Other files', 5]])
})

test('folder labels', () => {
  assert.equal(folderLabel(`${ROOT}/a.txt`), 'Internal Storage')
  assert.equal(folderLabel(`${ROOT}/DCIM/Camera/a.jpg`), 'DCIM/Camera')
})

test('contacts are found by name or by number, favourites first', () => {
  const c = (name: string, number: string, starred = false) => ({ name, starred, numbers: [{ number, label: 'Mobile' }] })
  const all = [c('Zoe', '+49 151 (23) 45'), c('Ada', '030 99'), c('Max', '112', true)]
  const names = (q: string) => findContacts(all, q).map(x => x.name).join()
  assert.equal(names(''), 'Max,Ada,Zoe')
  assert.equal(names(' ZO'), 'Zoe')
  assert.equal(names('151 2345'), 'Zoe')
  assert.equal(names('a2'), '')
  assert.equal(names('+'), '')
})

test('chat sound is told apart by its folder', () => {
  assert.ok(isChatSound(file(`${ROOT}/WhatsApp/Media/WhatsApp Voice Notes/202601/a.opus`)))
  assert.ok(isChatSound(file(`${ROOT}/x/WhatsApp Business Audio/a.mp3`)))
  assert.ok(!isChatSound(file(`${ROOT}/WhatsApp/Media/WhatsApp Documents/song.mp3`)))
})

test('damaged layouts are left out, good ones stay', () => {
  const good = { name: 'Work', windows: [{ pkg: 'com.a.b', name: 'B', scale: 'normal', place: { x: 1, y: 2, w: 3, h: 4 } }, { pkg: null, name: 'Desktop', scale: 'small', place: null }] }
  assert.deepEqual(readLayouts([good, null, { name: 'x' }, { name: '', windows: good.windows }, { name: 'none', windows: [{ pkg: 7, name: 'x' }] }]), [good])
  assert.deepEqual(readLayouts([{ name: 'odd', windows: [{ pkg: 'com.a.b', name: 'B', scale: 'huge', place: { x: '1' } }] }]),
    [{ name: 'odd', windows: [{ pkg: 'com.a.b', name: 'B', scale: 'normal', place: null }] }])
  for (const bad of [null, undefined, {}, 'x']) assert.deepEqual(readLayouts(bad), [])
})
