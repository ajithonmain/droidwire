import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

// Tests for the not-yet-written checksum-executor.ts. Imported dynamically so each test fails on its own while red.
// No real process, adb or real timer is used: only FakeChild and FakeTimers below.

type Mod = typeof import('../src/main/lib/checksum-executor.ts')
async function load(): Promise<Mod> {
  return await import('../src/main/lib/checksum-executor.ts')
}

type Listener = (...args: any[]) => void

class FakeStream {
  listeners: Array<(chunk: Buffer | string) => void> = []
  on(event: 'data', listener: (chunk: Buffer | string) => void): this {
    if (event === 'data') this.listeners.push(listener)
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
  killImpl: ((signal: string) => boolean) | undefined
  private handlers: Record<string, Listener[]> = {}
  constructor(opts: { pid?: number | undefined; noStdout?: boolean } = {}) {
    this.pid = 'pid' in opts ? opts.pid : 1234
    this.stdout = opts.noStdout ? null : new FakeStream()
    this.stderr = new FakeStream()
  }
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean {
    this.killCalls.push(signal)
    if (this.killImpl) return this.killImpl(signal)
    return true
  }
  on(event: string, listener: Listener): this {
    ;(this.handlers[event] ||= []).push(listener)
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

const SERIAL = '192.168.1.77:5555'
const OPTS = { timeoutMs: 1000, maxOutputBytes: 100 }

interface Harness {
  mod: Mod
  timers: FakeTimers
  children: FakeChild[]
  spawnCalls: Array<{ executable: string; args: string[]; env: Record<string, string | undefined> }>
  deps: any
  run(over?: { serial?: string; command?: string; timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal }): Run
}
interface Run {
  promise: Promise<string>
  ctl: AbortController
  settled: number
  value?: string
  error?: any
}

async function harness(depOver: Record<string, unknown> = {}, childOpts: { pid?: number | undefined; noStdout?: boolean } = {}): Promise<Harness> {
  const mod = await load()
  const timers = new FakeTimers()
  const children: FakeChild[] = []
  const spawnCalls: Harness['spawnCalls'] = []
  const deps = {
    spawn: (executable: string, args: string[], env: Record<string, string | undefined>) => {
      spawnCalls.push({ executable, args, env })
      const c = new FakeChild(childOpts)
      children.push(c)
      return c
    },
    executable: () => '/opt/adb',
    env: () => ({ PATH: '/bin', HOME: '/Users/bob' }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    killGraceMs: 200,
    killWaitMs: 300,
    ...depOver
  }
  const shell = mod.createRemoteShell(deps)
  const h: Harness = {
    mod,
    timers,
    children,
    spawnCalls,
    deps,
    run(over = {}) {
      const ctl = new AbortController()
      const promise = shell(over.serial ?? SERIAL, over.command ?? 'sha256sum /sdcard/x', {
        timeoutMs: over.timeoutMs ?? OPTS.timeoutMs,
        maxOutputBytes: over.maxOutputBytes ?? OPTS.maxOutputBytes,
        signal: over.signal ?? ctl.signal
      })
      const run: Run = { promise, ctl, settled: 0 }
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
  }
  return h
}

async function failure(_h: Harness, p: Promise<string>): Promise<any> {
  try {
    await p
  } catch (e) {
    return e
  }
  assert.fail('expected rejection')
}

describe('createRemoteShell construction', () => {
  const good = () => ({
    spawn: () => new FakeChild(),
    executable: () => 'adb',
    env: () => ({}),
    setTimer: () => 0,
    clearTimer: () => undefined
  })
  for (const key of ['spawn', 'executable', 'env', 'setTimer', 'clearTimer']) {
    test(`throws when ${key} is missing`, async () => {
      const mod = await load()
      const d: any = good()
      delete d[key]
      assert.throws(() => mod.createRemoteShell(d))
    })
    test(`throws when ${key} is not a function`, async () => {
      const mod = await load()
      const d: any = good()
      d[key] = 'nope'
      assert.throws(() => mod.createRemoteShell(d))
    })
  }
  for (const key of ['killGraceMs', 'killWaitMs', 'maxStderrBytes']) {
    for (const bad of [NaN, 0, -1, 1.5, Infinity, '5', null]) {
      test(`throws for ${key}=${String(bad)}`, async () => {
        const mod = await load()
        assert.throws(() => mod.createRemoteShell({ ...good(), [key]: bad } as any))
      })
    }
    test(`accepts undefined ${key}`, async () => {
      const mod = await load()
      assert.doesNotThrow(() => mod.createRemoteShell({ ...good(), [key]: undefined } as any))
    })
  }
})

describe('input validation', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['empty serial', { serial: '' }],
    ['serial with NUL', { serial: 'ab\0c' }],
    ['serial over 256', { serial: 'a'.repeat(257) }],
    ['empty command', { command: '' }],
    ['command with NUL', { command: 'ls\0' }],
    ['non-string command', { command: 5 }],
    ['timeoutMs NaN', { timeoutMs: NaN }],
    ['timeoutMs zero', { timeoutMs: 0 }],
    ['timeoutMs fractional', { timeoutMs: 1.5 }],
    ['timeoutMs Infinity', { timeoutMs: Infinity }],
    ['maxOutputBytes negative', { maxOutputBytes: -1 }],
    ['maxOutputBytes string', { maxOutputBytes: '5' }],
    ['signal not AbortSignal', { signal: {} }]
  ]
  for (const [name, over] of cases) {
    test(`rejects ${name} with spawn-error and never spawns`, async () => {
      const h = await harness()
      const run = h.run(over as any)
      const err = await failure(h, run.promise)
      assert.ok(err instanceof h.mod.RemoteExecError)
      assert.equal(err.kind, 'spawn-error')
      assert.equal(h.spawnCalls.length, 0)
    })
  }
  const depCases: Array<[string, Record<string, unknown>]> = [
    ['executable empty', { executable: () => '' }],
    ['executable non-string', { executable: () => 5 }],
    ['executable with NUL', { executable: () => 'a\0b' }],
    ['executable throws', { executable: () => { throw new Error('x') } }],
    ['env throws', { env: () => { throw new Error('x') } }]
  ]
  for (const [name, over] of depCases) {
    test(`${name} gives spawn-error without spawn`, async () => {
      const h = await harness(over)
      const err = await failure(h, h.run().promise)
      assert.equal(err.kind, 'spawn-error')
      assert.equal(h.spawnCalls.length, 0)
    })
  }
})

describe('spawn call', () => {
  test('argv is fixed and hostile command stays one element', async () => {
    const h = await harness()
    const cmd = `a 'b'; rm -rf "/" $(x) \`y\``
    h.run({ command: cmd })
    await flush()
    assert.equal(h.spawnCalls.length, 1)
    assert.deepEqual(h.spawnCalls[0].args, ['-s', SERIAL, 'shell', cmd])
    assert.equal(h.spawnCalls[0].executable, '/opt/adb')
  })
  test('env is a plain copy of env()', async () => {
    const source = { PATH: '/bin', X: undefined as string | undefined }
    const h = await harness({ env: () => source })
    h.run()
    await flush()
    const passed = h.spawnCalls[0].env
    assert.notEqual(passed, source)
    assert.deepEqual(passed, source)
    assert.equal(Object.getPrototypeOf(passed), Object.prototype)
    source.PATH = 'changed'
    assert.equal(passed.PATH, '/bin')
  })
  test('spawn called once per shell call', async () => {
    const h = await harness()
    h.run()
    h.run()
    await flush()
    assert.equal(h.spawnCalls.length, 2)
  })
  test('timeout timer armed after spawn with timeoutMs', async () => {
    const h = await harness()
    h.run()
    await flush()
    assert.deepEqual(h.timers.pending().map((t) => t.ms), [1000])
  })
})

describe('success path', () => {
  test('concatenates mixed chunks split inside a multibyte character', async () => {
    const h = await harness()
    const run = h.run({ maxOutputBytes: 1000 })
    await flush()
    const c = h.children[0]
    const euro = Buffer.from('€')
    c.emitData('stdout', Buffer.concat([Buffer.from('a'), euro.subarray(0, 2)]))
    c.emitData('stdout', euro.subarray(2))
    c.emitData('stdout', 'tail\n')
    c.emitClose(0, null)
    assert.equal(await run.promise, 'a€tail\n')
  })
  test('null stdout resolves empty string', async () => {
    const h = await harness({}, { noStdout: true })
    const run = h.run()
    await flush()
    h.children[0].emitClose(0, null)
    assert.equal(await run.promise, '')
  })
  test('timers cleared and abort listener removed on settle', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitClose(0, null)
    await run.promise
    assert.equal(h.timers.pending().length, 0)
    assert.ok(h.timers.all.every((t) => t.cleared || t.fired))
    run.ctl.abort()
    await flush()
    assert.deepEqual(h.children[0].killCalls, [])
    assert.equal(run.settled, 1)
  })
  test('exit 0 with stderr text still resolves stdout', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitData('stderr', 'warning')
    h.children[0].emitData('stdout', 'ok')
    h.children[0].emitClose(0, null)
    assert.equal(await run.promise, 'ok')
  })
})

describe('output cap', () => {
  test('exactly N bytes accepted', async () => {
    const h = await harness()
    const run = h.run({ maxOutputBytes: 5 })
    await flush()
    h.children[0].emitData('stdout', Buffer.from('abc'))
    h.children[0].emitData('stdout', 'de')
    h.children[0].emitClose(0, null)
    assert.equal(await run.promise, 'abcde')
  })
  test('overflow rejects output-overflow, kills SIGTERM once, ignores further data', async () => {
    const h = await harness()
    const run = h.run({ maxOutputBytes: 5 })
    await flush()
    const c = h.children[0]
    c.emitData('stdout', 'abc')
    c.emitData('stdout', 'def')
    assert.deepEqual(c.killCalls, ['SIGTERM'])
    c.emitData('stdout', 'more')
    c.emitData('stdout', 'more')
    assert.deepEqual(c.killCalls, ['SIGTERM'])
    c.emitClose(null, 'SIGTERM')
    const err = await failure(h, run.promise)
    assert.equal(err.kind, 'output-overflow')
    assert.equal(err.childClosed, true)
    assert.ok(!String(err.message).includes('abcdef'))
  })
  test('multibyte counts as bytes', async () => {
    const h = await harness()
    const run = h.run({ maxOutputBytes: 5 })
    await flush()
    h.children[0].emitData('stdout', '€€')
    assert.deepEqual(h.children[0].killCalls, ['SIGTERM'])
    h.children[0].emitClose(null, 'SIGTERM')
    assert.equal((await failure(h, run.promise)).kind, 'output-overflow')
  })
  test('stderr does not count toward the cap', async () => {
    const h = await harness()
    const run = h.run({ maxOutputBytes: 5 })
    await flush()
    h.children[0].emitData('stderr', 'x'.repeat(10000))
    h.children[0].emitData('stdout', 'abc')
    h.children[0].emitClose(0, null)
    assert.equal(await run.promise, 'abc')
    assert.deepEqual(h.children[0].killCalls, [])
  })
})

describe('stderr bounds', () => {
  test('default retains first 4096 bytes', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitData('stderr', 'a'.repeat(4096))
    h.children[0].emitData('stderr', 'b'.repeat(100000))
    h.children[0].emitClose(1, null)
    const err = await failure(h, run.promise)
    assert.ok(!String(err.message).includes('b'))
    assert.ok(String(err.message).length <= 4096)
    assert.ok(String(err.message).startsWith('aaaa'))
  })
  test('custom maxStderrBytes retains only the first bytes', async () => {
    const h = await harness({ maxStderrBytes: 10 })
    const run = h.run()
    await flush()
    h.children[0].emitData('stderr', Buffer.from('0123456789ABCDEF'))
    h.children[0].emitClose(1, null)
    const err = await failure(h, run.promise)
    assert.equal(err.message, '0123456789')
  })
})

