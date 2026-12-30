import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import v8 from 'node:v8'
import vm from 'node:vm'
import { createRemoteShell, RemoteExecError } from '../src/main/lib/checksum-executor.ts'

// Wave 12 red tests for the executor: retained output must be bounded COPIES (not views pinning big backing stores),
// and an AbortSignal aborted synchronously from inside any injected callback must never be lost. No real process, adb
// or real timer is used: only the fakes below.

type Listener = (...args: any[]) => void

class FakeStream {
  listeners: Array<(chunk: Buffer | string) => void> = []
  onRegister: (() => void) | undefined
  on(event: 'data', listener: (chunk: Buffer | string) => void): this {
    if (event === 'data') {
      this.listeners.push(listener)
      if (this.onRegister) this.onRegister()
    }
    return this
  }
  emit(chunk: Buffer | string): void {
    for (const l of [...this.listeners]) l(chunk)
  }
}

class FakeChild {
  pid: number | undefined
  stdout: FakeStream | null
  stderr: FakeStream | null
  killCalls: string[] = []
  onErrorRegister: (() => void) | undefined
  private handlers: Record<string, Listener[]> = {}
  constructor(opts: { pid?: number | undefined } = {}) {
    this.pid = 'pid' in opts ? opts.pid : 1234
    this.stdout = new FakeStream()
    this.stderr = new FakeStream()
  }
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean {
    this.killCalls.push(signal)
    return true
  }
  on(event: string, listener: Listener): this {
    ;(this.handlers[event] ||= []).push(listener)
    if (event === 'error' && this.onErrorRegister) this.onErrorRegister()
    return this
  }
  emitData(kind: 'stdout' | 'stderr', chunk: Buffer | string): void {
    const s = kind === 'stdout' ? this.stdout : this.stderr
    if (s) s.emit(chunk)
  }
  emitClose(code: number | null, signal: string | null = null): void {
    for (const l of [...(this.handlers.close ?? [])]) l(code, signal)
  }
  emitError(err: Error = new Error('boom')): void {
    for (const l of [...(this.handlers.error ?? [])]) l(err)
  }
}

