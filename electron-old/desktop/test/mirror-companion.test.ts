import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCompanion } from '../src/main/lib/mirror-companion.ts'
import type { CompanionBar } from '../src/main/lib/mirror-companion.ts'
import type { WinEnd, WinHandle, WinSample } from '../src/main/lib/mirror-win-helper.ts'
import type { DisplayInfo, Rect } from '../src/main/lib/mirror-win-place.ts'
import { createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import { FakePort, T } from './fixtures/mirror-sup-fakes.ts'
import { FakeHelper, flush, makeHarness } from './mirror-harness.ts'

const OWN = 100
const SCRCPY = 555
const DISPLAY: DisplayInfo = { bounds: { x: 0, y: 0, w: 1440, h: 900 }, workArea: { x: 0, y: 25, w: 1440, h: 805 } }
const WIN: WinSample = { kind: 'win', windowId: 7, aux: 0, bounds: { x: 200, y: 100, w: 400, h: 500 }, onScreen: true, fullscreen: false, frontPid: SCRCPY }

class FakeHandle implements WinHandle {
  samples: Array<(s: WinSample) => void> = []
  ends: Array<(e: WinEnd) => void> = []
  stops = 0
  kills = 0
  running = true
  onSample(cb: (s: WinSample) => void): void { this.samples.push(cb) }
  onEnd(cb: (e: WinEnd) => void): void { this.ends.push(cb) }
  stop(): Promise<WinEnd> { this.stops++; this.running = false; return Promise.resolve({ reason: 'stopped', code: 0, signal: null }) }
  killNow(): void { this.kills++; this.running = false }
  emit(s: WinSample): void { for (const cb of this.samples) cb(s) }
  end(reason: WinEnd['reason'], detail?: string): void { this.running = false; for (const cb of this.ends) cb({ reason, detail, code: 0, signal: null }) }
}

class FakeBar implements CompanionBar {
  log: string[] = []
  shown: Rect | null = null
  show(rect: Rect): void { this.shown = rect; this.log.push('show') }
  hide(): void { this.shown = null; this.log.push('hide') }
  destroy(): void { this.shown = null; this.log.push('destroy') }
}

function rig(opts: { startThrows?: boolean } = {}) {
  let target: { sessionId: string; pid: number } | null = null
  const handles: Array<{ pid: number; h: FakeHandle }> = []
  const bar = new FakeBar()
  const logs: string[] = []
  const c = createCompanion({
    target: () => target,
    startHelper: pid => {
      if (opts.startThrows) throw new Error('pin mismatch')
      const h = new FakeHandle()
      handles.push({ pid, h })
      return h
    },
    bar, displays: () => [DISPLAY], ownPid: OWN, log: m => logs.push(m),
  })
  return { c, bar, handles, logs, set: (t: typeof target) => { target = t }, last: () => handles[handles.length - 1].h }
}
const T1 = { sessionId: 's1', pid: SCRCPY }

test('no helper and no bar without an owned target', () => {
  const r = rig()
  r.c.reconcile()
  assert.equal(r.handles.length, 0)
  assert.equal(r.bar.log.length, 0)
  assert.equal(r.c.state(), 'idle')
  assert.equal(r.c.boundSessionId(), null)
})

test('the helper is started for exactly the target pid, once, and the session is held in main', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile(); r.c.reconcile(); r.c.reconcile()
  assert.deepEqual(r.handles.map(h => h.pid), [SCRCPY])
  assert.equal(r.c.state(), 'tracking')
  assert.equal(r.c.boundSessionId(), 's1')
})

test('a clear window sample shows the bar below the window', () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  r.last().emit(WIN)
  assert.deepEqual(r.bar.shown, { x: 200, y: 600, w: 400, h: 44 })
})

test('fail closed: none, off-screen, fullscreen, unknown or unrelated front app, bad geometry all hide', () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const cases: WinSample[] = [
    { ...WIN, onScreen: false } as WinSample, { ...WIN, fullscreen: true } as WinSample,
    { ...WIN, frontPid: null } as WinSample, { ...WIN, frontPid: 4321 } as WinSample,
    { ...WIN, bounds: { x: 9000, y: 9000, w: 400, h: 500 } } as WinSample,
    { ...WIN, bounds: { x: 0, y: 0, w: 1440, h: 900 } } as WinSample,
  ]
  for (const bad of cases) {
    r.last().emit(WIN)
    assert.ok(r.bar.shown, 'shown before')
    r.last().emit(bad)
    assert.equal(r.bar.shown, null, JSON.stringify(bad))
  }
})