describe('kill ladder', () => {
  const triggers: Array<[string, string, (h: Harness, r: Run) => void]> = [
    ['timeout', 'timeout', (h) => h.timers.fire(1000)],
    ['cancelled', 'cancelled', (_h, r) => r.ctl.abort()],
    ['post-spawn error', 'spawn-error', (h) => h.children[0].emitError()],
    ['output-overflow', 'output-overflow', (h) => h.children[0].emitData('stdout', 'x'.repeat(101))]
  ]
  for (const [name, kind, trigger] of triggers) {
    describe(name, () => {
      test('SIGTERM once, grace timer armed, pending until close, then childClosed true', async () => {
        const h = await harness()
        const run = h.run()
        await flush()
        trigger(h, run)
        await flush()
        const c = h.children[0]
        assert.deepEqual(c.killCalls, ['SIGTERM'])
        assert.ok(h.timers.pending().some((t) => t.ms === 200))
        assert.ok(!h.timers.pending().some((t) => t.ms === 1000))
        assert.equal(run.settled, 0)
        c.emitClose(null, 'SIGTERM')
        await flush()
        assert.equal(run.settled, 1)
        assert.equal(run.error.kind, kind)
        assert.equal(run.error.childClosed, true)
        assert.equal(h.timers.pending().length, 0)
        assert.deepEqual(c.killCalls, ['SIGTERM'])
      })
      test('SIGKILL after grace, still pending, close settles with childClosed true', async () => {
        const h = await harness()
        const run = h.run()
        await flush()
        trigger(h, run)
        h.timers.fire(200)
        await flush()
        const c = h.children[0]
        assert.deepEqual(c.killCalls, ['SIGTERM', 'SIGKILL'])
        assert.ok(h.timers.pending().some((t) => t.ms === 300))
        assert.equal(run.settled, 0)
        c.emitClose(null, 'SIGKILL')
        await flush()
        assert.equal(run.settled, 1)
        assert.equal(run.error.kind, kind)
        assert.equal(run.error.childClosed, true)
        assert.equal(h.timers.pending().length, 0)
      })
      test('killWait expiry rejects childClosed false with "not confirmed"', async () => {
        const h = await harness()
        const run = h.run()
        await flush()
        trigger(h, run)
        h.timers.fire(200)
        h.timers.fire(300)
        await flush()
        assert.equal(run.settled, 1)
        assert.equal(run.error.kind, kind)
        assert.equal(run.error.childClosed, false)
        assert.ok(String(run.error.message).includes('not confirmed'))
        assert.deepEqual(h.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
        // late events are ignored
        h.children[0].emitClose(null, 'SIGKILL')
        h.children[0].emitError()
        h.children[0].emitData('stdout', 'late')
        h.timers.fire(200)
        await flush()
        assert.equal(run.settled, 1)
        assert.deepEqual(h.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
      })
    })
  }
  test('kill throwing does not break the ladder or settle early', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].killImpl = () => {
      throw new Error('no such process')
    }
    h.timers.fire(1000)
    await flush()
    assert.equal(run.settled, 0)
    h.timers.fire(200)
    await flush()
    assert.deepEqual(h.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
    assert.equal(run.settled, 0)
    h.timers.fire(300)
    await flush()
    assert.equal(run.settled, 1)
    assert.equal(run.error.kind, 'timeout')
    assert.equal(run.error.childClosed, false)
  })
  test('kill returning false does not settle early', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].killImpl = () => false
    h.timers.fire(1000)
    await flush()
    assert.equal(run.settled, 0)
    assert.ok(h.timers.pending().some((t) => t.ms === 200))
  })
  test('synchronous close inside kill settles once with no SIGKILL', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    const c = h.children[0]
    c.killImpl = () => {
      c.emitClose(null, 'SIGTERM')
      return true
    }
    h.timers.fire(1000)
    await flush()
    assert.equal(run.settled, 1)
    assert.equal(run.error.kind, 'timeout')
    assert.equal(run.error.childClosed, true)
    assert.deepEqual(c.killCalls, ['SIGTERM'])
    h.timers.fire(200)
    await flush()
    assert.deepEqual(c.killCalls, ['SIGTERM'])
    assert.equal(h.timers.pending().length, 0)
  })
  test('second failure trigger during ladder does not re-signal', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.timers.fire(1000)
    run.ctl.abort()
    h.children[0].emitData('stdout', 'x'.repeat(500))
    await flush()
    assert.deepEqual(h.children[0].killCalls, ['SIGTERM'])
    h.children[0].emitClose(null, 'SIGTERM')
    await flush()
    assert.equal(run.error.kind, 'timeout')
    assert.equal(run.settled, 1)
  })
})

