// Wave 17: unit tests for the real SupPort (src/main/lib/mirror-sup-port.ts) with a fake SpawnFn only.
// createNodeSupPort() is never called here. Written before the implementation: the module does not exist yet.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSupPort } from '../src/main/lib/mirror-sup-port.ts'
import type { SupHandle, SupSpawnSpec } from '../src/main/lib/mirror-sup-helper.ts'
import { createSupHelper } from '../src/main/lib/mirror-sup-helper.ts'
import { T, cat } from './fixtures/mirror-sup-fakes.ts'
import { FakeSpawn } from './fixtures/mirror-sup-port-fakes.ts'

const SPEC: SupSpawnSpec = { executable: '/sup/dwsup', args: ['--int-ms', '100', '--', '/pin/scrcpy'], env: { ADB: '/pin/adb', EMPTY: undefined } }

function open(maxChunkBytes?: number) {
  const fake = new FakeSpawn()
  const port = createSupPort(fake.fn, maxChunkBytes === undefined ? undefined : { maxChunkBytes })
  const handle = port.spawn(SPEC)
  const out: Uint8Array[] = []
  const errors: Array<{ err: Error; kind: string | undefined }> = []
  const closes: Array<[number | null, string | null]> = []
  const order: string[] = []
  handle.onStdout((c) => { out.push(c); order.push('data') })
  handle.onError((err, kind) => { errors.push({ err, kind }); order.push(`error:${kind}`) })
  handle.onClose((c, s) => { closes.push([c, s]); order.push('close') })
  return { fake, port, handle, child: fake.child, out, errors, closes, order }
}

const bytes = (n: number, fill = 7): Uint8Array => new Uint8Array(n).fill(fill)

// ================= spawn =================

test('spawn calls spawnFn exactly once with the executable, args and the pipe/pipe/ignore stdio', () => {
  const fake = new FakeSpawn()
  const port = createSupPort(fake.fn)
  port.spawn(SPEC)
  assert.equal(fake.calls.length, 1)
  const call = fake.calls[0]!
  assert.equal(call.file, '/sup/dwsup')
  assert.deepEqual(call.args, ['--int-ms', '100', '--', '/pin/scrcpy'])
  assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'ignore'])
  assert.equal(call.options.env.ADB, '/pin/adb')
})

test('spawn creating several handles calls spawnFn once per handle and keeps them independent', () => {
  const fake = new FakeSpawn()
  const port = createSupPort(fake.fn)
  const a = port.spawn(SPEC)
  const b = port.spawn(SPEC)
  assert.equal(fake.calls.length, 2)
  const aClose: number[] = []
  const bClose: number[] = []
  a.onClose((c) => aClose.push(c ?? -1))
  b.onClose((c) => bClose.push(c ?? -1))
  fake.children[0]!.emitClose(3)
  assert.deepEqual(aClose, [3])
  assert.deepEqual(bClose, [])
  assert.equal(b.writeCommand('GO\n'), true)
  assert.equal(a.writeCommand('GO\n'), false, 'a is closed')
  assert.deepEqual(fake.children[1]!.stdin!.writes, ['GO\n'])
  assert.deepEqual(fake.children[0]!.stdin!.writes, [])
})

test('a synchronous throw from spawnFn propagates unchanged', () => {
  const fake = new FakeSpawn()
  const boom = new Error('EACCES nope')
  fake.throwErr = boom
  const port = createSupPort(fake.fn)
  assert.throws(() => port.spawn(SPEC), (e: unknown) => e === boom)
  assert.equal(fake.calls.length, 1)
})

// ================= onError typing =================

test('error before spawn is typed supervisor-not-started', () => {
  const r = open()
  r.child.emitError(new Error('spawn ENOENT'))
  assert.equal(r.errors.length, 1)
  assert.equal(r.errors[0]!.kind, 'supervisor-not-started')
  assert.equal(r.errors[0]!.err.message, 'spawn ENOENT')
})

test('error after spawn is typed io', () => {
  const r = open()
  r.child.emitSpawn()
  r.child.emitError(new Error('late'))
  assert.deepEqual(r.errors.map((e) => e.kind), ['io'])
})

test('a stdin stream error is io, even before the spawn event', () => {
  const r = open()
  r.child.stdin!.emit('error', new Error('EPIPE'))
  assert.deepEqual(r.errors.map((e) => e.kind), ['io'])
  const r2 = open()
  r2.child.emitSpawn()
  r2.child.stdin!.emit('error', new Error('EPIPE'))
  assert.deepEqual(r2.errors.map((e) => e.kind), ['io'])
})

