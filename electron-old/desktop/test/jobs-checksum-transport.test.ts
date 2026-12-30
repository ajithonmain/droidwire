import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createChecksumTransport, scopedEnv } from '../src/main/jobs/checksum-transport.ts'
import { verifyTransfer } from '../src/main/lib/checksum.ts'
import { RemoteExecError } from '../src/main/lib/checksum-executor.ts'
import { shQuote } from '../src/main/lib/shell.ts'

// Wave 35 wiring tests: createChecksumTransport -> createRemoteAdapter -> createRemoteShell (all real) over an injected
// fake spawn. No process, adb, phone or real timer is used. Each fake child answers like the phone named by its -s serial.

type Listener = (code: number | null, sig: string | null) => void

class FakeStream {
  listeners: Array<(chunk: Buffer | string) => void> = []
  on(event: 'data', l: (chunk: Buffer | string) => void): this {
    if (event === 'data') this.listeners.push(l)
    return this
  }
  emit(chunk: Buffer | string): void {
    for (const l of [...this.listeners]) l(chunk)
  }
}

class FakeChild {
  pid: number | undefined = 100
  stdout = new FakeStream()
  stderr = new FakeStream()
  killCalls: string[] = []
  handlers: Record<string, Listener[]> = {}
  closeOnKill = true
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean {
    this.killCalls.push(signal)
    if (this.closeOnKill) queueMicrotask(() => this.close(null, signal))
    return true
  }
  on(event: string, l: (...a: never[]) => void): this {
    ;(this.handlers[event] ||= []).push(l as unknown as Listener)
    return this
  }
  close(code: number | null, sig: string | null = null): void {
    for (const l of [...(this.handlers.close ?? [])]) l(code, sig)
  }
}

interface Timer { fn: () => void; ms: number; cleared: boolean; fired: boolean }
class FakeTimers {
  all: Timer[] = []
  setTimer = (fn: () => void, ms: number): unknown => {
    const t: Timer = { fn, ms, cleared: false, fired: false }
    this.all.push(t)
    return t
  }
  clearTimer = (h: unknown): void => { (h as Timer).cleared = true }
  fire(ms: number): void {
    for (const t of this.all.filter(x => !x.cleared && !x.fired && x.ms === ms)) { t.fired = true; t.fn() }
  }
}

const unquote = (q: string): string => q.slice(1, -1).replace(/'\\''/g, "'")
const MTIME = 1700000000
const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }

type Phones = Record<string, Map<string, Buffer | { kind: string }>>