describe('timeout and cancel', () => {
  test('already aborted signal rejects cancelled without spawn', async () => {
    const h = await harness()
    const ctl = new AbortController()
    ctl.abort()
    const err = await failure(h, h.run({ signal: ctl.signal }).promise)
    assert.equal(err.kind, 'cancelled')
    assert.equal(h.spawnCalls.length, 0)
  })
  test('abort after clean close does nothing', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitClose(0, null)
    await run.promise
    run.ctl.abort()
    await flush()
    assert.deepEqual(h.children[0].killCalls, [])
  })
})

describe('nonzero exit', () => {
  test('message equals stderr text trimmed exactly', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    const text = 'sha256sum: /sdcard/x: No such file or directory'
    h.children[0].emitData('stderr', `${text}\n`)
    h.children[0].emitClose(1, null)
    const err = await failure(h, run.promise)
    assert.equal(err.kind, 'nonzero-exit')
    assert.equal(err.exitCode, 1)
    assert.equal(err.childClosed, true)
    assert.equal(err.message, text)
  })
  test('empty stderr gives exit code message', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitClose(7, null)
    const err = await failure(h, run.promise)
    assert.equal(err.message, 'remote command exited with code 7')
    assert.equal(err.exitCode, 7)
  })
  test('signal death records signal', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitClose(null, 'SIGSEGV')
    const err = await failure(h, run.promise)
    assert.equal(err.kind, 'nonzero-exit')
    assert.equal(err.signal, 'SIGSEGV')
    assert.equal(err.exitCode, null)
    assert.ok(String(err.message).includes('terminated by signal SIGSEGV'))
    assert.equal(err.childClosed, true)
  })
})