test('a stdout stream error is io, even before the spawn event', () => {
  const r = open()
  r.child.stdout!.emit('error', new Error('read failed'))
  assert.deepEqual(r.errors.map((e) => e.kind), ['io'])
  const r2 = open()
  r2.child.emitSpawn()
  r2.child.stdout!.emit('error', new Error('read failed'))
  assert.deepEqual(r2.errors.map((e) => e.kind), ['io'])
})

test('error without spawn, then close (the real ENOENT order): error typed not-started, then close delivered, in that order', () => {
  const r = open()
  r.child.emitError(new Error('spawn ENOENT'))
  r.child.emitClose(-2, null)
  assert.deepEqual(r.order, ['error:supervisor-not-started', 'close'])
  assert.deepEqual(r.closes, [[-2, null]])
})

test('errors after close are dropped', () => {
  const r = open()
  r.child.emitSpawn()
  r.child.emitClose(0)
  r.child.emitError(new Error('late'))
  r.child.stdin!.emit('error', new Error('late stdin'))
  r.child.stdout!.emit('error', new Error('late stdout'))
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.order, ['close'])
})

test('errors after close are dropped even when no spawn event was ever seen', () => {
  const r = open()
  r.child.emitClose(1)
  r.child.emitError(new Error('late'))
  assert.deepEqual(r.errors, [])
})

test('error then close keeps the order of the events; close then error drops the error', () => {
  const a = open()
  a.child.emitSpawn()
  a.child.emitError(new Error('x'))
  a.child.emitClose(1)
  assert.deepEqual(a.order, ['error:io', 'close'])
  const b = open()
  b.child.emitSpawn()
  b.child.emitClose(1)
  b.child.emitError(new Error('x'))
  assert.deepEqual(b.order, ['close'])
})

test('every error is delivered (the port does not dedupe) and carries the original Error object', () => {
  const r = open()
  r.child.emitSpawn()
  const e1 = new Error('one')
  const e2 = new Error('two')
  r.child.emitError(e1)
  r.child.stdin!.emit('error', e2)
  assert.equal(r.errors.length, 2)
  assert.equal(r.errors[0]!.err, e1)
  assert.equal(r.errors[1]!.err, e2)
})

// ================= onStdout =================

test('stdout chunks are delivered in order as Uint8Array copies', () => {
  const r = open()
  const a = Uint8Array.of(1, 2, 3)
  const b = Buffer.from([4, 5])
  r.child.out(a)
  r.child.out(b)
  assert.equal(r.out.length, 2)
  for (const c of r.out) assert.ok(c instanceof Uint8Array)
  assert.equal(Object.getPrototypeOf(r.out[1]), Uint8Array.prototype, 'a Buffer is delivered as a plain Uint8Array copy')
  assert.deepEqual([...r.out[0]!], [1, 2, 3])
  assert.deepEqual([...r.out[1]!], [4, 5])
  a[0] = 99
  b[0] = 99
  assert.deepEqual([...r.out[0]!], [1, 2, 3], 'mutating the source later does not change a delivered chunk')
  assert.deepEqual([...r.out[1]!], [4, 5])
  assert.notEqual(r.out[0]!.buffer, a.buffer)
})

test('a chunk larger than maxChunkBytes (default 65536) is split in order', () => {
  const r = open()
  const big = new Uint8Array(150000)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  r.child.out(big)
  assert.deepEqual(r.out.map((c) => c.length), [65536, 65536, 150000 - 2 * 65536])
  const joined = cat(...r.out)
  assert.equal(joined.length, big.length)
  assert.ok(joined.every((v, i) => v === big[i]))
})

test('a chunk of exactly maxChunkBytes is not split; one byte more is split in two', () => {
  const r = open()
  r.child.out(bytes(65536))
  assert.deepEqual(r.out.map((c) => c.length), [65536])
  r.child.out(bytes(65537))
  assert.deepEqual(r.out.map((c) => c.length), [65536, 65536, 1])
})

test('a custom maxChunkBytes is honoured', () => {
  const r = open(10)
  const data = Uint8Array.from({ length: 25 }, (_, i) => i)
  r.child.out(data)
  assert.deepEqual(r.out.map((c) => c.length), [10, 10, 5])
  assert.deepEqual([...cat(...r.out)], [...data])
})