function rig(phones: Phones, extra: { hang?: boolean; bigOutput?: number; env?: Record<string, string | undefined> } = {}) {
  const timers = new FakeTimers()
  const spawns: Array<{ executable: string; args: string[]; env: Record<string, string | undefined>; child: FakeChild }> = []
  const transport = createChecksumTransport({
    spawn: (executable, args, env) => {
      const child = new FakeChild()
      spawns.push({ executable, args: [...args], env, child })
      const serial = args[1]
      const command = args[3]
      if (!extra.hang) queueMicrotask(() => answer(child, phones[serial], command, extra.bigOutput))
      return child
    },
    executable: () => '/bundle/Resources/adb',
    env: () => ({ PATH: '/bin', ANDROID_SERIAL: 'other-phone', ...extra.env }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    killGraceMs: 200,
    killWaitMs: 300,
  })
  return { transport, spawns, timers }
}

function answer(child: FakeChild, files: Phones[string] | undefined, command: string, big?: number): void {
  const stat = /^stat -c '%F\|%s\|%Y' (.+)$/s.exec(command)
  const sha = /^(?:toybox )?sha256sum (.+)$/s.exec(command)
  const match = stat ?? sha
  if (!match) throw new Error(`unexpected remote command: ${command}`)
  if (command.startsWith('sha256sum ') && files?.has(MISSING_SHA)) { child.stderr.emit('sh: sha256sum: not found\n'); child.close(127); return }
  const p = unquote(match[1])
  const entry = files?.get(p)
  if (big !== undefined) { child.stdout.emit(Buffer.alloc(big, 0x61)); return }
  if (!entry) { child.stderr.emit(`${stat ? 'stat' : 'sha256sum'}: ${p}: No such file or directory\n`); child.close(1); return }
  if (stat) {
    if (!Buffer.isBuffer(entry)) child.stdout.emit(`${entry.kind}|0|${MTIME}\n`)
    else child.stdout.emit(`${entry.length === 0 ? 'regular empty file' : 'regular file'}|${entry.length}|${MTIME}\n`)
    child.close(0)
    return
  }
  if (!Buffer.isBuffer(entry)) { child.stderr.emit('sha256sum: read error: Is a directory\n'); child.close(1); return }
  child.stdout.emit(`${crypto.createHash('sha256').update(entry).digest('hex')}  ${p}\n`)
  child.close(0)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-w35-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
let seq = 0
const local = (d: Buffer): string => { const p = path.join(tmp, `f${seq++}`); fs.writeFileSync(p, d); return p }

const A = 'PHONE-A'
const B = 'PHONE-B'
const DATA = Buffer.from('payload '.repeat(100))
const R = '/sdcard/x.bin'
const MISSING_SHA = '<no-sha256sum>'

describe('wave35 checksum transport wiring', () => {
  test('adb context: verified through real adapter + executor, adb argv and env scoped', async () => {
    const r = rig({ [A]: new Map([[R, DATA]]) })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    const out = await verifyTransfer({ direction: 'download', localPath: local(DATA), remotePath: R, remote: adapter })
    assert.equal(out.status, 'verified')
    assert.equal(r.spawns.length, 3)
    for (const s of r.spawns) {
      assert.equal(s.executable, '/bundle/Resources/adb')
      assert.deepEqual([s.args[0], s.args[1], s.args[2], s.args.length], ['-s', A, 'shell', 4])
      assert.equal(s.env.ANDROID_SERIAL, undefined)
      assert.equal(s.env.PATH, '/bin')
    }
    assert.deepEqual(r.spawns.map(s => s.args[3]), [`stat -c '%F|%s|%Y' ${shQuote(R)}`, `sha256sum ${shQuote(R)}`, `stat -c '%F|%s|%Y' ${shQuote(R)}`])
  })

  test('mtp context: remoteAdapter throws (runner reads this as absence), nothing spawned', () => {
    const r = rig({})
    assert.throws(() => r.transport.remoteAdapter({ transport: 'mtp', serial: A }), /only available over ADB/)
    assert.equal(r.spawns.length, 0)
  })

  test('invalid context throws without spawning', () => {
    const r = rig({})
    assert.throws(() => r.transport.remoteAdapter({ transport: 'adb', serial: '' }))
    assert.throws(() => r.transport.remoteAdapter(undefined as never))
    assert.equal(r.spawns.length, 0)
  })

  test('serial is captured by value: later mutation does not redirect', async () => {
    const r = rig({ [A]: new Map([[R, DATA]]), [B]: new Map() })
    const ctx = { transport: 'adb' as const, serial: A }
    const adapter = r.transport.remoteAdapter(ctx)
    ctx.serial = B
    assert.deepEqual(await adapter.stat(R, new AbortController().signal), { size: DATA.length, mtimeSec: MTIME })
    assert.equal(r.spawns[0].args[1], A)
  })

  test('multiple devices: each adapter reaches only its own phone', async () => {
    const r = rig({ [A]: new Map([[R, DATA]]), [B]: new Map([[R, Buffer.from('other')]]) })
    const a = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    const b = r.transport.remoteAdapter({ transport: 'adb', serial: B })
    const sig = new AbortController().signal
    const [sa, sb] = await Promise.all([a.stat(R, sig), b.stat(R, sig)])
    assert.equal(sa?.size, DATA.length)
    assert.equal(sb?.size, 5)
    assert.deepEqual(r.spawns.map(s => s.args[1]).sort(), [A, B])
    const missing = r.transport.remoteAdapter({ transport: 'adb', serial: 'PHONE-C' })
    assert.equal(await missing.stat(R, sig), null)
  })

  test('hostile path quoting reaches the phone as one shell word', async () => {
    const evil = "/sdcard/it's; $(reboot) a b.bin"
    const r = rig({ [A]: new Map([[evil, DATA]]) })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    assert.equal((await adapter.stat(evil, new AbortController().signal))?.size, DATA.length)
    assert.equal(r.spawns[0].args[3], `stat -c '%F|%s|%Y' ${shQuote(evil)}`)
  })

  test('non-regular file is rejected, not reported missing', async () => {
    const r = rig({ [A]: new Map([['/sdcard/d', { kind: 'directory' }]]) })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    await assert.rejects(adapter.stat('/sdcard/d', new AbortController().signal), /not a regular file/)
  })

  test('nonzero exit surfaces as a RemoteExecError', async () => {
    const r = rig({ [A]: new Map([[R, { kind: 'regular file' }]]) })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    await assert.rejects(adapter.sha256Output(R, new AbortController().signal), (e: unknown) => e instanceof RemoteExecError && e.kind === 'nonzero-exit' && e.childClosed)
  })

  test('large output: capped, only the owned child is killed, rejection after close', async () => {
    const r = rig({ [A]: new Map([[R, DATA]]) }, { bigOutput: 1024 * 1024 })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    await assert.rejects(adapter.stat(R, new AbortController().signal), (e: unknown) => e instanceof RemoteExecError && e.kind === 'output-overflow' && e.childClosed)
    assert.deepEqual(r.spawns[0].child.killCalls, ['SIGTERM'])
    assert.equal(r.spawns.length, 1)
  })

  test('timeout: kills own child via ladder; unconfirmed close is reported as not confirmed', async () => {
    const r = rig({ [A]: new Map() }, { hang: true })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    const p = adapter.stat(R, new AbortController().signal)
    const settled = p.then(() => 'ok', (e: unknown) => e)
    r.spawns[0].child.closeOnKill = false
    await flush()
    r.timers.fire(15_000)
    await flush()
    assert.deepEqual(r.spawns[0].child.killCalls, ['SIGTERM'])
    r.timers.fire(200)
    await flush()
    assert.deepEqual(r.spawns[0].child.killCalls, ['SIGTERM', 'SIGKILL'])
    r.timers.fire(300)
    const e = await settled
    assert.ok(e instanceof RemoteExecError)
    assert.equal(e.kind, 'timeout')
    assert.equal(e.childClosed, false)
    assert.match(e.message, /not confirmed/)
  })

  test('abort: owned child signalled once, no further spawn, adapter rejects as cancelled', async () => {
    const r = rig({ [A]: new Map() }, { hang: true })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    const ac = new AbortController()
    const settled = adapter.sha256Output(R, ac.signal).then(() => 'ok', (e: unknown) => e)
    await flush()
    ac.abort()
    const e = await settled
    assert.equal((e as Error).name, 'ChecksumCancelled')
    assert.deepEqual(r.spawns[0].child.killCalls, ['SIGTERM'])
    assert.equal(r.spawns.length, 1)
  })

  test('pre-aborted signal spawns nothing', async () => {
    const r = rig({ [A]: new Map() })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(adapter.stat(R, ac.signal))
    assert.equal(r.spawns.length, 0)
  })

  test('toybox fallback when sha256sum is missing, via real adapter parser', async () => {
    const r = rig({ [A]: new Map<string, Buffer | { kind: string }>([[R, DATA], [MISSING_SHA, Buffer.alloc(0)]]) })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    const out = await adapter.sha256Output(R, new AbortController().signal)
    assert.match(out, /^[0-9a-f]{64}  /)
    assert.deepEqual(r.spawns.map(s => s.args[3]), [`sha256sum ${shQuote(R)}`, `toybox sha256sum ${shQuote(R)}`])
  })

  test('no timers left armed after a successful command', async () => {
    const r = rig({ [A]: new Map([[R, DATA]]) })
    const adapter = r.transport.remoteAdapter({ transport: 'adb', serial: A })
    await adapter.stat(R, new AbortController().signal)
    assert.ok(r.timers.all.length > 0)
    assert.ok(r.timers.all.every(t => t.cleared || t.fired))
  })

  test('scopedEnv drops ANDROID_SERIAL and copies', () => {
    const base = { A: '1', ANDROID_SERIAL: 'x' }
    const out = scopedEnv(base)
    assert.deepEqual(out, { A: '1' })
    assert.equal(base.ANDROID_SERIAL, 'x')
  })

  test('malformed deps throw at construction', () => {
    assert.throws(() => createChecksumTransport({} as never))
  })
})