describe('redaction', () => {
  test('serial, home paths and control chars are scrubbed, command never included', async () => {
    const h = await harness()
    const run = h.run({ command: 'sha256sum /sdcard/SECRETPATH' })
    await flush()
    h.children[0].emitData(
      'stderr',
      `device ${SERIAL} failed at /Users/alice/x and /home/bob/y\x07\x1b[31m\ttab\nline2 ${SERIAL}`
    )
    h.children[0].emitClose(1, null)
    const err = await failure(h, run.promise)
    for (const text of [String(err.message), String(err.diagnostic)]) {
      assert.ok(!text.includes(SERIAL))
      assert.ok(!text.includes('alice'))
      assert.ok(!text.includes('bob'))
      assert.ok(!text.includes('SECRETPATH'))
      assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(text))
    }
    assert.ok(err.message.includes('<serial>'))
    assert.ok(err.message.includes('~/x'))
    assert.ok(err.message.includes('\t'))
    assert.ok(err.message.includes('\n'))
  })
  test('message bounded even with huge stderr', async () => {
    const h = await harness()
    const run = h.run()
    await flush()
    h.children[0].emitData('stderr', 'z'.repeat(1_000_000))
    h.children[0].emitClose(1, null)
    const err = await failure(h, run.promise)
    assert.ok(String(err.message).length <= 8192)
  })
})