interface TimerRec {
  fn: () => void
  ms: number
  cleared: boolean
  fired: boolean
}
class FakeTimers {
  all: TimerRec[] = []
  setTimer = (fn: () => void, ms: number): unknown => {
    const rec: TimerRec = { fn, ms, cleared: false, fired: false }
    this.all.push(rec)
    return rec
  }
  clearTimer = (h: unknown): void => {
    ;(h as TimerRec).cleared = true
  }
  pending(): TimerRec[] {
    return this.all.filter((t) => !t.cleared && !t.fired)
  }
  fire(ms: number): void {
    for (const t of this.pending().filter((x) => x.ms === ms)) {
      t.fired = true
      t.fn()
    }
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

const SERIAL = '192.168.1.77:5555'

// ---------------------------------------------------------------------------------------------------------------
// gc helpers
// ---------------------------------------------------------------------------------------------------------------

type GcFn = (opts?: { type?: string; execution?: string }) => unknown

function getGc(): GcFn {
  v8.setFlagsFromString('--expose-gc')
  const g: unknown = vm.runInNewContext('gc')
  if (typeof g !== 'function') assert.fail('gc is not obtainable (v8 --expose-gc via vm failed); retention tests cannot run')
  return g as GcFn
}

/**
 * Collects until the WeakRef clears or attempts run out. Returns whether the target was collected.
 * Async major gc is used on purpose: a synchronous gc() scans the stack conservatively and can see stale references.
 */
async function collected(ref: WeakRef<object>): Promise<boolean> {
  const gc = getGc()
  for (let i = 0; i < 8; i++) {
    await gc({ type: 'major', execution: 'async' })
    await tick()
    if (ref.deref() === undefined) return true
  }
  return false
}

const HUGE = 32 * 1024 * 1024

/** Emits a chunk that is a view over a huge buffer. Kept in its own frame so no local survives the call. */
function emitView(child: FakeChild, kind: 'stdout' | 'stderr', text: string, wholeBuffer: boolean): WeakRef<ArrayBuffer> {
  const big = Buffer.alloc(HUGE)
  big.write(text, 0, 'utf8')
  const chunk = wholeBuffer ? big : big.subarray(0, Buffer.byteLength(text))
  child.emitData(kind, chunk)
  return new WeakRef(big.buffer as ArrayBuffer)
}

// ---------------------------------------------------------------------------------------------------------------
// rig
// ---------------------------------------------------------------------------------------------------------------

interface Tracked {
  ctl: AbortController
  signal: AbortSignal
  active: Set<unknown>
  adds: number
  removes: number
}

/** A real AbortSignal whose abort listeners are tracked. once-listeners that fire count as removed. */
function trackSignal(): Tracked {
  const ctl = new AbortController()
  const signal = ctl.signal
  const active = new Set<unknown>()
  const wrapped = new Map<unknown, (ev: unknown) => void>()
  const t: Tracked = { ctl, signal, active, adds: 0, removes: 0 }
  const origAdd = signal.addEventListener.bind(signal)
  const origRemove = signal.removeEventListener.bind(signal)
  ;(signal as any).addEventListener = (type: string, listener: any, opts?: any): void => {
    if (type !== 'abort') return origAdd(type, listener, opts)
    t.adds++
    active.add(listener)
    const w = (ev: unknown): void => {
      if (opts && typeof opts === 'object' && opts.once) active.delete(listener)
      listener(ev)
    }
    wrapped.set(listener, w)
    origAdd(type, w, opts)
  }
  ;(signal as any).removeEventListener = (type: string, listener: any, opts?: any): void => {
    if (type !== 'abort') return origRemove(type, listener, opts)
    t.removes++
    active.delete(listener)
    const w = wrapped.get(listener)
    if (w) origRemove(type, w, opts)
  }
  assert.ok(signal instanceof AbortSignal)
  return t
}

interface RigHooks {
  onExecutable?: () => void
  onEnv?: () => void
  onSpawn?: () => void
  throwInSpawn?: boolean
  makeChild?: () => FakeChild
  executable?: () => string
  env?: () => Record<string, string | undefined>
}

interface Run {
  promise: Promise<string>
  settled: number
  value?: string
  error?: any
}

function rig(hooks: RigHooks = {}) {
  const timers = new FakeTimers()
  const children: FakeChild[] = []
  const counts = { executable: 0, env: 0, spawn: 0 }
  const tracked = trackSignal()
  const seen = { listenersAtSpawn: -1 }
  const shell = createRemoteShell({
    spawn: () => {
      counts.spawn++
      seen.listenersAtSpawn = tracked.active.size
      if (hooks.onSpawn) hooks.onSpawn()
      if (hooks.throwInSpawn) throw new Error('spawn exploded')
      const c = hooks.makeChild ? hooks.makeChild() : new FakeChild()
      children.push(c)
      return c
    },
    executable: () => {
      counts.executable++
      if (hooks.onExecutable) hooks.onExecutable()
      return hooks.executable ? hooks.executable() : '/opt/adb'
    },
    env: () => {
      counts.env++
      if (hooks.onEnv) hooks.onEnv()
      return hooks.env ? hooks.env() : { PATH: '/bin' }
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    killGraceMs: 200,
    killWaitMs: 300
  })
  const start = (): Run => {
    const promise = shell(SERIAL, 'sha256sum /sdcard/x', { timeoutMs: 1000, maxOutputBytes: 100, signal: tracked.signal })
    const run: Run = { promise, settled: 0 }
    promise.then(
      (v) => {
        run.settled++
        run.value = v
      },
      (e) => {
        run.settled++
        run.error = e
      }
    )
    return run
  }
  return { timers, children, counts, tracked, seen, start }
}

function assertClean(r: ReturnType<typeof rig>): void {
  assert.equal(r.timers.pending().length, 0, 'no armed timers may remain')
  assert.equal(r.tracked.active.size, 0, 'no abort listener may remain attached')
}

// ---------------------------------------------------------------------------------------------------------------
// A. retention
// ---------------------------------------------------------------------------------------------------------------

describe('A. retained output is a bounded copy', () => {
  test('control: gc harness collects an unreferenced huge buffer', async () => {
    const make = (): WeakRef<ArrayBuffer> => new WeakRef(Buffer.alloc(HUGE).buffer as ArrayBuffer)
    assert.ok(await collected(make()), 'gc harness cannot collect even an unreferenced buffer')
  })

  test('stderr: small view of a huge buffer does not pin the backing store while pending', async () => {
    const r = rig()
    const run = r.start()
    await flush()
    const ref = emitView(r.children[0], 'stderr', '0123456789', false)
    assert.ok(await collected(ref), 'huge ArrayBuffer still reachable while the call is pending: stderr chunk retained as a view')
    assert.equal(run.settled, 0)
    r.children[0].emitClose(1, null)
    await flush()
    assert.equal(run.error.message, '0123456789')
    assert.equal(run.error.diagnostic, '0123456789')
  })

  test('stdout: small view of a huge buffer does not pin the backing store while pending', async () => {
    const r = rig()
    const run = r.start()
    await flush()
    const ref = emitView(r.children[0], 'stdout', 'hello-0123', false)
    assert.ok(await collected(ref), 'huge ArrayBuffer still reachable while the call is pending: stdout chunk retained as a view')
    assert.equal(run.settled, 0)
    r.children[0].emitClose(0, null)
    await flush()
    assert.equal(run.value, 'hello-0123')
  })

  test('stderr cap cutting a huge chunk keeps only the bounded prefix and does not pin the buffer', async () => {
    const timers = new FakeTimers()
    const children: FakeChild[] = []
    const shell = createRemoteShell({
      spawn: () => {
        const c = new FakeChild()
        children.push(c)
        return c
      },
      executable: () => '/opt/adb',
      env: () => ({}),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      maxStderrBytes: 10
    })
    const ctl = new AbortController()
    const p = shell(SERIAL, 'x', { timeoutMs: 1000, maxOutputBytes: 100, signal: ctl.signal })
    p.catch(() => undefined)
    await flush()
    const ref = emitView(children[0], 'stderr', '0123456789', true)
    assert.ok(await collected(ref), 'huge ArrayBuffer still reachable: capped stderr prefix kept as a view of the whole chunk')
    children[0].emitClose(1, null)
    let err: any
    try {
      await p
    } catch (e) {
      err = e
    }
    assert.equal(err.message, '0123456789')
  })

  test('mutating the source buffer after emitting does not change stdout', async () => {
    const r = rig()
    const run = r.start()
    await flush()
    const src = Buffer.from('hello')
    r.children[0].emitData('stdout', src)
    src.fill(0x58)
    r.children[0].emitClose(0, null)
    await flush()
    assert.equal(run.value, 'hello')
  })

  test('mutating the source buffer after emitting does not change the stderr message', async () => {
    const r = rig()
    const run = r.start()
    await flush()
    const src = Buffer.from('some failure')
    r.children[0].emitData('stderr', src)
    src.fill(0x58)
    r.children[0].emitClose(1, null)
    await flush()
    assert.equal(run.error.message, 'some failure')
    assert.equal(run.error.diagnostic, 'some failure')
  })

  test('mutating a stderr chunk after the cap trimmed it does not change the message', async () => {
    const timers = new FakeTimers()
    const children: FakeChild[] = []
    const shell = createRemoteShell({
      spawn: () => {
        const c = new FakeChild()
        children.push(c)
        return c
      },
      executable: () => '/opt/adb',
      env: () => ({}),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      maxStderrBytes: 4
    })
    const ctl = new AbortController()
    const p = shell(SERIAL, 'x', { timeoutMs: 1000, maxOutputBytes: 100, signal: ctl.signal })
    p.catch(() => undefined)
    await flush()
    const src = Buffer.from('abcdefgh')
    children[0].emitData('stderr', src)
    src.fill(0x58)
    children[0].emitClose(1, null)
    let err: any
    try {
      await p
    } catch (e) {
      err = e
    }
    assert.equal(err.message, 'abcd')
  })
})

// ---------------------------------------------------------------------------------------------------------------
// B. abort races
// ---------------------------------------------------------------------------------------------------------------

describe('B. abort fired from inside injected callbacks', () => {
  test('pre-aborted signal rejects cancelled without calling executable, env or spawn', async () => {
    const r = rig()
    r.tracked.ctl.abort()
    const run = r.start()
    await flush()
    assert.ok(run.error instanceof RemoteExecError)
    assert.equal(run.error.kind, 'cancelled')
    assert.deepEqual(r.counts, { executable: 0, env: 0, spawn: 0 })
    assertClean(r)
  })

  test('executable() aborts: cancelled, spawn never called', async () => {
    const r = rig({ onExecutable: () => r.tracked.ctl.abort() })
    const run = r.start()
    await flush()
    assert.ok(run.error instanceof RemoteExecError, 'expected a RemoteExecError rejection')
    assert.equal(run.error.kind, 'cancelled')
    assert.equal(run.error.childClosed, true)
    assert.equal(r.counts.spawn, 0)
    assertClean(r)
  })

  test('env() aborts: cancelled, spawn never called', async () => {
    const r = rig({ onEnv: () => r.tracked.ctl.abort() })
    const run = r.start()
    await flush()
    assert.ok(run.error instanceof RemoteExecError, 'expected a RemoteExecError rejection')
    assert.equal(run.error.kind, 'cancelled')
    assert.equal(run.error.childClosed, true)
    assert.equal(r.counts.spawn, 0)
    assertClean(r)
  })

  test('executable() aborts then returns an invalid value: still cancelled, never spawns', async () => {
    const r = rig({ onExecutable: () => r.tracked.ctl.abort(), executable: () => '' })
    const run = r.start()
    await flush()
    assert.equal(run.error.kind, 'cancelled')
    assert.equal(r.counts.spawn, 0)
  })

  test('env() aborts then throws: still cancelled, never spawns', async () => {
    const r = rig({
      onEnv: () => {
        r.tracked.ctl.abort()
        throw new Error('env failed')
      }
    })
    const run = r.start()
    await flush()
    assert.equal(run.error.kind, 'cancelled')
    assert.equal(r.counts.spawn, 0)
    assertClean(r)
  })

  describe('spawn() aborts and returns a child', () => {
    test('child is owned: SIGTERM exactly once, immediately, promise pending', async () => {
      const r = rig({ onSpawn: () => r.tracked.ctl.abort() })
      const run = r.start()
      // No flush and no timers: the SIGTERM must already have been sent synchronously.
      assert.equal(r.children.length, 1)
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'], 'aborted-during-spawn child was not signalled immediately')
      await flush()
      assert.equal(run.settled, 0, 'must not settle before close or the final wait')
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      assert.ok(r.timers.pending().some((t) => t.ms === 200), 'grace timer armed')
      assert.ok(!r.timers.pending().some((t) => t.ms === 1000), 'timeout timer must not stay armed')
    })

    test('close settles cancelled with childClosed true and no further kills', async () => {
      const r = rig({ onSpawn: () => r.tracked.ctl.abort() })
      const run = r.start()
      await flush()
      r.children[0].emitClose(null, 'SIGTERM')
      await flush()
      assert.equal(run.settled, 1)
      assert.equal(run.error.kind, 'cancelled')
      assert.equal(run.error.childClosed, true)
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      assertClean(r)
    })

    test('ladder continues: SIGKILL after grace, then not confirmed after kill wait', async () => {
      const r = rig({ onSpawn: () => r.tracked.ctl.abort() })
      const run = r.start()
      await flush()
      r.timers.fire(200)
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
      assert.equal(run.settled, 0)
      r.timers.fire(300)
      await flush()
      assert.equal(run.settled, 1)
      assert.equal(run.error.kind, 'cancelled')
      assert.equal(run.error.childClosed, false)
      assert.ok(String(run.error.message).includes('not confirmed'))
      assertClean(r)
    })

    test('close after SIGKILL settles cancelled with childClosed true', async () => {
      const r = rig({ onSpawn: () => r.tracked.ctl.abort() })
      const run = r.start()
      await flush()
      r.timers.fire(200)
      r.children[0].emitClose(null, 'SIGKILL')
      await flush()
      assert.equal(run.error.kind, 'cancelled')
      assert.equal(run.error.childClosed, true)
      assertClean(r)
    })
  })

  describe('spawn() aborts and then throws', () => {
    test('cancelled (not spawn-error), no kill, no armed timers', async () => {
      const r = rig({ onSpawn: () => r.tracked.ctl.abort(), throwInSpawn: true })
      const run = r.start()
      await flush()
      assert.equal(run.settled, 1)
      assert.ok(run.error instanceof RemoteExecError)
      assert.equal(run.error.kind, 'cancelled', 'abort during a throwing spawn must report cancelled')
      assert.equal(run.error.childClosed, true)
      assert.equal(r.children.length, 0)
      assertClean(r)
    })
  })

  describe('abort from a listener registered during startup', () => {
    test('abort from the stdout data registration: cancelled, one SIGTERM, settles on close', async () => {
      const r = rig({
        makeChild: () => {
          const c = new FakeChild()
          c.stdout!.onRegister = () => {
            r.tracked.ctl.abort()
            c.emitData('stdout', 'partial')
          }
          return c
        }
      })
      const run = r.start()
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      assert.equal(run.settled, 0)
      r.children[0].emitClose(null, 'SIGTERM')
      await flush()
      assert.equal(run.error.kind, 'cancelled')
      assert.equal(run.error.childClosed, true)
      assertClean(r)
    })

    test('abort from the error event during startup: cancelled wins, one SIGTERM', async () => {
      const r = rig({
        makeChild: () => {
          const c = new FakeChild()
          c.onErrorRegister = () => {
            r.tracked.ctl.abort()
            c.emitError(new Error('late spawn error'))
          }
          return c
        }
      })
      const run = r.start()
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      assert.equal(run.settled, 0)
      r.children[0].emitClose(null, 'SIGTERM')
      await flush()
      assert.equal(run.error.kind, 'cancelled')
      assertClean(r)
    })
  })

  describe('abort listener lifecycle', () => {
    test('listener is attached before spawn runs', async () => {
      const r = rig()
      r.start()
      await flush()
      assert.ok(r.seen.listenersAtSpawn >= 1, 'abort listener must already be attached when spawn is called')
    })

    test('listener attached before executable() and env() run as well', async () => {
      let atExecutable = -1
      let atEnv = -1
      const r = rig({
        onExecutable: () => {
          atExecutable = r.tracked.active.size
        },
        onEnv: () => {
          atEnv = r.tracked.active.size
        }
      })
      r.start()
      await flush()
      assert.ok(atExecutable >= 1, 'listener missing during executable()')
      assert.ok(atEnv >= 1, 'listener missing during env()')
    })

    const paths: Array<[string, (r: ReturnType<typeof rig>) => void, RigHooks]> = [
      ['clean close', (r) => r.children[0].emitClose(0, null), {}],
      ['nonzero exit', (r) => r.children[0].emitClose(2, null), {}],
      [
        'timeout then close',
        (r) => {
          r.timers.fire(1000)
          r.children[0].emitClose(null, 'SIGTERM')
        },
        {}
      ],
      [
        'timeout then final wait expiry',
        (r) => {
          r.timers.fire(1000)
          r.timers.fire(200)
          r.timers.fire(300)
        },
        {}
      ],
      ['overflow then close', (r) => {
        r.children[0].emitData('stdout', 'x'.repeat(101))
        r.children[0].emitClose(null, 'SIGTERM')
      }, {}],
      ['abort then close', (r) => {
        r.tracked.ctl.abort()
        r.children[0].emitClose(null, 'SIGTERM')
      }, {}],
      ['error before pid', (r) => r.children[0].emitError(), { makeChild: () => new FakeChild({ pid: undefined }) }],
      ['post-spawn error then close', (r) => {
        r.children[0].emitError()
        r.children[0].emitClose(null, 'SIGTERM')
      }, {}]
    ]
    for (const [name, act, hooks] of paths) {
      test(`listener removed and no timers after: ${name}`, async () => {
        const r = rig(hooks)
        const run = r.start()
        await flush()
        act(r)
        await flush()
        assert.equal(run.settled, 1)
        assertClean(r)
      })
    }

    test('listener removed when spawn throws', async () => {
      const r = rig({ throwInSpawn: true })
      const run = r.start()
      await flush()
      assert.equal(run.error.kind, 'spawn-error')
      assertClean(r)
    })
    test('listener removed when executable() throws', async () => {
      const r = rig({
        executable: () => {
          throw new Error('x')
        }
      })
      const run = r.start()
      await flush()
      assert.equal(run.error.kind, 'spawn-error')
      assertClean(r)
    })
    test('listener removed when env() throws', async () => {
      const r = rig({
        env: () => {
          throw new Error('x')
        }
      })
      const run = r.start()
      await flush()
      assert.equal(run.error.kind, 'spawn-error')
      assertClean(r)
    })
  })

  describe('repeat and late aborts are inert', () => {
    test('abort twice (second dispatched by hand) signals once', async () => {
      const r = rig()
      const run = r.start()
      await flush()
      r.tracked.ctl.abort()
      r.tracked.ctl.abort()
      r.tracked.signal.dispatchEvent(new Event('abort'))
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      r.children[0].emitClose(null, 'SIGTERM')
      await flush()
      assert.equal(run.settled, 1)
      assert.equal(run.error.kind, 'cancelled')
    })

    test('abort after settle does nothing', async () => {
      const r = rig()
      const run = r.start()
      await flush()
      r.children[0].emitClose(0, null)
      await flush()
      assert.equal(run.settled, 1)
      r.tracked.ctl.abort()
      r.tracked.signal.dispatchEvent(new Event('abort'))
      await flush()
      assert.deepEqual(r.children[0].killCalls, [])
      assert.equal(run.settled, 1)
      assertClean(r)
    })

    test('abort after the final-wait expiry does nothing', async () => {
      const r = rig()
      const run = r.start()
      await flush()
      r.timers.fire(1000)
      r.timers.fire(200)
      r.timers.fire(300)
      await flush()
      assert.equal(run.settled, 1)
      r.tracked.signal.dispatchEvent(new Event('abort'))
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
      assert.equal(run.settled, 1)
    })
  })
})
