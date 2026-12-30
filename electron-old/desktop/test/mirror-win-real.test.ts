// Real dwwin against an owned synthetic window (test/fixtures/mirror-win-window.swift, compiled here). No phone, adb,
// scrcpy, Accessibility or Screen Recording is involved; only window metadata of the fixture's own pid is read. Skipped
// with a message when the binary or swiftc is absent or no window server session is available. Every child self-exits
// within 25-30 s; only ChildProcess handles spawned here are ever signalled.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

type Fx = ChildProcessByStdio<Writable, Readable, null>
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNodeWinSpawn, startWinHelper } from '../src/main/lib/mirror-win-helper.ts'
import type { WinEnd, WinSample } from '../src/main/lib/mirror-win-helper.ts'

const here = dirname(fileURLToPath(import.meta.url))
const BIN = join(here, '..', '..', 'native', '.out', 'mirror-win', 'dwwin')
const SRC = join(here, 'fixtures', 'mirror-win-window.swift')
const TMP = join(here, '.tmp-win53')
const FIXTURE = join(TMP, 'win-fixture')
let skip: string | false = existsSync(BIN) ? false : `dwwin not built (${BIN}); run native/mirror-win/build.sh`
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const children: Fx[] = []

before(() => {
  if (skip) return
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  const r = spawnSync('swiftc', ['-O', '-o', FIXTURE, SRC], { encoding: 'utf8', timeout: 120000 })
  if (r.status !== 0) skip = `fixture did not compile: ${r.stderr.slice(0, 200)}`
})
after(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL')
  rmSync(TMP, { recursive: true, force: true })
})

/** Starts the fixture window; resolves with its pid once READY, or null when no window session exists. */
async function fixture(two = false): Promise<{ child: Fx; pid: number } | null> {
  const child = spawn(FIXTURE, two ? ['--two'] : [], { stdio: ['pipe', 'pipe', 'ignore'] })
  children.push(child)
  return new Promise((resolve) => {
    let buf = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null) }, 8000)
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString()
      const m = /READY (\d+)/.exec(buf)
      if (m) { clearTimeout(timer); resolve({ child, pid: Number(m[1]) }) }
    })
    child.on('close', () => { clearTimeout(timer); resolve(null) })
  })
}
const closed = (c: Fx): Promise<void> => new Promise((r) => { if (c.exitCode !== null || c.signalCode) r(); else c.once('close', () => r()) })

function collect(pid: number, extra: { maxSamples?: number } = {}) {
  const samples: WinSample[] = []
  const ends: WinEnd[] = []
  const h = startWinHelper(createNodeWinSpawn(), { executable: BIN, pid, intervalMs: 100, ...extra })
  h.onSample((s) => samples.push(s))
  h.onEnd((e) => ends.push(e))
  return { h, samples, ends }
}
async function until(cond: () => boolean, ms = 6000): Promise<void> {
  const start = Date.now()
  while (!cond()) { if (Date.now() - start > ms) throw new Error('timed out'); await sleep(20) }
}

test('reports the bounds of one owned window with no permission, then gone after the owner exits', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture()
  if (!f) return t.skip('no window server session for the fixture')
  const { h, samples, ends } = collect(f.pid)
  await until(() => samples.some((s) => s.kind === 'win'))
  const win = samples.find((s) => s.kind === 'win')
  assert.ok(win && win.kind === 'win')
  assert.ok(win.bounds.w >= 380 && win.bounds.w <= 420, `width ${win.bounds.w}`)
  assert.ok(win.bounds.h >= 300 && win.bounds.h <= 340, `height ${win.bounds.h} (includes title bar)`)
  assert.equal(win.fullscreen, false)
  assert.equal(win.onScreen, true)
  f.child.stdin.end()
  await closed(f.child)
  await until(() => ends.length > 0)
  assert.equal(ends[0].reason, 'gone')
  assert.equal(ends[0].code, 0)
  await h.stop()
})