test('delivery is synchronous: the callback has run before the data event returns (nothing is buffered)', () => {
  const r = open()
  const before = r.out.length
  r.child.out(bytes(10))
  assert.equal(r.out.length, before + 1)
  const r2 = open(4)
  r2.child.out(bytes(10))
  assert.equal(r2.out.length, 3, 'all split pieces are delivered inside the same emit')
})

test('a 5 MiB flood in 64 KiB chunks stays bounded and loses nothing', () => {
  const r = open()
  const total = 5 * 1024 * 1024
  const chunk = bytes(65536, 9)
  let sent = 0
  while (sent < total) { r.child.out(chunk); sent += chunk.length }
  assert.equal(r.out.length, total / 65536)
  assert.equal(r.out.reduce((n, c) => n + c.length, 0), total)
  assert.ok(r.out.every((c) => c.length <= 65536))
  // no chunk aliases another: each is its own copy
  assert.equal(new Set(r.out.map((c) => c.buffer)).size, r.out.length)
})

test('nothing is delivered after close', () => {
  const r = open()
  r.child.out(bytes(3))
  r.child.emitClose(0)
  r.child.out(bytes(3))
  assert.equal(r.out.length, 1)
})

test('late registration: a callback registered after data arrived does not get the past data', () => {
  const fake = new FakeSpawn()
  const handle = createSupPort(fake.fn).spawn(SPEC)
  fake.child.out(Uint8Array.of(1, 2, 3))
  const got: Uint8Array[] = []
  handle.onStdout((c) => got.push(c))
  assert.deepEqual(got, [])
  fake.child.out(Uint8Array.of(4))
  assert.deepEqual(got.map((c) => [...c]), [[4]])
})

test('a null stdout does not break registration', () => {
  const fake = new FakeSpawn()
  fake.nextOptions = { stdoutNull: true }
  const handle = createSupPort(fake.fn).spawn(SPEC)
  assert.doesNotThrow(() => handle.onStdout(() => undefined))
})

// ================= onClose =================

test('close is bound to the child close event, delivers code/signal, and happens at most once', () => {
  const r = open()
  r.child.emitClose(7, null)
  r.child.emitClose(8, 'SIGKILL')
  assert.deepEqual(r.closes, [[7, null]])
  const s = open()
  s.child.emitClose(null, 'SIGKILL')
  assert.deepEqual(s.closes, [[null, 'SIGKILL']])
})

test('an exit-like event is not a close: only the close event (stdio finished) closes the handle', () => {
  const r = open()
  r.child.emit('exit', 0, null)
  assert.deepEqual(r.closes, [])
  r.child.emitClose(0)
  assert.equal(r.closes.length, 1)
})

test('every stdout chunk precedes the close callback', () => {
  const r = open()
  r.child.emitSpawn()
  r.child.out(bytes(2))
  r.child.out(bytes(2))
  r.child.emitClose(0)
  assert.deepEqual(r.order, ['data', 'data', 'close'])
})

// ================= writeCommand =================

test('writeCommand accepts exactly GO and STOP, writes them verbatim and returns true', () => {
  const r = open()
  assert.equal(r.handle.writeCommand('GO\n'), true)
  assert.equal(r.handle.writeCommand('STOP\n'), true)
  assert.deepEqual(r.child.stdin!.writes, ['GO\n', 'STOP\n'])
})

test('writeCommand rejects every other string and writes nothing', () => {
  const r = open()
  const bad = ['', 'GO', 'STOP', 'go\n', 'stop\n', 'GO\r\n', 'GO\nSTOP\n', ' GO\n', 'GO\n ', 'KILL\n', 'HELLO v1\n', '\n', 'GO\n\n']
  for (const line of bad) assert.equal(r.handle.writeCommand(line as 'GO\n'), false, JSON.stringify(line))
  for (const v of [null, undefined, 5, {}, ['GO\n']]) assert.equal(r.handle.writeCommand(v as never), false)
  assert.deepEqual(r.child.stdin!.writes, [])
  assert.equal(r.child.stdin!.writeAttempts, 0)
})

test('writeCommand returns false and writes nothing when stdin is null', () => {
  const fake = new FakeSpawn()
  fake.nextOptions = { stdinNull: true }
  const handle = createSupPort(fake.fn).spawn(SPEC)
  assert.equal(handle.writeCommand('GO\n'), false)
  assert.doesNotThrow(() => handle.endLifeline())
})

