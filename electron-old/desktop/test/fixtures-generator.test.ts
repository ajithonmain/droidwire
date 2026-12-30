import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  assertFixtureDir, generateFixtures, HOSTILE_NAMES, longPathParts, MB, removeFixtures, sha256File, verifyAgainstManifest, writeSyntheticFile,
} from '../scripts/lib/fixtures.ts'

const base = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'fx-test-'))
const small = { large300: 3 * MB + 17, large2g: 5 * MB + 3 }

test('generation is deterministic and records correct hashes', () => {
  const root = base()
  const a = generateFixtures({ dir: path.join(root, 'droidwire-fixtures-a'), sets: ['large300', 'large2g', 'small', 'names', 'longpath'], smallCount: 60, largeBytes: small })
  const b = generateFixtures({ dir: path.join(root, 'droidwire-fixtures-b'), sets: ['large300', 'large2g', 'small', 'names', 'longpath'], smallCount: 60, largeBytes: small })
  assert.deepEqual(a.items, b.items)
  for (const item of a.items) {
    const full = path.join(root, 'droidwire-fixtures-a', ...item.path.split('/'))
    assert.equal(fs.statSync(full).size, item.bytes)
    assert.equal(sha256File(full), item.sha256)
  }
  assert.equal(a.items.find(i => i.path === 'large/fixture-300MB.bin')!.bytes, small.large300)
  fs.rmSync(root, { recursive: true })
})

test('names set covers spaces, Unicode, emoji and shell metacharacters; long path stays under macOS PATH_MAX', () => {
  const root = base()
  const dir = path.join(root, 'droidwire-fixtures')
  const m = generateFixtures({ dir, sets: ['names', 'longpath'] })
  const names = m.items.filter(i => i.path.startsWith('names/')).map(i => i.path.slice(6))
  assert.deepEqual(names.sort(), [...HOSTILE_NAMES].sort())
  assert.ok(names.some(n => n.includes(' ')) && names.some(n => /[^\x00-\x7f]/.test(n)) && names.some(n => /\p{Extended_Pictographic}/u.test(n)))
  for (const n of HOSTILE_NAMES) assert.ok(Buffer.byteLength(n) <= 255, n)
  const long = m.items.find(i => i.path.startsWith('longpath/'))!
  const full = path.join(dir, ...long.path.split('/'))
  assert.ok(full.length > 800 && full.length < 1000, `path length ${full.length}`)
  assert.ok(longPathParts().every(p => p.length === 200))
  assert.ok(fs.existsSync(full))
  fs.rmSync(root, { recursive: true })
})

test('small set makes many small files across folders', () => {
  const root = base()
  const m = generateFixtures({ dir: path.join(root, 'droidwire-fixtures'), sets: ['small'], smallCount: 250 })
  assert.equal(m.items.length, 250)
  assert.ok(m.items.every(i => i.bytes >= 1 && i.bytes <= 4096))
  assert.ok(new Set(m.items.map(i => i.path.split('/')[1])).size > 10)
  fs.rmSync(root, { recursive: true })
})

test('verify detects corruption, missing and extra files', () => {
  const root = base()
  const dir = path.join(root, 'droidwire-fixtures')
  const m = generateFixtures({ dir, sets: ['small', 'names'], smallCount: 20 })
  assert.deepEqual(verifyAgainstManifest(dir, m), { ok: m.items.length, missing: [], mismatched: [], extra: [] })
  const flipped = path.join(dir, 'small', 'd00', 'f00000.dat')
  fs.writeFileSync(flipped, Buffer.concat([fs.readFileSync(flipped).subarray(1), Buffer.from([0])]))
  fs.rmSync(path.join(dir, 'names', 'plain.txt'))
  fs.writeFileSync(path.join(dir, 'stray.txt'), 'x')
  const r = verifyAgainstManifest(dir, m)
  assert.deepEqual(r.mismatched, ['small/d00/f00000.dat'])
  assert.deepEqual(r.missing, ['names/plain.txt'])
  assert.deepEqual(r.extra, ['stray.txt'])
  fs.rmSync(root, { recursive: true })
})

test('it refuses to touch anything outside a dedicated fixtures folder', () => {
  assert.throws(() => assertFixtureDir(os.homedir()), /must start with/)
  assert.throws(() => assertFixtureDir('/'), /must start with/)
  assert.throws(() => assertFixtureDir(path.join(os.homedir(), 'Documents')), /must start with/)
  assert.throws(() => removeFixtures(path.join(os.tmpdir(), 'something-else')), /must start with/)
  assert.throws(() => generateFixtures({ dir: path.join(os.tmpdir(), 'nope'), sets: ['names'] }), /must start with/)
})

test('synthetic content is not derived from any file on this machine and differs by seed', () => {
  const root = base()
  const a = writeSyntheticFile(path.join(root, 'a'), 1000, 'seed-a')
  const b = writeSyntheticFile(path.join(root, 'b'), 1000, 'seed-b')
  assert.notEqual(a, b)
  assert.equal(a, writeSyntheticFile(path.join(root, 'a2'), 1000, 'seed-a'))
  fs.rmSync(root, { recursive: true })
})

test('the CLI writes, verifies and cleans up, and fixtures are git-ignored', () => {
  const root = base()
  const out = path.join(root, 'droidwire-fixtures-cli')
  const cli = path.join(import.meta.dirname, '..', 'scripts', 'gen-fixtures.mjs')
  const run = (...a: string[]) => spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', cli, ...a], { encoding: 'utf8' })
  const gen = run('--out', out, '--sets', 'names,small', '--small-count', '10')
  assert.equal(gen.status, 0, gen.stderr)
  assert.match(gen.stdout, /Wrote 25 files/)
  assert.equal(run('--out', out, '--verify', out).status, 0)
  assert.equal(run('--out', '/tmp/not-allowed').status, 2)
  assert.equal(run('--out', out, '--clean').status, 0)
  assert.equal(fs.existsSync(out), false)
  const ignore = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '.gitignore'), 'utf8')
  assert.match(ignore, /droidwire-fixtures/)
  fs.rmSync(root, { recursive: true })
})