test('the bar stays while Droidwire itself is frontmost, and hides again when another app is', () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  r.last().emit({ ...WIN, frontPid: OWN } as WinSample)
  assert.ok(r.bar.shown)
  r.last().emit({ ...WIN, frontPid: 1 } as WinSample)
  assert.equal(r.bar.shown, null)
})

test('target gone (stop, crash, not running) tears the helper down and destroys the bar', async () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const h = r.last()
  h.emit(WIN)
  r.set(null)
  r.c.reconcile()
  await flush()
  assert.equal(h.stops, 1)
  assert.equal(r.bar.shown, null)
  assert.ok(r.bar.log.includes('destroy'))
  assert.equal(r.c.boundSessionId(), null)
  assert.equal(r.c.state(), 'idle')
})

test('session swap or pid change: the old helper is stopped, a new one starts for the new pair, stale samples are ignored', async () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const old = r.last()
  r.set({ sessionId: 's2', pid: 777 })
  r.c.reconcile()
  await flush()
  assert.equal(old.stops, 1)
  assert.deepEqual(r.handles.map(h => h.pid), [SCRCPY, 777])
  assert.equal(r.c.boundSessionId(), 's2')
  r.bar.log.length = 0
  old.emit(WIN) // a late sample from the replaced helper
  assert.equal(r.bar.log.length, 0)
  assert.equal(r.bar.shown, null)
  // same session id but a reused pid is also a different target
  r.set({ sessionId: 's2', pid: 778 })
  r.c.reconcile()
  assert.deepEqual(r.handles.map(h => h.pid), [SCRCPY, 777, 778])
})

test('a sample that arrives after the session changed tears down instead of showing', async () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const h = r.last()
  r.set({ sessionId: 's9', pid: SCRCPY }) // swap without a reconcile in between
  assert.equal(r.c.boundSessionId(), null)
  h.emit(WIN)
  await flush()
  assert.equal(r.bar.shown, null)
  assert.equal(h.stops, 1)
})

test('an unexpected helper end hides the bar and blocks restart for that session only', () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  r.last().emit(WIN)
  r.last().end('violation', 'unknown line')
  assert.equal(r.bar.shown, null)
  assert.equal(r.c.state(), 'blocked')
  r.c.reconcile(); r.c.reconcile()
  assert.equal(r.handles.length, 1, 'no restart loop')
  assert.match(r.logs.join('\n'), /violation/)
  r.set({ sessionId: 's2', pid: 600 })
  r.c.reconcile()
  assert.equal(r.handles.length, 2)
})

test('helper reporting gone while the target is still reported is not restarted on every publish', () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  r.last().end('gone')
  assert.equal(r.bar.shown, null)
  for (let i = 0; i < 5; i++) r.c.reconcile()
  assert.equal(r.handles.length, 1)
  r.set(null); r.c.reconcile()
  assert.equal(r.c.state(), 'idle')
  r.set(T1); r.c.reconcile()
  assert.equal(r.handles.length, 2, 'a later session with the same pair starts again after the target was absent')
})

test('a helper still in its stop ladder is awaited by shutdown and killed by killNow', async () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const h = r.last()
  let release: () => void = () => undefined
  h.stop = () => { h.stops++; return new Promise(res => { release = () => res({ reason: 'stopped', code: 0, signal: null }) }) }
  r.set(null); r.c.reconcile() // teardown begins; the ladder is slow
  let done = false
  const sd = r.c.shutdown().then(() => { done = true })
  await flush()
  assert.equal(done, false, 'shutdown waits for the ladder')
  r.c.killNow()
  assert.equal(h.kills, 1, 'killNow reaches a helper that is still stopping')
  release()
  await sd
  assert.equal(done, true)
})

test('a helper that cannot start (pin mismatch) blocks the session and shows nothing', () => {
  const r = rig({ startThrows: true }); r.set(T1)
  r.c.reconcile(); r.c.reconcile()
  assert.equal(r.c.state(), 'blocked')
  assert.equal(r.bar.log.filter(l => l === 'show').length, 0)
  assert.match(r.logs[0], /pin mismatch/)
})

test('shutdown stops the helper, destroys the bar, and later reconciles start nothing', async () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const h = r.last()
  h.emit(WIN)
  await r.c.shutdown()
  await r.c.shutdown()
  assert.equal(h.stops, 1)
  assert.equal(r.bar.shown, null)
  assert.ok(r.bar.log.includes('destroy'))
  r.c.reconcile()
  assert.equal(r.handles.length, 1)
  assert.equal(r.c.state(), 'shutdown')
  h.emit(WIN)
  assert.equal(r.bar.shown, null)
})

