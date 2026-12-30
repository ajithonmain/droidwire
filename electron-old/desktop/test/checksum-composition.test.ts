import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRemoteShell, RemoteExecError } from '../src/main/lib/checksum-executor.ts'
import { createRemoteAdapter } from '../src/main/lib/checksum-remote.ts'
import { verifyTransfer } from '../src/main/lib/checksum.ts'
import { shQuote } from '../src/main/lib/shell.ts'

// Composition tests: createRemoteAdapter + createRemoteShell (real) over a fake spawn whose child behaves like a phone
// parsing `-s <serial> shell <command>`. No real process, adb or timer: only fake children and fake timers.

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
  pid: number | undefined = 4321
  stdout = new FakeStream()
  stderr = new FakeStream()
  killCalls: string[] = []
  private handlers: Record<string, Listener[]> = {}
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean {
    this.killCalls.push(signal)
    return true
  }
  on(event: string, listener: Listener): this {
    ;(this.handlers[event] ||= []).push(listener)
    return this
  }
  emitClose(code: number | null, signal: string | null = null): void {
    for (const l of [...(this.handlers.close ?? [])]) l(code, signal)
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
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

function captureUnhandled() {
  const seen: unknown[] = []
  const handler = (reason: unknown): void => {
    seen.push(reason)
  }
  process.on('unhandledRejection', handler)
  return {
    seen,
    async stop(): Promise<void> {
      await flush()
      await tick()
      await tick()
      process.off('unhandledRejection', handler)
    }
  }
}

const SERIAL = '192.168.1.77:5555'
const MTIME = 1700000000

interface Script {
  stdout?: Array<string | Buffer>
  stderr?: string
  code: number
}
type Reply = Script | 'hang'

const unquote = (q: string): string => {
  assert.ok(q.startsWith("'") && q.endsWith("'"), `not a single-quoted word: ${q}`)
  return q.slice(1, -1).replace(/'\\''/g, "'")
}

interface Phone {
  files: Map<string, Buffer>
  tools: { sha256sum: boolean; toybox: boolean }
  missingToolStderr: string
  toyboxMissingStderr: string
  override?: (command: string, n: number) => Reply | undefined
}

function phoneReply(phone: Phone, command: string, n: number): Reply {
  const o = phone.override?.(command, n)
  if (o !== undefined) return o
  let m = /^stat -c '%F\|%s\|%Y' (.+)$/s.exec(command)
  if (m) {
    const p = unquote(m[1])
    const data = phone.files.get(p)
    if (!data) return { stderr: `stat: ${p}: No such file or directory\n`, code: 1 }
    return { stdout: [`${data.length === 0 ? 'regular empty file' : 'regular file'}|${data.length}|${MTIME}\n`], code: 0 }
  }
  m = /^(toybox )?sha256sum (.+)$/s.exec(command)
  if (m) {
    const viaToybox = m[1] !== undefined
    const p = unquote(m[2])
    if (viaToybox ? !phone.tools.toybox : !phone.tools.sha256sum) {
      return { stderr: viaToybox ? phone.toyboxMissingStderr : phone.missingToolStderr, code: 127 }
    }
    const data = phone.files.get(p)
    if (!data) return { stderr: `sha256sum: ${p}: No such file or directory\n`, code: 1 }
    return { stdout: [`${crypto.createHash('sha256').update(data).digest('hex')}  ${p}\n`], code: 0 }
  }
  return { stderr: `sh: ${command}: not found\n`, code: 127 }
}

async function play(child: FakeChild, script: Script): Promise<void> {
  for (const chunk of script.stdout ?? []) {
    await Promise.resolve()
    child.stdout.emit(chunk)
  }
  if (script.stderr) {
    await Promise.resolve()
    child.stderr.emit(script.stderr)
  }
  await Promise.resolve()
  child.emitClose(script.code, null)
}

interface RigOpts {
  files?: Record<string, Buffer>
  adapter?: { statTimeoutMs?: number; hashTimeoutMs?: number; maxOutputBytes?: number }
  tools?: Partial<Phone['tools']>
  missingToolStderr?: string
  toyboxMissingStderr?: string
  override?: Phone['override']
}

function rig(opts: RigOpts = {}) {
  const timers = new FakeTimers()
  const children: FakeChild[] = []
  const argvLog: string[][] = []
  const counts = { executable: 0, env: 0 }
  const phone: Phone = {
    files: new Map(Object.entries(opts.files ?? {})),
    tools: { sha256sum: true, toybox: true, ...opts.tools },
    missingToolStderr: opts.missingToolStderr ?? 'sh: sha256sum: not found\n',
    toyboxMissingStderr: opts.toyboxMissingStderr ?? 'toybox: Unknown command sha256sum\n',
    override: opts.override
  }
  const shellState = { started: 0, settled: 0 }
  const rawShell = createRemoteShell({
    spawn: (_executable, args) => {
      argvLog.push([...args])
      const child = new FakeChild()
      children.push(child)
      const reply = phoneReply(phone, args[3], argvLog.length)
      if (reply !== 'hang') queueMicrotask(() => void play(child, reply))
      return child
    },
    executable: () => {
      counts.executable++
      return '/opt/adb'
    },
    env: () => {
      counts.env++
      return { PATH: '/bin' }
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    killGraceMs: 200,
    killWaitMs: 300
  })
  const shell: typeof rawShell = (serial, command, options) => {
    shellState.started++
    const p = rawShell(serial, command, options)
    p.then(
      () => void shellState.settled++,
      () => void shellState.settled++
    )
    return p
  }
  const adapter = createRemoteAdapter({ transport: 'adb', serial: SERIAL }, { shell, ...opts.adapter })
  return { adapter, phone, children, argvLog, timers, counts, shellState }
}

const commands = (r: ReturnType<typeof rig>): string[] => r.argvLog.map((a) => a[3])
const statCmd = (p: string): string => `stat -c '%F|%s|%Y' ${shQuote(p)}`
const shaCmd = (p: string): string => `sha256sum ${shQuote(p)}`
const toyCmd = (p: string): string => `toybox sha256sum ${shQuote(p)}`

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-compose-'))
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
let fileSeq = 0
function localFile(data: Buffer): string {
  const p = path.join(tmpDir, `f${fileSeq++}.bin`)
  fs.writeFileSync(p, data)
  return p
}

const R = '/sdcard/a.bin'
const DATA = Buffer.from('the quick brown fox jumps over the lazy dog'.repeat(50))

async function expectReject(p: Promise<unknown>): Promise<any> {
  try {
    await p
  } catch (e) {
    return e
  }
  assert.fail('expected rejection')
}

// ---------------------------------------------------------------------------------------------------------------

describe('(1) verifyTransfer through the real executor', () => {
  test('download verified, exact remote command sequence', async () => {
    const r = rig({ files: { [R]: DATA } })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'verified')
    assert.deepEqual(commands(r), [statCmd(R), shaCmd(R), statCmd(R)])
    for (const argv of r.argvLog) assert.deepEqual([argv[0], argv[1], argv[2], argv.length], ['-s', SERIAL, 'shell', 4])
  })
  test('upload verified', async () => {
    const r = rig({ files: { [R]: DATA } })
    const out = await verifyTransfer({ direction: 'upload', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'verified')
    assert.deepEqual(commands(r), [statCmd(R), shaCmd(R), statCmd(R)])
  })
  test('download content mismatch (same size)', async () => {
    const other = Buffer.from(DATA)
    other[5] ^= 0xff
    const r = rig({ files: { [R]: other } })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'mismatch')
    assert.equal((out as any).reason, 'content-mismatch')
  })
  test('upload content mismatch (same size)', async () => {
    const other = Buffer.from(DATA)
    other[0] ^= 0xff
    const r = rig({ files: { [R]: other } })
    const out = await verifyTransfer({ direction: 'upload', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'mismatch')
    assert.equal((out as any).reason, 'content-mismatch')
  })
  test('size mismatch stops before hashing', async () => {
    const r = rig({ files: { [R]: Buffer.from('short') } })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'mismatch')
    assert.equal((out as any).reason, 'size-mismatch')
    assert.deepEqual(commands(r), [statCmd(R)])
  })
  test('empty file verifies (regular empty file)', async () => {
    const r = rig({ files: { [R]: Buffer.alloc(0) } })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(Buffer.alloc(0)), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'verified')
  })
})

describe('(2) stdout split across chunks', () => {
  test('stat and hash output split mid-token still verify', async () => {
    const digestLine = (): string => `${crypto.createHash('sha256').update(DATA).digest('hex')}  ${R}\n`
    const r = rig({
      files: { [R]: DATA },
      override: (command) => {
        if (command === statCmd(R)) return { stdout: ['regular fi', 'le|', String(DATA.length), '|17000', '00000\n'], code: 0 }
        if (command === shaCmd(R)) {
          const line = digestLine()
          return { stdout: [line.slice(0, 10), Buffer.from(line.slice(10, 70)), line.slice(70)], code: 0 }
        }
        return undefined
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'verified')
  })
  test('multibyte path split inside a character', async () => {
    const p = '/sdcard/caf\u00e9.bin'
    const line = `${crypto.createHash('sha256').update(DATA).digest('hex')}  ${p}\n`
    const bytes = Buffer.from(line)
    const cut = bytes.indexOf(0xc3) + 1
    const r = rig({
      files: { [p]: DATA },
      override: (command) => (command === shaCmd(p) ? { stdout: [bytes.subarray(0, cut), bytes.subarray(cut)], code: 0 } : undefined)
    })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: p, remote: r.adapter })
    assert.equal(out.status, 'verified')
  })
})

describe('(3) missing hash tool', () => {
  const variants: Array<[string, string]> = [
    ['sh prefix', 'sh: sha256sum: not found\n'],
    ['bare tool prefix', 'sha256sum: not found\n'],
    ['mksh absolute path inaccessible', '/system/bin/sh: sha256sum: inaccessible or not found\n'],
    ['sh absolute path not found', '/bin/sh: sha256sum: not found\n']
  ]
  for (const [name, stderr] of variants) {
    test(`falls back to toybox: ${name}`, async () => {
      const r = rig({ files: { [R]: DATA }, tools: { sha256sum: false }, missingToolStderr: stderr })
      const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
      assert.equal(out.status, 'verified')
      assert.deepEqual(commands(r), [statCmd(R), shaCmd(R), toyCmd(R), statCmd(R)])
    })
  }
  test('both tools missing => unavailable remote-tool-missing', async () => {
    const r = rig({ files: { [R]: DATA }, tools: { sha256sum: false, toybox: false } })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.deepEqual(out, { status: 'unavailable', reason: 'remote-tool-missing' })
    assert.deepEqual(commands(r), [statCmd(R), shaCmd(R), toyCmd(R)])
  })
  test('both tools missing, upload direction', async () => {
    const r = rig({ files: { [R]: DATA }, tools: { sha256sum: false, toybox: false } })
    const out = await verifyTransfer({ direction: 'upload', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.deepEqual(out, { status: 'unavailable', reason: 'remote-tool-missing' })
  })
})

describe('(4) missing data file and redaction', () => {
  test('adapter.stat returns null for a missing file', async () => {
    const r = rig()
    assert.equal(await r.adapter.stat(R, new AbortController().signal), null)
  })
  test('download: missing remote => failed missing-source', async () => {
    const r = rig()
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-source' })
  })
  test('upload: missing remote => failed missing-destination', async () => {
    const r = rig()
    const out = await verifyTransfer({ direction: 'upload', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-destination' })
  })
  test('sha256sum exits 1 with No such file => failed io-error', async () => {
    const r = rig({
      files: { [R]: DATA },
      override: (command) =>
        command === shaCmd(R) ? { stderr: `sha256sum: ${R}: No such file or directory\n`, code: 1 } : undefined
    })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
    assert.deepEqual(commands(r), [statCmd(R), shaCmd(R)])
  })
  test('stderr with the serial and a home path is redacted in the error the adapter rethrows', async () => {
    const r = rig({
      files: { [R]: DATA },
      override: (command) =>
        command === statCmd(R)
          ? { stderr: `adb: device ${SERIAL} failed at /Users/x/secret/file\n`, code: 1 }
          : undefined
    })
    const err = await expectReject(r.adapter.stat(R, new AbortController().signal))
    assert.ok(err instanceof RemoteExecError)
    assert.equal(err.kind, 'nonzero-exit')
    for (const text of [String(err.message), String(err.diagnostic)]) {
      assert.ok(text.includes('<serial>'))
      assert.ok(!text.includes(SERIAL))
      assert.ok(!text.includes('192.168.1.77'.concat(':5555')))
      assert.ok(!text.includes('/Users/x'))
    }
  })
})

describe('(5) output cap through the adapter', () => {
  const CAP = 16
  const longStat = 'regular file|123456789012345|1700000000\n'
  const overflowRig = () =>
    rig({
      adapter: { maxOutputBytes: CAP },
      override: () => 'hang'
    })

  test('executor receives the adapter maxOutputBytes and kills at overflow', async () => {
    const r = overflowRig()
    const ctl = new AbortController()
    const p = r.adapter.stat(R, ctl.signal)
    p.catch(() => undefined)
    await flush()
    // stream a chunk crossing the cap
    ;(r.children[0].stdout as FakeStream).emit(longStat)
    assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
    await flush()
    assert.equal(r.shellState.settled, 0)
    r.children[0].emitClose(null, 'SIGTERM')
    const err = await expectReject(p)
    assert.ok(err instanceof RemoteExecError)
    assert.equal(err.kind, 'output-overflow')
    assert.equal(err.childClosed, true)
  })
  test('exactly at the cap is accepted', async () => {
    const line = 'regular file|1|17\n' // 18 bytes
    const r = rig({
      adapter: { maxOutputBytes: Buffer.byteLength(line) },
      override: () => ({ stdout: [line], code: 0 })
    })
    const st = await r.adapter.stat(R, new AbortController().signal)
    assert.deepEqual(st, { size: 1, mtimeSec: 17 })
  })
  test('childClosed false propagates unchanged after the kill wait expires', async () => {
    const r = overflowRig()
    const p = r.adapter.stat(R, new AbortController().signal)
    p.catch(() => undefined)
    await flush()
    ;(r.children[0].stdout as FakeStream).emit(longStat)
    r.timers.fire(200)
    await flush()
    assert.deepEqual(r.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
    r.timers.fire(300)
    const err = await expectReject(p)
    assert.ok(err instanceof RemoteExecError)
    assert.equal(err.kind, 'output-overflow')
    assert.equal(err.childClosed, false)
    assert.ok(String(err.message).includes('not confirmed'))
    assert.equal(r.timers.pending().length, 0)
  })
  test('verifyTransfer treats an overflow as io-error', async () => {
    const r = rig({ adapter: { maxOutputBytes: CAP }, override: () => ({ stdout: [longStat], code: 0 }) })
    const p = verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    await flush()
    r.children[0].emitClose(null, 'SIGTERM')
    const out = await p
    assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
  })
})

describe('(6) timeout through the adapter', () => {
  test('stat timeout fires the executor ladder; close gives childClosed true', async () => {
    const r = rig({ adapter: { statTimeoutMs: 777 }, override: () => 'hang' })
    const p = r.adapter.stat(R, new AbortController().signal)
    p.catch(() => undefined)
    await flush()
    assert.deepEqual(r.timers.pending().map((t) => t.ms), [777])
    r.timers.fire(777)
    await flush()
    assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
    assert.equal(r.shellState.settled, 0)
    r.children[0].emitClose(null, 'SIGTERM')
    const err = await expectReject(p)
    assert.ok(err instanceof RemoteExecError)
    assert.equal(err.kind, 'timeout')
    assert.equal(err.childClosed, true)
  })
  test('childClosed false propagates unchanged on the non-abort path', async () => {
    const r = rig({ adapter: { statTimeoutMs: 777 }, override: () => 'hang' })
    const p = r.adapter.stat(R, new AbortController().signal)
    p.catch(() => undefined)
    await flush()
    r.timers.fire(777)
    r.timers.fire(200)
    await flush()
    assert.deepEqual(r.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
    r.timers.fire(300)
    const err = await expectReject(p)
    assert.ok(err instanceof RemoteExecError)
    assert.equal(err.kind, 'timeout')
    assert.equal(err.childClosed, false)
    assert.equal(r.timers.pending().length, 0)
  })
  test('hash timeout uses hashTimeoutMs', async () => {
    const r = rig({
      files: { [R]: DATA },
      adapter: { hashTimeoutMs: 4242 },
      override: (command) => (command === shaCmd(R) ? 'hang' : undefined)
    })
    const p = r.adapter.sha256Output(R, new AbortController().signal)
    p.catch(() => undefined)
    await flush()
    assert.deepEqual(r.timers.pending().map((t) => t.ms), [4242])
    r.timers.fire(4242)
    r.children[0].emitClose(null, 'SIGTERM')
    const err = await expectReject(p)
    assert.equal(err.kind, 'timeout')
  })
})

describe('(7) cancellation through verifyTransfer', () => {
  test('abort while the child runs: cancelled promptly, SIGTERM, ladder completes, no unhandled rejection', async () => {
    const un = captureUnhandled()
    try {
      const r = rig({ files: { [R]: DATA }, override: () => 'hang' })
      const ctl = new AbortController()
      const p = verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter, signal: ctl.signal })
      await flush()
      assert.equal(r.children.length, 1)
      ctl.abort()
      const out = await p
      assert.deepEqual(out, { status: 'cancelled' })
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      assert.equal(r.shellState.settled, 0, 'executor must not have settled before the child closed')
      // ladder still runs to completion
      r.timers.fire(200)
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM', 'SIGKILL'])
      r.timers.fire(300)
      await flush()
      assert.equal(r.shellState.settled, 1)
      assert.equal(r.timers.pending().length, 0)
    } finally {
      await un.stop()
    }
    assert.deepEqual(un.seen, [])
  })
  test('close after cancel also settles cleanly with no unhandled rejection', async () => {
    const un = captureUnhandled()
    try {
      const r = rig({ files: { [R]: DATA }, override: () => 'hang' })
      const ctl = new AbortController()
      const p = verifyTransfer({ direction: 'upload', localPath: localFile(DATA), remotePath: R, remote: r.adapter, signal: ctl.signal })
      for (let i = 0; i < 200 && r.children.length < 1; i++) {
        await flush()
        await tick()
      }
      assert.equal(r.children.length, 1)
      ctl.abort()
      assert.deepEqual(await p, { status: 'cancelled' })
      r.children[0].emitClose(null, 'SIGTERM')
      await flush()
      assert.equal(r.shellState.settled, 1)
      assert.equal(r.timers.pending().length, 0)
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
    } finally {
      await un.stop()
    }
    assert.deepEqual(un.seen, [])
  })
  test('abort during the hash command stops that child only', async () => {
    const un = captureUnhandled()
    try {
      const r = rig({ files: { [R]: DATA }, override: (command) => (command === shaCmd(R) ? 'hang' : undefined) })
      const ctl = new AbortController()
      const p = verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter, signal: ctl.signal })
      for (let i = 0; i < 200 && r.children.length < 2; i++) {
        await flush()
        await tick()
      }
      assert.equal(r.children.length, 2, 'hash child never spawned')
      ctl.abort()
      assert.deepEqual(await p, { status: 'cancelled' })
      assert.deepEqual(r.children[0].killCalls, [])
      assert.deepEqual(r.children[1].killCalls, ['SIGTERM'])
      r.children[1].emitClose(null, 'SIGTERM')
      await flush()
    } finally {
      await un.stop()
    }
    assert.deepEqual(un.seen, [])
  })
  test('adapter.stat with an already-aborted signal never spawns', async () => {
    const r = rig()
    const ctl = new AbortController()
    ctl.abort()
    const err = await expectReject(r.adapter.stat(R, ctl.signal))
    assert.equal(err.constructor.name, 'ChecksumCancelled')
    assert.equal(r.argvLog.length, 0)
  })
})

describe('(8) hostile remote path', () => {
  const hostile = [
    `/sdcard/it's here/$(reboot) "q" \`x\` ; rm -rf /.bin`,
    '/sdcard/with space/a b.bin',
    "/sdcard/'; touch /sdcard/pwn; '.bin"
  ]
  for (const p of hostile) {
    test(`one quoted argument, exact command seen by the phone: ${p}`, async () => {
      const r = rig({ files: { [p]: DATA } })
      const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: p, remote: r.adapter })
      assert.equal(out.status, 'verified')
      assert.deepEqual(commands(r), [statCmd(p), shaCmd(p), statCmd(p)])
      for (const argv of r.argvLog) {
        assert.equal(argv.length, 4)
        assert.deepEqual(argv.slice(0, 3), ['-s', SERIAL, 'shell'])
      }
      assert.equal(unquote(commands(r)[1].slice('sha256sum '.length)), p)
    })
  }
  test('path with newline or backslash is rejected before any spawn', async () => {
    const r = rig()
    for (const p of ['/sdcard/a\nb', '/sdcard/a\\b', 'relative/path', '/sdcard/a\0b']) {
      await expectReject(r.adapter.stat(p, new AbortController().signal))
    }
    assert.equal(r.argvLog.length, 0)
  })
})

describe('(9) ownership and per-command providers', () => {
  test('executable() and env() are consulted once per spawned command', async () => {
    const r = rig({ files: { [R]: DATA }, tools: { sha256sum: false } })
    const out = await verifyTransfer({ direction: 'download', localPath: localFile(DATA), remotePath: R, remote: r.adapter })
    assert.equal(out.status, 'verified')
    assert.equal(r.argvLog.length, 4)
    assert.equal(r.counts.executable, 4)
    assert.equal(r.counts.env, 4)
  })
  test('aborting one of two concurrent calls signals only its own child', async () => {
    const un = captureUnhandled()
    try {
      const r = rig({ files: { [R]: DATA }, override: (command) => (command === statCmd('/sdcard/hang.bin') ? 'hang' : undefined) })
      const ctlA = new AbortController()
      const a = r.adapter.stat('/sdcard/hang.bin', ctlA.signal)
      a.catch(() => undefined)
      const b = r.adapter.stat(R, new AbortController().signal)
      await flush()
      assert.equal(r.children.length, 2)
      ctlA.abort()
      await flush()
      assert.deepEqual(r.children[0].killCalls, ['SIGTERM'])
      assert.deepEqual(r.children[1].killCalls, [])
      assert.deepEqual(await b, { size: DATA.length, mtimeSec: MTIME })
      r.children[0].emitClose(null, 'SIGTERM')
      await flush()
      const errA = await expectReject(a)
      assert.equal(errA.constructor.name, 'ChecksumCancelled')
    } finally {
      await un.stop()
    }
    assert.deepEqual(un.seen, [])
  })
  test('only SIGTERM or SIGKILL is ever sent, on the owned child', async () => {
    const r = rig({ adapter: { statTimeoutMs: 50 }, override: () => 'hang' })
    const p = r.adapter.stat(R, new AbortController().signal)
    p.catch(() => undefined)
    await flush()
    r.timers.fire(50)
    r.timers.fire(200)
    r.timers.fire(300)
    await expectReject(p)
    for (const s of r.children[0].killCalls) assert.ok(s === 'SIGTERM' || s === 'SIGKILL')
    assert.equal(r.children.length, 1)
  })
})