test('writeCommand returns false when stdin is destroyed or already ended', () => {
  const r = open()
  r.child.stdin!.destroyed = true
  assert.equal(r.handle.writeCommand('GO\n'), false)
  const s = open()
  s.child.stdin!.writableEnded = true
  assert.equal(s.handle.writeCommand('STOP\n'), false)
  assert.equal(r.child.stdin!.writeAttempts, 0)
  assert.equal(s.child.stdin!.writeAttempts, 0)
})

test('writeCommand returns false after close and writes nothing', () => {
  const r = open()
  r.child.emitClose(0)
  assert.equal(r.handle.writeCommand('STOP\n'), false)
  assert.equal(r.child.stdin!.writeAttempts, 0)
})

test('writeCommand returns false after endLifeline even if the stream does not report ended', () => {
  const r = open()
  r.child.stdin!.endSetsEnded = false
  r.handle.endLifeline()
  assert.equal(r.handle.writeCommand('STOP\n'), false)
  assert.equal(r.child.stdin!.writeAttempts, 0)
})

test('backpressure (stream write returns false) still returns true and queues nothing itself', () => {
  const r = open()
  r.child.stdin!.writeResult = false
  assert.equal(r.handle.writeCommand('GO\n'), true)
  assert.equal(r.handle.writeCommand('STOP\n'), true)
  assert.deepEqual(r.child.stdin!.writes, ['GO\n', 'STOP\n'])
  assert.equal(r.child.stdin!.writeAttempts, 2)
})

test('an asynchronous write error (callback) is reported through onError with kind io and is not a return value', () => {
  const r = open()
  r.child.stdin!.cbMode = 'error'
  assert.equal(r.handle.writeCommand('GO\n'), true)
  assert.deepEqual(r.errors, [], 'asynchronous: nothing yet')
  return Promise.resolve().then(() => Promise.resolve()).then(() => {
    assert.equal(r.errors.length, 1)
    assert.equal(r.errors[0]!.kind, 'io')
    assert.equal(r.errors[0]!.err.message, 'EPIPE write failed')
  })
})

test('an asynchronous write error delivered as a stdin error event is io as well', () => {
  const r = open()
  assert.equal(r.handle.writeCommand('GO\n'), true)
  r.child.stdin!.emit('error', new Error('EPIPE'))
  assert.deepEqual(r.errors.map((e) => e.kind), ['io'])
})

test('a successful write callback reports no error', async () => {
  const r = open()
  r.child.stdin!.cbMode = 'ok'
  r.handle.writeCommand('GO\n')
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(r.errors, [])
})

test('an async write error that arrives after close is dropped', async () => {
  const r = open()
  r.child.stdin!.cbMode = 'error'
  r.handle.writeCommand('GO\n')
  r.child.emitClose(0)
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(r.errors, [])
})

test('a synchronous throw from the stream write is not swallowed', () => {
  const r = open()
  const boom = new Error('write exploded')
  r.child.stdin!.throwOnWrite = boom
  assert.throws(() => r.handle.writeCommand('GO\n'), (e: unknown) => e === boom)
  assert.deepEqual(r.errors, [], 'a throw is the adapter\'s ambiguity to handle, not an io error event')
})

// ================= endLifeline =================

test('endLifeline ends stdin once and is idempotent', () => {
  const r = open()
  r.handle.endLifeline()
  r.handle.endLifeline()
  r.handle.endLifeline()
  assert.equal(r.child.stdin!.endCalls, 1)
})

test('endLifeline never writes, and nothing is written after it', () => {
  const r = open()
  r.handle.endLifeline()
  assert.deepEqual(r.child.stdin!.writes, [])
  assert.equal(r.handle.writeCommand('STOP\n'), false)
  assert.deepEqual(r.child.stdin!.writes, [])
})

test('endLifeline after close is harmless and does not throw', () => {
  const r = open()
  r.child.emitClose(0)
  assert.doesNotThrow(() => r.handle.endLifeline())
})

test('an end() that throws is not swallowed by the port', () => {
  const r = open()
  const boom = new Error('end exploded')
  r.child.stdin!.throwOnEnd = boom
  assert.throws(() => r.handle.endLifeline(), (e: unknown) => e === boom)
})

// ================= signalSupervisor =================

