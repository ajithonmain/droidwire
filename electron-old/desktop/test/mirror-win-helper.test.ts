import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { buildWinArgs, startWinHelper } from '../src/main/lib/mirror-win-helper.ts'
import type { WinEnd, WinSample, WinSpawnFn, WinSpawnedLike } from '../src/main/lib/mirror-win-helper.ts'

const HELLO = '{"v":2,"k":"hello"}\n'
const WIN = '{"v":2,"k":"win","id":7,"x":10,"y":20,"w":400,"h":300,"on":true,"fs":false,"front":99,"aux":0}\n'
const FAST = { helloTimeoutMs: 60, staleMs: 60, stopGraceMs: 30, termGraceMs: 30, killWaitMs: 30 }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

class FakeChild extends EventEmitter {
  stdinEnded = 0
  signals: string[] = []
  autoCloseOn: 'stdin' | 'SIGTERM' | 'SIGKILL' | 'never' = 'stdin'
  stdin = { end: () => { this.stdinEnded++; if (this.autoCloseOn === 'stdin') queueMicrotask(() => this.close(0, null)) }, on: () => undefined }
  stdout = new EventEmitter() as unknown as WinSpawnedLike['stdout'] & EventEmitter
  kill(sig: 'SIGTERM' | 'SIGKILL'): boolean {
    this.signals.push(sig)
    if (this.autoCloseOn === sig) queueMicrotask(() => this.close(null, sig))
    return true
  }
  closed = false
  close(code: number | null, sig: string | null): void { if (this.closed) return; this.closed = true; this.emit('close', code, sig) }
  send(text: string): void { this.stdout.emit('data', new TextEncoder().encode(text)) }
}

function setup(autoCloseOn: FakeChild['autoCloseOn'] = 'stdin') {
  const child = new FakeChild()
  child.autoCloseOn = autoCloseOn
  const calls: Array<{ file: string; args: string[]; stdio: unknown; env: Record<string, string> }> = []
  const spawnFn: WinSpawnFn = (file, args, o) => { calls.push({ file, args, stdio: o.stdio, env: o.env }); queueMicrotask(() => child.emit('spawn')); return child as unknown as WinSpawnedLike }
  const handle = startWinHelper(spawnFn, { executable: '/x/dwwin', pid: 4242, timers: FAST })
  const samples: WinSample[] = []
  const ends: WinEnd[] = []
  handle.onSample((s) => samples.push(s))
  handle.onEnd((e) => ends.push(e))
  return { child, handle, calls, samples, ends }
}

test('buildWinArgs validates', () => {
  assert.deepEqual(buildWinArgs({ pid: 5, intervalMs: 250, maxSamples: 3 }), ['--pid', '5', '--interval-ms', '250', '--max-samples', '3'])
  for (const pid of [0, 1, -3, 1.5, NaN, 2147483648]) assert.throws(() => buildWinArgs({ pid }))
  for (const intervalMs of [49, 5001, 1.5]) assert.throws(() => buildWinArgs({ pid: 5, intervalMs }))
  assert.throws(() => buildWinArgs({ pid: 5, maxSamples: 0 }))
  assert.throws(() => startWinHelper(() => { throw new Error('no') }, { executable: 'dwwin', pid: 5 }), /absolute/)
})

test('spawns with argv only, minimal env, lifeline pipes, stderr ignored', () => {
  const { calls, handle } = setup()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['--pid', '4242'])
  assert.deepEqual(calls[0].stdio, ['pipe', 'pipe', 'ignore'])
  assert.deepEqual(Object.keys(calls[0].env), ['PATH'])
  void handle.stop()
})

test('delivers samples and ends gone cleanly', async () => {
  const { child, samples, ends } = setup()
  child.send(HELLO + WIN)
  child.send('{"v":2,"k":"none"}\n{"v":2,"k":"ambiguous","n":2}\n{"v":2,"k":"gone"}\n')
  child.close(0, null)
  assert.deepEqual(samples.map((s) => s.kind), ['win', 'none', 'ambiguous'])
  assert.deepEqual(samples[0], { kind: 'win', windowId: 7, bounds: { x: 10, y: 20, w: 400, h: 300 }, onScreen: true, fullscreen: false, frontPid: 99, aux: 0 })
  assert.equal(ends.length, 1)
  assert.equal(ends[0].reason, 'gone')
  assert.equal(child.signals.length, 0)
})

test('violation stops the helper and later lines are not delivered', async () => {
  const { child, samples, ends } = setup()
  child.send(HELLO + WIN + 'garbage\n' + WIN)
  child.send(WIN)
  await sleep(20)
  assert.equal(samples.length, 1)
  assert.equal(child.stdinEnded, 1)
  assert.equal(ends[0].reason, 'violation')
  assert.match(ends[0].detail ?? '', /unknown line/)
})

test('oversized output is a violation, not buffered', async () => {
  const { child, ends } = setup()
  child.send(HELLO)
  child.send('x'.repeat(100000))
  await sleep(20)
  assert.equal(ends[0].reason, 'violation')
})

test('hello timeout runs the full ladder on the own child only', async () => {
  const { child, ends } = setup('never')
  await sleep(300)
  assert.equal(child.stdinEnded, 1)
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(ends.length, 1)
  assert.equal(ends[0].reason, 'reap-timeout')
  assert.equal(ends[0].detail, 'hello-timeout')
})

