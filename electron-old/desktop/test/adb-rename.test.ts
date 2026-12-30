import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AdbTransport } from '../src/main/adb-transport.ts'

// A stand-in phone: `adb shell` commands really run, on files in a temp folder, so what is checked is what happens to
// the files. `mv` copies two habits of Android: a change of case alone does nothing and reports success, and -n skips
// silently. FAKE_MV=old is a phone whose mv has no -n; FAKE_MV=race creates the target just before the move.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-rename-'))
const bin = path.join(root, 'adb')
const sd = path.join(root, 'sd')
fs.writeFileSync(bin, `#!/bin/sh
[ "$3" = shell ] || exit 0
lower() { printf %s "$1" | tr A-Z a-z; }
mv() {
  if [ "$1" = -n ]; then
    [ "$FAKE_MV" = old ] && { echo "mv: Unknown option n" >&2; return 1; }
    shift
    [ "$FAKE_MV" = race ] && echo raced > "$2"
    [ -f "$2" ] && [ "$(lower "$1")" != "$(lower "$2")" ] && return 0
  fi
  [ "$(lower "$1")" = "$(lower "$2")" ] && return 0
  /bin/mv "$1" "$2"
}
eval "$4"
`, { mode: 0o755 })
process.env.DROIDWIRE_ADB = bin

beforeEach(() => {
  delete process.env.FAKE_MV
  fs.rmSync(sd, { recursive: true, force: true })
  fs.mkdirSync(path.join(sd, 'folder'), { recursive: true })
  fs.writeFileSync(path.join(sd, 'a.txt'), 'A')
  fs.writeFileSync(path.join(sd, 'b.txt'), 'B')
})
after(() => { delete process.env.DROIDWIRE_ADB; delete process.env.FAKE_MV; fs.rmSync(root, { recursive: true, force: true }) })

const rename = (from: string, to: string) => AdbTransport.renameFile('PHONE', path.join(sd, from), to)
const read = (name: string) => fs.readFileSync(path.join(sd, name), 'utf8')
const names = () => fs.readdirSync(sd).sort()

test('renaming onto an existing file is refused and both files survive', async () => {
  await assert.rejects(rename('a.txt', 'b.txt'), /"b\.txt" already exists/)
  assert.deepEqual([names(), read('a.txt'), read('b.txt')], [['a.txt', 'b.txt', 'folder'], 'A', 'B'])
})

test('renaming onto an existing folder is refused instead of moving the file inside it', async () => {
  await assert.rejects(rename('a.txt', 'folder'), /"folder" already exists/)
  assert.deepEqual([read('a.txt'), fs.readdirSync(path.join(sd, 'folder'))], ['A', []])
})

test('a file that appears at the last moment is not overwritten', async () => {
  process.env.FAKE_MV = 'race'
  await assert.rejects(rename('a.txt', 'c.txt'), /"c\.txt" already exists/)
  assert.deepEqual([read('a.txt'), read('c.txt')], ['A', 'raced\n'])
})

test('a free name works, including awkward ones, and folders can be renamed', async () => {
  await rename('a.txt', `it's; $(x) &.txt`)
  await rename('folder', 'new folder')
  assert.deepEqual(names(), ['b.txt', `it's; $(x) &.txt`, 'new folder'])
})

test('changing only the case takes effect and leaves no temporary name', async () => {
  await rename('a.txt', 'A.TXT')
  assert.deepEqual([names(), read('A.TXT')], [['A.TXT', 'b.txt', 'folder'], 'A'])
})

test('confirming the unchanged name is not an error', async () => {
  await rename('a.txt', 'a.txt')
  assert.deepEqual([names(), read('a.txt')], [['a.txt', 'b.txt', 'folder'], 'A'])
})

test('a phone without mv -n can still rename, and still refuses a taken name', async () => {
  process.env.FAKE_MV = 'old'
  await assert.rejects(rename('a.txt', 'b.txt'), /already exists/)
  await rename('a.txt', 'c.txt')
  assert.deepEqual([names(), read('b.txt'), read('c.txt')], [['b.txt', 'c.txt', 'folder'], 'B', 'A'])
})

test('a missing source is reported', async () => {
  await assert.rejects(rename('nope.txt', 'c.txt'), /No such file/)
})