test('killNow is synchronous: SIGKILL path on the own helper, bar destroyed', () => {
  const r = rig(); r.set(T1); r.c.reconcile()
  const h = r.last()
  r.c.killNow()
  assert.equal(h.kills, 1)
  assert.ok(r.bar.log.includes('destroy'))
  assert.equal(r.c.boundSessionId(), null)
})

test('a throwing bar or logger never breaks the lifecycle', () => {
  const r = rig()
  const bad: CompanionBar = { show() { throw new Error('x') }, hide() { throw new Error('y') }, destroy() { throw new Error('z') } }
  const c = createCompanion({ target: () => T1, startHelper: () => { const h = new FakeHandle(); r.handles.push({ pid: 1, h }); return h }, bar: bad, displays: () => [DISPLAY], ownPid: OWN, log: () => { throw new Error('log') } })
  c.reconcile()
  assert.doesNotThrow(() => r.handles[0].h.emit(WIN))
  assert.doesNotThrow(() => r.handles[0].h.end('io', 'boom'))
})

// ---- the pid source: supervisor STARTED frame, via the real helper and the real manager ----

test('real sup helper: ownedPid is null before STARTED, the STARTED pid while owned, null after the helper closes', () => {
  const port = new FakePort()
  const helper = createSupHelper({ port, supervisorPath: '/sup/dwsup', helperPath: '/pin/scrcpy', helperArgs: ['--a'], env: {}, timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 } })
  helper.on('close', () => undefined)
  assert.equal(helper.ownedPid(), null)
  port.sup.feed(T.hello())
  assert.equal(helper.ownedPid(), null)
  port.sup.feed(T.started(4321))
  assert.equal(helper.ownedPid(), 4321)
  port.sup.feed(T.exited(0))
  assert.equal(helper.ownedPid(), null, 'null as soon as the helper exit is reported, before the supervisor closes (pid reuse window)')
  port.sup.feed(T.end())
  port.sup.closeProcess(0, null)
  assert.equal(helper.ownedPid(), null)
})

class OwnedFake extends FakeHelper {
  owned: number | null = SCRCPY
  ownedPid(): number | null { return this.owned }
}

test('real MirrorManager.ownedTarget: only a running, unstopped session with a supervisor pid; never child.pid', async () => {
  const h = makeHarness()
  assert.equal(h.manager.ownedTarget?.(), null)
  const child = h.queueChild(new OwnedFake({ pid: 9999 })) as OwnedFake
  const { result, child: spawned } = await h.begin()
  assert.equal(spawned, child)
  child.emitSpawn()
  await flush()
  await result
  assert.equal(h.manager.status().state, 'starting')
  assert.equal(h.manager.ownedTarget?.(), null, 'not running yet')
  child.out('INFO: 59 fps\n')
  await flush()
  assert.equal(h.manager.status().state, 'running')
  const id = h.manager.status().sessionId
  assert.deepEqual(h.manager.ownedTarget?.(), { sessionId: id, pid: SCRCPY })
  child.owned = null
  assert.equal(h.manager.ownedTarget?.(), null, 'no supervisor pid: the plain child pid 9999 is not used')
  child.owned = 1
  assert.equal(h.manager.ownedTarget?.(), null, 'pid 1 refused')
  child.owned = SCRCPY
  void h.manager.stop(id)
  assert.equal(h.manager.ownedTarget?.(), null, 'stop requested')
})

test('real MirrorManager.ownedTarget: a plain helper without ownedPid yields no target', async () => {
  const h = makeHarness()
  const { child } = await h.run()
  assert.equal(h.manager.status().state, 'running')
  assert.equal(typeof (child as unknown as { ownedPid?: unknown }).ownedPid, 'undefined')
  assert.equal(h.manager.ownedTarget?.(), null)
})

test('real MirrorManager.ownedTarget: after the helper exits the target is gone and a new session gets a new id', async () => {
  const h = makeHarness()
  const child = h.queueChild(new OwnedFake()) as OwnedFake
  await h.run()
  const first = h.manager.ownedTarget?.()
  assert.ok(first)
  child.exit(0, null)
  await flush(); await flush()
  assert.equal(h.manager.ownedTarget?.(), null)
})