describe('spawn failures', () => {
  test('spawn throwing gives spawn-error, no kill, no armed timers', async () => {
    const h = await harness({
      spawn: () => {
        throw new Error('ENOENT /Users/alice/adb')
      }
    })
    const err = await failure(h, h.run().promise)
    assert.equal(err.kind, 'spawn-error')
    assert.equal(h.timers.pending().length, 0)
    assert.ok(!String(err.message).includes('alice'))
  })
  test('error event before pid settles spawn-error without kill', async () => {
    const h = await harness({}, { pid: undefined })
    const run = h.run()
    await flush()
    h.children[0].emitError(new Error('spawn ENOENT'))
    const err = await failure(h, run.promise)
    assert.equal(err.kind, 'spawn-error')
    assert.deepEqual(h.children[0].killCalls, [])
    assert.equal(h.timers.pending().length, 0)
  })
})

describe('ownership', () => {
  test('only SIGTERM/SIGKILL on the spawned child; concurrent calls are independent', async () => {
    const h = await harness()
    const a = h.run({ serial: 'A1' })
    const b = h.run({ serial: 'B2' })
    await flush()
    assert.equal(h.children.length, 2)
    a.ctl.abort()
    await flush()
    assert.deepEqual(h.children[0].killCalls, ['SIGTERM'])
    assert.deepEqual(h.children[1].killCalls, [])
    h.children[1].emitData('stdout', 'bee')
    h.children[1].emitClose(0, null)
    assert.equal(await b.promise, 'bee')
    assert.equal(a.settled, 0)
    h.children[0].emitClose(null, 'SIGTERM')
    await flush()
    assert.equal(a.error.kind, 'cancelled')
    for (const c of h.children) for (const s of c.killCalls) assert.ok(s === 'SIGTERM' || s === 'SIGKILL')
  })
  test('timeout of one call leaves the other resolvable', async () => {
    const h = await harness()
    const a = h.run({ timeoutMs: 1000 })
    const b = h.run({ timeoutMs: 5000 })
    await flush()
    h.timers.fire(1000)
    await flush()
    assert.deepEqual(h.children[0].killCalls, ['SIGTERM'])
    assert.deepEqual(h.children[1].killCalls, [])
    h.children[1].emitClose(0, null)
    assert.equal(await b.promise, '')
    h.children[0].emitClose(null, 'SIGTERM')
    await flush()
    assert.equal(a.error.kind, 'timeout')
  })
})