test('stale helper after hello is stopped via EOF first', async () => {
  const { child, ends } = setup('stdin')
  child.send(HELLO)
  await sleep(200)
  assert.equal(ends[0].reason, 'stale')
  assert.equal(child.stdinEnded, 1)
  assert.deepEqual(child.signals, [])
})

test('samples keep the stale timer alive', async () => {
  const { child, handle, ends } = setup()
  child.send(HELLO)
  for (let i = 0; i < 6; i++) { await sleep(25); child.send(WIN) }
  assert.equal(ends.length, 0)
  assert.equal(handle.running, true)
  await handle.stop()
})

test('stop ends the lifeline, waits for reap, is idempotent', async () => {
  const { child, handle, ends } = setup('stdin')
  child.send(HELLO)
  const [a, b] = await Promise.all([handle.stop(), handle.stop()])
  assert.equal(a.reason, 'stopped')
  assert.equal(b, a)
  assert.equal(child.stdinEnded, 1)
  assert.deepEqual(child.signals, [])
  assert.equal(ends.length, 1)
  assert.equal((await handle.stop()).reason, 'stopped')
  assert.equal(handle.running, false)
})

test('stop escalates SIGTERM then SIGKILL, reaping on the signal that works', async () => {
  const t = setup('SIGTERM')
  t.child.send(HELLO)
  const e1 = await t.handle.stop()
  assert.equal(e1.reason, 'stopped')
  assert.deepEqual(t.child.signals, ['SIGTERM'])
  const k = setup('SIGKILL')
  k.child.send(HELLO)
  const e2 = await k.handle.stop()
  assert.equal(e2.reason, 'stopped')
  assert.deepEqual(k.child.signals, ['SIGTERM', 'SIGKILL'])
})

test('unreapable child ends with reap-timeout instead of hanging', async () => {
  const { child, handle } = setup('never')
  child.send(HELLO)
  const e = await handle.stop()
  assert.equal(e.reason, 'reap-timeout')
  assert.equal(e.detail, 'stopped')
})

test('EOF without gone is exited; no hello is flagged', async () => {
  const a = setup()
  a.child.send(HELLO)
  a.child.close(1, null)
  assert.equal(a.ends[0].reason, 'exited')
  assert.equal(a.ends[0].code, 1)
  const b = setup()
  b.child.close(2, null)
  assert.equal(b.ends[0].reason, 'exited')
  assert.equal(b.ends[0].detail, 'no hello')
})

test('truncated final line at EOF is a violation', () => {
  const { child, ends } = setup()
  child.send(HELLO + '{"v":2,"k":"no')
  child.close(0, null)
  assert.equal(ends[0].reason, 'violation')
})

test('spawn failure ends with spawn-failed; later error is io and stops', async () => {
  const child = new FakeChild()
  const h = startWinHelper(() => { queueMicrotask(() => child.emit('error', new Error('ENOENT'))); return child as unknown as WinSpawnedLike }, { executable: '/x/none', pid: 9, timers: FAST })
  const ends: WinEnd[] = []
  h.onEnd((e) => ends.push(e))
  await sleep(10)
  assert.equal(ends[0].reason, 'spawn-failed')
  assert.equal(h.running, false)
  const c2 = setup()
  await sleep(5)
  c2.child.send(HELLO)
  c2.child.emit('error', new Error('boom'))
  await sleep(20)
  assert.equal(c2.ends[0].reason, 'io')
})

test('killNow closes lifeline and SIGKILLs the own child synchronously; no further samples', async () => {
  const { child, handle, samples, ends } = setup('SIGKILL')
  child.send(HELLO + WIN)
  handle.killNow()
  assert.deepEqual(child.signals, ['SIGKILL'])
  assert.equal(child.stdinEnded, 1)
  child.send(WIN)
  await sleep(10)
  assert.equal(samples.length, 1)
  assert.equal(ends[0].reason, 'stopped')
})

test('late onEnd subscriber still receives the end', async () => {
  const { child, handle } = setup()
  child.send(HELLO)
  await handle.stop()
  const got: WinEnd[] = []
  handle.onEnd((e) => got.push(e))
  assert.equal(got.length, 1)
})

test('default stale limit scales with a large poll interval', async () => {
  const child = new FakeChild()
  const h = startWinHelper(() => child as unknown as WinSpawnedLike, { executable: '/x/dwwin', pid: 7, intervalMs: 5000, timers: { helloTimeoutMs: 60000 } })
  child.send(HELLO)
  await sleep(150)
  assert.equal(h.running, true)
  assert.equal(child.stdinEnded, 0)
  h.killNow()
})

test('helper that hangs after gone is stopped by a bounded watchdog and still ends gone', async () => {
  const { child, ends } = setup('never')
  child.send(HELLO + '{"v":2,"k":"gone"}\n')
  await sleep(250)
  assert.equal(child.stdinEnded, 1)
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(ends[0].reason, 'reap-timeout')
  assert.equal(ends[0].detail, 'gone')
})

test('killNow on an unreapable child still ends via the reap timeout', async () => {
  const { child, handle, ends } = setup('never')
  child.send(HELLO)
  handle.killNow()
  const e = await handle.stop()
  assert.equal(e.reason, 'reap-timeout')
  assert.equal(ends.length, 1)
})