test('every hide names its reason and is logged once per change, not per sample', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  const h = r.last()
  h.emit(WIN); h.emit(WIN)
  h.emit({ ...WIN, frontPid: 777 }); h.emit({ ...WIN, frontPid: 777 })
  h.emit({ ...WIN, frontPid: null })
  h.emit({ ...WIN, onScreen: false })
  h.emit({ ...WIN, frontPid: OWN })
  h.emit(WIN)
  assert.deepEqual(r.logs, [
    '[companion] bar shown: front mirror',
    `[companion] bar hidden: front unrelated (front=777 mirror=${SCRCPY} own=${OWN})`,
    '[companion] bar hidden: front unknown (front=null mirror=555 own=100)',
    '[companion] bar hidden: window off-screen',
    '[companion] bar shown: front droidwire',
    '[companion] bar shown: front mirror',
  ])
  assert.notEqual(r.bar.shown, null)
})

test('the bar reappears after an unrelated app was frontmost once the mirror is frontmost again', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  const h = r.last()
  h.emit(WIN)
  assert.notEqual(r.bar.shown, null)
  h.emit({ ...WIN, frontPid: 777 })
  assert.equal(r.bar.shown, null)
  h.emit(WIN)
  assert.notEqual(r.bar.shown, null)
})

// Cause model: every way the bar can disappear maps to exactly one logged reason, so a live run can be attributed from the log.
test('cause model: each sample cause hides the bar with its own logged reason', () => {
  const cases: Array<[string, WinSample, string]> = [
    ['off-screen', { ...WIN, onScreen: false }, 'window off-screen'],
    ['fullscreen', { ...WIN, fullscreen: true }, 'window fullscreen'],
    ['front unknown', { ...WIN, frontPid: null }, `front unknown (front=null mirror=${SCRCPY} own=${OWN})`],
    ['front changed to another app', { ...WIN, frontPid: 4242 }, `front unrelated (front=4242 mirror=${SCRCPY} own=${OWN})`],
    ['window off every display', { ...WIN, bounds: { x: 5000, y: 5000, w: 400, h: 500 } }, 'placement unavailable'],
  ]
  for (const [label, sample, reason] of cases) {
    const r = rig()
    r.set(T1)
    r.c.reconcile()
    const h = r.last()
    h.emit(WIN)
    assert.notEqual(r.bar.shown, null, label)
    h.emit(sample)
    assert.equal(r.bar.shown, null, label)
    assert.equal(r.logs[r.logs.length - 1], `[companion] bar hidden: ${reason}`, label)
    assert.equal(r.c.state(), 'tracking', `${label}: a sample cause never ends the helper`)
    h.emit(WIN)
    assert.notEqual(r.bar.shown, null, `${label}: recovers on the next clear sample`)
  }
})

test('cause model: each helper end destroys the bar, blocks the session and logs its reason; a requested stop does not', () => {
  const ends: Array<[WinEnd['reason'], string | undefined, string]> = [
    ['stale', undefined, 'stale'],
    ['hello-timeout', undefined, 'hello-timeout'],
    ['gone', undefined, 'gone'],
    ['violation', 'bad line', 'violation: bad line'],
    ['exited', 'no hello', 'exited: no hello'],
    ['spawn-failed', 'ENOENT', 'spawn-failed: ENOENT'],
    ['reap-timeout', 'stale', 'reap-timeout: stale'],
  ]
  for (const [reason, detail, text] of ends) {
    const r = rig()
    r.set(T1)
    r.c.reconcile()
    r.last().emit(WIN)
    r.last().end(reason, detail)
    assert.equal(r.bar.shown, null, reason)
    assert.equal(r.bar.log[r.bar.log.length - 1], 'destroy', reason)
    assert.equal(r.logs[r.logs.length - 1], `[companion] helper ended (${text}); bar stays hidden for this session`, reason)
    assert.equal(r.c.state(), 'blocked', reason)
    r.c.reconcile(); r.c.reconcile()
    assert.equal(r.handles.length, 1, `${reason}: no restart loop`)
  }
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  r.last().emit(WIN)
  r.last().end('stopped')
  assert.equal(r.logs.some(l => l.includes('helper ended')), false)
})

test('cause model: a target change destroys the bar with a logged reason and a new helper logs its first decision again', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  r.last().emit(WIN)
  r.set({ sessionId: 's2', pid: SCRCPY + 1 })
  r.c.reconcile()
  assert.ok(r.logs.includes('[companion] bar destroyed: target changed or gone'))
  assert.equal(r.handles.length, 2)
  r.last().emit({ ...WIN, frontPid: SCRCPY + 1 })
  assert.equal(r.logs.filter(l => l === '[companion] bar shown: front mirror').length, 2, 'the first decision of a new helper is logged again')
})