test('signalSupervisor(SIGTERM) kills the handle\'s own child with SIGTERM and returns kill\'s result', () => {
  const fake = new FakeSpawn()
  const port = createSupPort(fake.fn)
  const a = port.spawn(SPEC)
  const b = port.spawn(SPEC)
  fake.children[0]!.killResult = true
  fake.children[1]!.killResult = false
  assert.equal(a.signalSupervisor('SIGTERM'), true)
  assert.deepEqual(fake.children[0]!.kills, ['SIGTERM'])
  assert.deepEqual(fake.children[1]!.kills, [])
  assert.equal(b.signalSupervisor('SIGTERM'), false)
  assert.deepEqual(fake.children[1]!.kills, ['SIGTERM'])
})

test('signalSupervisor refuses every signal but SIGTERM and signals nothing', () => {
  const r = open()
  for (const sig of ['SIGKILL', 'SIGINT', 'SIGHUP', 'SIGUSR1', 'sigterm', '', 'SIGTERM ', 0, 15, null]) {
    assert.equal(r.handle.signalSupervisor(sig as 'SIGTERM'), false, String(sig))
  }
  assert.deepEqual(r.child.kills, [])
})

test('signalSupervisor returns false after close and signals nothing', () => {
  const r = open()
  r.child.emitClose(0)
  assert.equal(r.handle.signalSupervisor('SIGTERM'), false)
  assert.deepEqual(r.child.kills, [])
})

test('the port never reads a pid and never signals anything but the child handle', () => {
  const r = open()
  r.child.emitSpawn()
  r.handle.writeCommand('GO\n')
  r.child.out(bytes(5))
  r.handle.writeCommand('STOP\n')
  r.handle.endLifeline()
  r.handle.signalSupervisor('SIGTERM')
  r.child.emitError(new Error('x'))
  r.child.emitClose(0)
  assert.equal(r.child.pidReads, 0)
  assert.deepEqual(r.child.kills, ['SIGTERM'])
})

// ================= adapter integration over the port =================

function adapter(fake = new FakeSpawn()) {
  const port = createSupPort(fake.fn)
  const helper = createSupHelper({
    port, supervisorPath: '/sup/dwsup', helperPath: '/pin/scrcpy', helperArgs: ['--a'], env: { ADB: '/pin/adb' },
    timers: { stopGraceMs: 2000, termGraceMs: 2000, killWaitMs: 2000 },
  })
  const log: string[] = []
  const text: string[] = []
  helper.on('spawn', () => log.push('spawn'))
  helper.onOwnershipUncertain?.((reason: string) => log.push(`uncertain:${reason}`))
  helper.on('error', (e: Error) => log.push(`error:${e.message}`))
  helper.on('close', (c: number | null, s: string | null) => log.push(`close:${c}:${s}`))
  helper.stdout?.on('data', (d: Buffer | string) => { text.push(String(d)); log.push('data') })
  const count = (p: string): number => log.filter((l) => l === p || l.startsWith(`${p}:`)).length
  return { fake, helper, child: fake.child, log, count, text: () => text.join('') }
}

test('integration: scripted supervisor hello/started/out/exited/end/close gives spawn, data, close and exactly one GO', () => {
  const a = adapter()
  assert.equal(a.fake.calls.length, 1)
  a.child.emitSpawn()
  a.child.out(T.hello())
  assert.deepEqual(a.child.stdin!.writes, ['GO\n'])
  a.child.out(cat(T.started(5), T.out('INFO: 59 fps\n'), T.exited(3), T.end()))
  a.child.emitClose(0, null)
  assert.deepEqual(a.log.filter((l) => l === 'spawn' || l.startsWith('close') || l.startsWith('error') || l.startsWith('uncertain')), ['spawn', 'close:3:null'])
  assert.equal(a.text(), 'INFO: 59 fps\n')
  assert.equal(a.helper.phase, 'closed')
  assert.deepEqual(a.child.stdin!.writes, ['GO\n'])
})

test('integration: the transcript split into arbitrary pieces gives the same result', () => {
  const a = adapter()
  a.child.emitSpawn()
  const all = cat(T.hello(), T.started(5), T.out('abc\n'), T.exited(0), T.end())
  for (const b of all) a.child.out(Uint8Array.of(b))
  a.child.emitClose(0, null)
  assert.equal(a.count('close'), 1)
  assert.equal(a.text(), 'abc\n')
  assert.equal(a.count('spawn'), 1)
})