test('two windows at the start are ambiguous once, then refused for good, even after one is closed', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture(true)
  if (!f) return t.skip('no window server session for the fixture')
  const { h, samples } = collect(f.pid)
  await until(() => samples.length >= 3)
  assert.equal(samples[0].kind, 'ambiguous')
  assert.deepEqual(samples[0], { kind: 'ambiguous', count: 2 })
  f.child.stdin.write('CLOSE_LAST\n')
  const before = samples.length
  await until(() => samples.length >= before + 5)
  assert.ok(samples.slice(1).every((s) => s.kind === 'refused'), JSON.stringify(samples.slice(1, 8)))
  await h.stop()
  f.child.stdin.end()
  await closed(f.child)
})

/** The id of the first win sample, waiting for it. */
async function boundId(samples: WinSample[]): Promise<number> {
  await until(() => samples.some((s) => s.kind === 'win'))
  const w = samples.find((s) => s.kind === 'win')
  assert.ok(w && w.kind === 'win')
  return w.windowId
}

test('a second qualifying window opened AFTER the unique first one is ignored: same id, same bounds, aux counted', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture()
  if (!f) return t.skip('no window server session for the fixture')
  const { h, samples } = collect(f.pid)
  const id = await boundId(samples)
  const first = samples.find((s) => s.kind === 'win')
  assert.ok(first && first.kind === 'win')
  assert.equal(first.aux, 0)
  assert.ok(samples.slice(0, samples.indexOf(first)).every((s) => s.kind === 'none'), 'unbound samples are none, never a guess')
  f.child.stdin.write('SECOND\n')
  await until(() => samples.some((s) => s.kind === 'win' && s.aux === 1))
  const after = samples.filter((s) => s.kind === 'win' && s.aux === 1)
  assert.ok(after.every((s) => s.kind === 'win' && s.windowId === id && s.bounds.x === first.bounds.x && s.bounds.w === first.bounds.w))
  assert.ok(samples.every((s) => s.kind === 'win' || s.kind === 'none'), 'no ambiguous, refused or lost')
  await h.stop()
  f.child.stdin.end()
  await closed(f.child)
})

test('a window below the size floor never counts as a window or as aux', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture()
  if (!f) return t.skip('no window server session for the fixture')
  f.child.stdin.write('SMALL\n')
  await sleep(400)
  const { h, samples } = collect(f.pid)
  await boundId(samples)
  await sleep(500)
  assert.ok(samples.every((s) => s.kind === 'none' || (s.kind === 'win' && s.aux === 0)), JSON.stringify(samples.slice(-3)))
  await h.stop()
  f.child.stdin.end()
  await closed(f.child)
})

test('a replaced window of the same owner is never adopted: only the bound id is ever reported afterwards', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture()
  if (!f) return t.skip('no window server session for the fixture')
  const { h, samples } = collect(f.pid)
  const id = await boundId(samples)
  const n = samples.length
  f.child.stdin.write('REPLACE_FIRST\n')
  await sleep(1500)
  const later = samples.slice(n)
  assert.ok(later.length >= 5)
  const gone = later.findIndex((s) => s.kind === 'lost' || (s.kind === 'win' && !s.onScreen))
  assert.ok(gone >= 0, 'the closed bound window is reported off-screen or lost')
  assert.ok(later.slice(gone).every((s) => s.kind === 'lost' || (s.kind === 'win' && !s.onScreen)), 'after that it is never reported on-screen again, so the bar stays hidden')
  assert.ok(later.every((s) => s.kind === 'lost' || (s.kind === 'win' && s.windowId === id)), JSON.stringify(later.slice(-3)))
  await h.stop()
  f.child.stdin.end()
  await closed(f.child)
})