test('cause model: a failing window show is logged as a hide, never as shown; long helper detail is truncated', () => {
  const bar = new FakeBar()
  bar.show = () => { throw new Error('window gone') }
  const logs: string[] = []
  const hs: FakeHandle[] = []
  const c = createCompanion({ target: () => T1, startHelper: () => { const h = new FakeHandle(); hs.push(h); return h }, bar, displays: () => [DISPLAY], ownPid: OWN, log: m => logs.push(m) })
  c.reconcile()
  hs[0].emit(WIN)
  assert.deepEqual(logs, ['[companion] bar hidden: window show failed'])
  hs[0].end('violation', 'x'.repeat(300))
  assert.equal(logs[1], `[companion] helper ended (violation: ${'x'.repeat(80)}); bar stays hidden for this session`)
})

test('cause model: the io helper end is logged and blocks like the others', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  r.last().end('io', 'write failed')
  assert.equal(r.c.state(), 'blocked')
  assert.match(r.logs[r.logs.length - 1], /helper ended \(io: write failed\)/)
})

// Window binding: the helper binds to one window id; the controller keeps it and never rebinds a refused or lost session.
test('binding: a different window id for the same session refuses the binding, destroys the bar and blocks the session', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  r.last().emit(WIN)
  assert.notEqual(r.bar.shown, null)
  r.last().emit({ ...WIN, windowId: 8 } as WinSample)
  assert.equal(r.bar.shown, null)
  assert.ok(r.logs.includes('[companion] bar hidden: window id changed; binding refused for this session'))
  assert.equal(r.c.state(), 'blocked')
  r.c.reconcile(); r.c.reconcile()
  assert.equal(r.handles.length, 1, 'no rebind for the same session')
})

test('binding: ambiguous, refused and lost are final for the session; a new session binds fresh', () => {
  for (const [sample, text] of [
    [{ kind: 'ambiguous', count: 2 }, 'window ambiguous (2)'],
    [{ kind: 'refused' }, 'window refused'],
    [{ kind: 'lost' }, 'bound window lost'],
  ] as Array<[WinSample, string]>) {
    const r = rig()
    r.set(T1)
    r.c.reconcile()
    r.last().emit(WIN)
    r.last().emit(sample)
    assert.equal(r.bar.shown, null, text)
    assert.ok(r.logs.includes(`[companion] bar hidden: ${text}; binding refused for this session`), text)
    assert.equal(r.c.state(), 'blocked', text)
    r.c.reconcile()
    assert.equal(r.handles.length, 1, `${text}: same session not restarted`)
    r.set({ sessionId: 's2', pid: SCRCPY + 9 })
    r.c.reconcile()
    assert.equal(r.handles.length, 2, `${text}: a new session starts a new helper`)
    r.last().emit({ ...WIN, windowId: 99, frontPid: SCRCPY + 9 } as WinSample)
    assert.notEqual(r.bar.shown, null, `${text}: the new session binds its own window id`)
  }
})

test('binding: auxiliary windows of the same owner (aux > 0) do not hide the bar while the bound id is reported', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  r.last().emit(WIN)
  r.last().emit({ ...WIN, aux: 3 } as WinSample)
  assert.notEqual(r.bar.shown, null)
})

test('binding: samples after refusal are ignored and cannot show the bar again', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  const h = r.last()
  h.emit(WIN)
  h.emit({ kind: 'lost' })
  h.emit(WIN)
  assert.equal(r.bar.shown, null)
  assert.equal(r.bar.log[r.bar.log.length - 1], 'destroy', 'the bar window was destroyed and nothing re-showed it')
  assert.equal(r.bar.log.filter(x => x === 'show').length, 1)
})

test('binding: none before binding only hides; none after binding refuses the session (window list failure is not trusted)', () => {
  const r = rig()
  r.set(T1)
  r.c.reconcile()
  r.last().emit({ kind: 'none' })
  assert.equal(r.c.state(), 'tracking')
  r.last().emit(WIN)
  assert.notEqual(r.bar.shown, null)
  r.last().emit({ kind: 'none' })
  assert.equal(r.bar.shown, null)
  assert.ok(r.logs.includes('[companion] bar hidden: window vanished; binding refused for this session'))
  assert.equal(r.c.state(), 'blocked')
})