test('integration: kill(SIGINT) writes one STOP, SIGTERM goes to the supervisor child through the port', () => {
  const a = adapter()
  a.child.emitSpawn()
  a.child.out(cat(T.hello(), T.started(5)))
  a.helper.kill('SIGINT')
  assert.deepEqual(a.child.stdin!.writes, ['GO\n', 'STOP\n'])
  a.helper.kill('SIGTERM')
  assert.deepEqual(a.child.kills, ['SIGTERM'])
  assert.equal(a.helper.kill('SIGKILL'), false)
  assert.deepEqual(a.child.kills, ['SIGTERM'])
})

test('integration: a typed not-started error (ENOENT order) is failed: one error, no uncertain, no spawn, no close; the later close is ignored', () => {
  const a = adapter()
  a.child.emitError(new Error('spawn ENOENT'))
  a.child.emitClose(-2, null)
  assert.equal(a.helper.phase, 'failed')
  assert.equal(a.count('error'), 1)
  assert.equal(a.count('uncertain'), 0)
  assert.equal(a.count('spawn'), 0)
  assert.equal(a.count('close'), 0)
})

test('integration: an io error after GO gives ownership-uncertain once, then the error once, no spawn; the close then quarantines (no close event)', () => {
  const a = adapter()
  a.child.emitSpawn()
  a.child.out(T.hello())
  assert.deepEqual(a.child.stdin!.writes, ['GO\n'])
  a.child.stdin!.emit('error', new Error('EPIPE'))
  assert.equal(a.count('spawn'), 0)
  assert.equal(a.count('uncertain'), 1)
  assert.equal(a.count('error'), 1)
  assert.ok(a.log.findIndex((l) => l.startsWith('uncertain')) < a.log.findIndex((l) => l.startsWith('error')), 'uncertain comes before the error')
  assert.match(a.log.find((l) => l.startsWith('uncertain')) ?? '', /^uncertain:.+/, 'a short non-empty reason')
  a.child.emitClose(0, null)
  assert.equal(a.helper.phase, 'quarantined')
  assert.equal(a.count('close'), 0)
  assert.equal(a.count('error'), 1)
  assert.equal(a.count('uncertain'), 1)
  assert.equal(a.count('spawn'), 0)
})

test('integration: an async write error on GO behaves as an io error after GO', async () => {
  const fake = new FakeSpawn()
  const a = adapter(fake)
  a.child.stdin!.cbMode = 'error'
  a.child.emitSpawn()
  a.child.out(T.hello())
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(a.count('uncertain'), 1)
  assert.equal(a.count('error'), 1)
  assert.equal(a.count('spawn'), 0)
})

test('integration: a throw from the stream write on GO is ambiguous: lifeline ended, uncertain then error, no GO retry', () => {
  const a = adapter()
  a.child.stdin!.throwOnWrite = new Error('write exploded')
  a.child.emitSpawn()
  assert.doesNotThrow(() => a.child.out(T.hello()))
  assert.equal(a.child.stdin!.endCalls, 1)
  assert.equal(a.count('uncertain'), 1)
  assert.equal(a.count('error'), 1)
  assert.equal(a.count('spawn'), 0)
  assert.equal(a.child.stdin!.writeAttempts, 1)
})

test('integration: the supervisor output arrives before the close event so a quick exit still reports the outcome', () => {
  const a = adapter()
  a.child.emitSpawn()
  a.child.out(cat(T.hello(), T.started(1), T.exited(0), T.end()))
  a.child.emitClose(0, null)
  assert.equal(a.helper.phase, 'closed')
  assert.equal(a.count('close'), 1)
  assert.equal(a.count('error'), 0)
})

test('integration: REFUSED after an uncertain error releases with close(null, null) and no spawn', () => {
  const a = adapter()
  a.child.emitSpawn()
  a.child.out(T.hello())
  a.child.stdin!.emit('error', new Error('EPIPE'))
  a.child.out(cat(T.refused('cancelled'), T.end()))
  a.child.emitClose(0, null)
  assert.equal(a.helper.phase, 'failed')
  assert.equal(a.count('spawn'), 0)
  assert.equal(a.count('uncertain'), 1)
  assert.equal(a.count('error'), 1)
  assert.deepEqual(a.log.filter((l) => l.startsWith('close')), ['close:null:null'])
})

// keep the SupHandle type referenced so a signature drift in the port shows up as a type error in a typecheck run
export type _HandleCheck = SupHandle