test('when the bound window stops qualifying the binding is lost for good, even if it qualifies again or another window exists', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture()
  if (!f) return t.skip('no window server session for the fixture')
  const { h, samples } = collect(f.pid)
  await boundId(samples)
  f.child.stdin.write('SECOND\n')
  await until(() => samples.some((s) => s.kind === 'win' && s.aux === 1))
  f.child.stdin.write('SHRINK_FIRST\n')
  await until(() => samples.some((s) => s.kind === 'lost'))
  const lostAt = samples.findIndex((s) => s.kind === 'lost')
  f.child.stdin.write('GROW_FIRST\n')
  const mark = samples.length
  await sleep(1000)
  assert.ok(samples.length > mark + 3)
  assert.ok(samples.slice(lostAt).every((s) => s.kind === 'lost'), 'lost is sticky: no win sample after it, not the grown window and not the second one')
  await h.stop()
  f.child.stdin.end()
  await closed(f.child)
})

test('windows of another process never affect the bound owner (ownership by pid)', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const f = await fixture()
  const g = await fixture(true)
  if (!f || !g) return t.skip('no window server session for the fixtures')
  const { h, samples } = collect(f.pid)
  await boundId(samples)
  await sleep(600)
  assert.ok(samples.every((s) => s.kind === 'none' || (s.kind === 'win' && s.aux === 0)), 'the other process two windows are invisible')
  await h.stop()
  f.child.stdin.end(); g.child.stdin.end()
  await closed(f.child); await closed(g.child)
})

test('a live pid without a window reports none; stop reaps within the ladder and leaves the owner alone', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const sleeper = spawn('/bin/sleep', ['25'], { stdio: 'ignore' })
  const { h, samples } = collect(sleeper.pid as number)
  await until(() => samples.length >= 2)
  assert.ok(samples.every((s) => s.kind === 'none'))
  const end = await h.stop()
  assert.equal(end.reason, 'stopped')
  assert.equal(end.signal, null)
  assert.equal(end.code, 0)
  assert.equal(sleeper.exitCode, null)
  sleeper.kill('SIGKILL')
})

test('a pid that does not exist ends gone; max-samples ends exited cleanly', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const dead = spawn('/usr/bin/true', [], { stdio: 'ignore' })
  await new Promise((r) => dead.once('close', r))
  const a = collect(dead.pid as number)
  await until(() => a.ends.length > 0)
  assert.equal(a.ends[0].reason, 'gone')
  const sleeper = spawn('/bin/sleep', ['10'], { stdio: 'ignore' })
  const b = collect(sleeper.pid as number, { maxSamples: 2 })
  await until(() => b.ends.length > 0)
  assert.equal(b.ends[0].reason, 'exited')
  assert.equal(b.samples.length, 2)
  sleeper.kill('SIGKILL')
})

test('killNow reaps the real helper; lifeline EOF alone also ends it', { timeout: 60000 }, async (t) => {
  if (skip) return t.skip(skip)
  const sleeper = spawn('/bin/sleep', ['15'], { stdio: 'ignore' })
  const a = collect(sleeper.pid as number)
  await until(() => a.samples.length >= 1)
  a.h.killNow()
  await until(() => a.ends.length > 0)
  assert.equal(a.h.running, false)
  const b = spawn(BIN, ['--pid', String(sleeper.pid), '--interval-ms', '100'], { stdio: ['pipe', 'pipe', 'ignore'] })
  children.push(b)
  await new Promise((r) => b.stdout.once('data', r))
  b.stdin.end()
  const code = await new Promise<number | null>((r) => b.once('close', (c) => r(c)))
  assert.equal(code, 0)
  sleeper.kill('SIGKILL')
})

test('rejects bad argv with exit 2 and no output', { timeout: 20000 }, async (t) => {
  if (skip) return t.skip(skip)
  for (const args of [[], ['--pid', '0'], ['--pid', '5', '--interval-ms', '10'], ['--pid', 'x'], ['--bogus', '1'], ['--pid', '5', '--max-samples', '0']]) {
    const r = spawnSync(BIN, args, { encoding: 'utf8', timeout: 5000 })
    assert.equal(r.status, 2, JSON.stringify(args))
    assert.equal(r.stdout, '')
  }
})
