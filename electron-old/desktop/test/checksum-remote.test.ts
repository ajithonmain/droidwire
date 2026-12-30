import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChecksumCancelled, RemoteHashUnavailable, parseRemoteSha256, verifyTransfer } from '../src/main/lib/checksum.ts'
import { shQuote } from '../src/main/lib/shell.ts'
import type { RemoteAdapter } from '../src/main/lib/checksum.ts'

// Tests for the not-yet-written checksum-remote.ts. The module is imported dynamically so that, while it is absent,
// every test fails on its own instead of the whole file failing at import.

type Mod = typeof import('../src/main/lib/checksum-remote.ts')
async function load(): Promise<Mod> {
  return await import('../src/main/lib/checksum-remote.ts')
}

interface ShellOptions {
  timeoutMs: number
  maxOutputBytes: number
  signal: AbortSignal
}
interface Call {
  serial: string
  command: string
  options: ShellOptions
}
type Handler = (call: Call, n: number) => unknown

function recorder(handler: Handler) {
  const calls: Call[] = []
  const shell = async (serial: string, command: string, options: ShellOptions): Promise<string> => {
    const call: Call = { serial, command, options }
    calls.push(call)
    return (await handler(call, calls.length)) as string
  }
  return { shell, calls }
}

const CTX = { transport: 'adb', serial: 'SER123' }
const H = 'a'.repeat(64)
const H2 = '0123456789abcdef'.repeat(4)
const STAT_PREFIX = "stat -c '%F|%s|%Y' "
const statCmd = (p: string) => `${STAT_PREFIX}${shQuote(p)}`
const shaCmd = (p: string) => `sha256sum ${shQuote(p)}`
const toyCmd = (p: string) => `toybox sha256sum ${shQuote(p)}`

async function make(handler: Handler, extra: Record<string, unknown> = {}) {
  const mod = await load()
  const rec = recorder(handler)
  const adapter = mod.createRemoteAdapter({ ...CTX }, { shell: rec.shell, ...extra })
  return { adapter, calls: rec.calls, mod }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('HANG: adapter promise did not settle')), ms)
  })
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

const isPlainError = (e: unknown): boolean =>
  e instanceof Error && !(e instanceof RemoteHashUnavailable) && !(e instanceof ChecksumCancelled)

const roots: string[] = []
function freshDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-checksum-remote-'))
  roots.push(d)
  return d
}
after(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true })
})
const sha = (buf: Buffer | string) => crypto.createHash('sha256').update(buf).digest('hex')

// ------------------------------------------------------------------ context

describe('createRemoteAdapter: context and deps', () => {
  const longSerial = 'x'.repeat(257)
  const badContexts: Array<[string, unknown]> = [
    ['mtp transport', { transport: 'mtp', serial: 'S' }],
    ['null', null],
    ['undefined', undefined],
    ['string', 'adb'],
    ['number', 5],
    ['empty serial', { transport: 'adb', serial: '' }],
    ['NUL in serial', { transport: 'adb', serial: 'a\0b' }],
    ['serial over 256 chars', { transport: 'adb', serial: longSerial }],
    ['non-string serial', { transport: 'adb', serial: 7 }],
    ['unknown transport', { transport: 'wifi', serial: 'S' }]
  ]
  for (const [label, ctx] of badContexts) {
    test(`throws synchronously for context: ${label}`, async () => {
      const mod = await load()
      const { shell } = recorder(() => '')
      assert.throws(() => mod.createRemoteAdapter(ctx, { shell }))
    })
  }

  test('accepts a 256-char serial', async () => {
    const mod = await load()
    const { shell } = recorder(() => '')
    assert.doesNotThrow(() => mod.createRemoteAdapter({ transport: 'adb', serial: 'x'.repeat(256) }, { shell }))
  })

  const badDeps: Array<[string, unknown]> = [
    ['undefined deps', undefined],
    ['empty deps', {}],
    ['non-function shell', { shell: 'ls' }],
    ['null shell', { shell: null }]
  ]
  for (const [label, deps] of badDeps) {
    test(`throws synchronously for deps: ${label}`, async () => {
      const mod = await load()
      assert.throws(() => mod.createRemoteAdapter({ ...CTX }, deps as never))
    })
  }

  test('context is copied at creation: later mutation does not change the serial', async () => {
    const mod = await load()
    const { shell, calls } = recorder(() => 'regular file|1|1\n')
    const ctx = { transport: 'adb', serial: 'ORIGINAL' }
    const adapter = mod.createRemoteAdapter(ctx, { shell })
    ctx.serial = 'MUTATED'
    ctx.transport = 'mtp'
    await adapter.stat('/sdcard/a', new AbortController().signal)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].serial, 'ORIGINAL')
  })

  test('every shell call (stat, both hash routes) carries the captured serial', async () => {
    const { adapter, calls } = await make((c, n) => {
      if (c.command.startsWith('stat')) return 'regular file|1|1\n'
      return n === 2 ? 'sha256sum: not found\n' : `${H}  /sdcard/a\n`
    })
    const sig = new AbortController().signal
    await adapter.stat('/sdcard/a', sig)
    await adapter.sha256Output('/sdcard/a', sig)
    await adapter.sha256Output('/sdcard/a', sig)
    assert.ok(calls.length >= 3)
    assert.ok(calls.every((c) => c.serial === 'SER123'))
  })
})

// ------------------------------------------------------------------ path validation

describe('remote path validation', () => {
  const invalid: Array<[string, unknown]> = [
    ['empty string', ''],
    ['relative', 'sdcard/a'],
    ['single relative char', 'a'],
    ['leading space before slash', ' /sdcard/a'],
    ['dot-relative', './a'],
    ['NUL', '/sdcard/a\0b'],
    ['newline', '/sdcard/a\nb'],
    ['carriage return', '/sdcard/a\rb'],
    ['backslash', '/sdcard/a\\b'],
    ['4097 chars', '/' + 'a'.repeat(4096)],
    ['number', 5],
    ['null', null],
    ['undefined', undefined],
    ['object', { toString: () => '/sdcard/a' }]
  ]
  for (const [label, p] of invalid) {
    test(`stat rejects with plain Error and never calls shell: ${label}`, async () => {
      const { adapter, calls } = await make(() => 'regular file|1|1\n')
      await assert.rejects(() => adapter.stat(p as string, new AbortController().signal), isPlainError)
      assert.equal(calls.length, 0)
    })
    test(`sha256Output rejects with plain Error and never calls shell: ${label}`, async () => {
      const { adapter, calls } = await make(() => `${H}  /sdcard/a\n`)
      await assert.rejects(() => adapter.sha256Output(p as string, new AbortController().signal), isPlainError)
      assert.equal(calls.length, 0)
    })
  }

  test('a path of exactly 4096 chars is valid', async () => {
    const p = '/' + 'a'.repeat(4095)
    const { adapter, calls } = await make(() => 'regular file|1|1\n')
    await adapter.stat(p, new AbortController().signal)
    assert.equal(calls[0].command, statCmd(p))
  })

  const hostile = [
    '/sdcard/my file.txt',
    "/sdcard/it's here.txt",
    "/sdcard/'; rm -rf /sdcard; '",
    '/sdcard/$(reboot)',
    '/sdcard/`reboot`',
    '/sdcard/a;b',
    '/sdcard/a && b',
    '/sdcard/*',
    '/sdcard/a?b',
    '/-rf',
    '/sdcard/-n',
    '/sdcard/a|b',
    '/sdcard/a"b',
    '/sdcard/#x',
    '/sdcard/a  b'
  ]
  for (const p of hostile) {
    test(`stat command for hostile path is exact and quoted only via shQuote: ${JSON.stringify(p)}`, async () => {
      const { adapter, calls } = await make(() => 'regular file|1|1\n')
      await adapter.stat(p, new AbortController().signal)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].command, statCmd(p))
      assert.ok(calls[0].command.includes(shQuote(p)))
      assert.equal(calls[0].command.split(shQuote(p)).join(''), STAT_PREFIX)
    })
    test(`sha256sum command for hostile path is exact and quoted only via shQuote: ${JSON.stringify(p)}`, async () => {
      const { adapter, calls } = await make(() => `${H}  ${p}\n`)
      const out = await adapter.sha256Output(p, new AbortController().signal)
      assert.equal(out, `${H}  ${p}\n`)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].command, shaCmd(p))
      assert.equal(calls[0].command.split(shQuote(p)).join(''), 'sha256sum ')
    })
  }
})

// ------------------------------------------------------------------ stat

describe('stat: command and options', () => {
  test('runs exactly one command with default timeout and output cap, never following symlinks', async () => {
    const ac = new AbortController()
    const { adapter, calls } = await make(() => 'regular file|5|1700000000\n')
    await adapter.stat('/sdcard/a.bin', ac.signal)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, "stat -c '%F|%s|%Y' '/sdcard/a.bin'")
    assert.ok(!/(^|\s)-\w*L/.test(calls[0].command), 'no -L / --dereference')
    assert.ok(!/dereference/.test(calls[0].command))
    assert.equal(calls[0].options.timeoutMs, 15000)
    assert.equal(calls[0].options.maxOutputBytes, 65536)
  })

  test('honours statTimeoutMs and maxOutputBytes overrides', async () => {
    const ac = new AbortController()
    const { adapter, calls } = await make(() => 'regular file|5|1\n', { statTimeoutMs: 1234, maxOutputBytes: 4096 })
    await adapter.stat('/a', ac.signal)
    assert.equal(calls[0].options.timeoutMs, 1234)
    assert.equal(calls[0].options.maxOutputBytes, 4096)
  })

  test('aborting the passed signal aborts the signal given to shell', async () => {
    const ac = new AbortController()
    const { adapter, calls } = await make(() => new Promise<string>(() => undefined))
    const p = adapter.stat('/a', ac.signal)
    p.catch(() => undefined)
    await new Promise((r) => setImmediate(r))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.signal.aborted, false)
    ac.abort()
    assert.equal(calls[0].options.signal.aborted, true)
    await assert.rejects(withTimeout(p, 1000), (e: unknown) => e instanceof ChecksumCancelled)
  })

  test('signal given to shell is not aborted when the caller does not abort', async () => {
    const ac = new AbortController()
    const { adapter, calls } = await make(() => 'regular file|5|1\n')
    await adapter.stat('/a', ac.signal)
    assert.equal(calls[0].options.signal.aborted, false)
  })
})

describe('stat: parsing', () => {
  const accepted: Array<[string, string, { size: number; mtimeSec: number }]> = [
    ['regular file with trailing newline', 'regular file|5|1700000000\n', { size: 5, mtimeSec: 1700000000 }],
    ['regular file without trailing newline', 'regular file|5|1700000000', { size: 5, mtimeSec: 1700000000 }],
    ['regular empty file', 'regular empty file|0|42\n', { size: 0, mtimeSec: 42 }],
    ['negative mtime', 'regular file|7|-5\n', { size: 7, mtimeSec: -5 }],
    ['zero mtime', 'regular file|7|0\n', { size: 7, mtimeSec: 0 }],
    ['size above 4 GiB', 'regular file|5368709120|1\n', { size: 5368709120, mtimeSec: 1 }],
    ['max safe integer size', `regular file|${Number.MAX_SAFE_INTEGER}|1\n`, { size: Number.MAX_SAFE_INTEGER, mtimeSec: 1 }]
  ]
  for (const [label, out, want] of accepted) {
    test(`accepts: ${label}`, async () => {
      const { adapter } = await make(() => out)
      const st = await adapter.stat('/a', new AbortController().signal)
      assert.deepEqual(st, want)
    })
  }

  const rejected: Array<[string, unknown]> = [
    ['empty string', ''],
    ['only newline', '\n'],
    ['two lines', 'regular file|5|1\nregular file|5|1\n'],
    ['blank trailing second newline', 'regular file|5|1\n\n'],
    ['leading garbage line', 'warning\nregular file|5|1\n'],
    ['extra field', 'regular file|5|1|x\n'],
    ['missing field', 'regular file|5\n'],
    ['hex size', 'regular file|0x10|1\n'],
    ['exponent size', 'regular file|1e3|1\n'],
    ['plus-signed size', 'regular file|+5|1\n'],
    ['plus-signed mtime', 'regular file|5|+1\n'],
    ['space inside size', 'regular file|5 0|1\n'],
    ['space before size', 'regular file| 5|1\n'],
    ['space after size', 'regular file|5 |1\n'],
    ['space inside mtime', 'regular file|5|1 0\n'],
    ['fractional size', 'regular file|5.5|1\n'],
    ['fractional mtime', 'regular file|5|1.5\n'],
    ['negative size', 'regular file|-1|1\n'],
    ['empty size', 'regular file||1\n'],
    ['empty mtime', 'regular file|5|\n'],
    ['unsafe-large size', 'regular file|9007199254740993|1\n'],
    ['unsafe-large mtime', 'regular file|5|9007199254740993\n'],
    ['unsafe-large negative mtime', 'regular file|5|-9007199254740993\n'],
    ['empty-file kind with non-zero size', 'regular empty file|5|1\n'],
    ['directory', 'directory|4096|1\n'],
    ['symbolic link', 'symbolic link|12|1\n'],
    ['fifo', 'fifo|0|1\n'],
    ['block special file', 'block special file|0|1\n'],
    ['character special file', 'character special file|0|1\n'],
    ['socket', 'socket|0|1\n'],
    ['kind with different case', 'Regular File|5|1\n'],
    ['kind with trailing space', 'regular file |5|1\n'],
    ['stat usage error text', 'stat: invalid option\n'],
    ['non-string number', 42],
    ['non-string undefined', undefined],
    ['non-string null', null],
    ['non-string object', { size: 1 }]
  ]
  for (const [label, out] of rejected) {
    test(`rejects with Error and not null: ${label}`, async () => {
      const { adapter } = await make(() => out)
      await assert.rejects(() => adapter.stat('/a', new AbortController().signal), isPlainError)
    })
  }

  test('multibyte output over maxOutputBytes rejects (byte length, not char length)', async () => {
    const out = 'é'.repeat(6) // 6 chars, 12 bytes
    const { adapter } = await make(() => out, { maxOutputBytes: 10 })
    await assert.rejects(() => adapter.stat('/a', new AbortController().signal), isPlainError)
  })

  test('ASCII output over maxOutputBytes rejects', async () => {
    const out = 'regular file|5|1\n'
    const { adapter } = await make(() => out, { maxOutputBytes: out.length - 1 })
    await assert.rejects(() => adapter.stat('/a', new AbortController().signal), isPlainError)
  })

  test('output exactly at maxOutputBytes is accepted', async () => {
    const out = 'regular file|5|1'
    const { adapter } = await make(() => out, { maxOutputBytes: Buffer.byteLength(out) })
    assert.deepEqual(await adapter.stat('/a', new AbortController().signal), { size: 5, mtimeSec: 1 })
  })
})

describe('stat: missing file and shell errors', () => {
  test('shell rejecting with No such file or directory yields null', async () => {
    const { adapter } = await make(() => {
      throw new Error("stat: '/a': No such file or directory")
    })
    assert.equal(await adapter.stat('/a', new AbortController().signal), null)
  })

  test('No such file match is case-insensitive on rejection', async () => {
    const { adapter } = await make(() => {
      throw new Error('stat: /a: no SUCH file OR directory')
    })
    assert.equal(await adapter.stat('/a', new AbortController().signal), null)
  })

  test('shell resolving with No such file or directory text (exit 0 stderr) yields null', async () => {
    const { adapter } = await make(() => "stat: can't stat '/a': No such file or directory\n")
    assert.equal(await adapter.stat('/a', new AbortController().signal), null)
  })

  const others: Array<[string, Error]> = [
    ['timeout', new Error('adb timed out')],
    ['device offline', new Error('error: device offline')],
    ['permission denied', new Error("stat: '/a': Permission denied")],
    ['not found tool text', new Error('stat: not found')]
  ]
  for (const [label, err] of others) {
    test(`other shell rejection is re-thrown, not null: ${label}`, async () => {
      const { adapter } = await make(() => {
        throw err
      })
      await assert.rejects(
        () => adapter.stat('/a', new AbortController().signal),
        (e: unknown) => e === err
      )
    })
  }
})

// ------------------------------------------------------------------ sha256Output

describe('sha256Output: routing', () => {
  test('first route success returns raw output unchanged and never tries toybox', async () => {
    const raw = `${H2.toUpperCase()}  /sdcard/a.bin\r\n`
    const { adapter, calls } = await make(() => raw)
    const out = await adapter.sha256Output('/sdcard/a.bin', new AbortController().signal)
    assert.equal(out, raw)
    assert.deepEqual(calls.map((c) => c.command), ["sha256sum '/sdcard/a.bin'"])
  })

  test('output is not trimmed or rewritten (no trailing newline, padded)', async () => {
    const raw = `${H} *\/sdcard\/a.bin`
    const { adapter } = await make(() => raw)
    assert.equal(await adapter.sha256Output('/sdcard/a.bin', new AbortController().signal), raw)
  })

  test('hash options: default timeout 600000 and output cap 65536, same signal semantics', async () => {
    const { adapter, calls } = await make(() => `${H}  /a\n`)
    await adapter.sha256Output('/a', new AbortController().signal)
    assert.equal(calls[0].options.timeoutMs, 600000)
    assert.equal(calls[0].options.maxOutputBytes, 65536)
    assert.equal(calls[0].options.signal.aborted, false)
  })

  test('hashTimeoutMs and maxOutputBytes overrides apply to both routes', async () => {
    const { adapter, calls } = await make((_c, n) => (n === 1 ? 'sha256sum: not found\n' : `${H}  /a\n`), {
      hashTimeoutMs: 777,
      maxOutputBytes: 2048
    })
    await adapter.sha256Output('/a', new AbortController().signal)
    assert.equal(calls.length, 2)
    for (const c of calls) {
      assert.equal(c.options.timeoutMs, 777)
      assert.equal(c.options.maxOutputBytes, 2048)
    }
  })

  const missingTexts = [
    'sha256sum: not found',
    '/system/bin/sh: sha256sum: inaccessible or not found',
    'sha256sum: applet not found',
    'toybox: Unknown command sha256sum',
    'sha256sum: not an applet'
  ]
  for (const text of missingTexts) {
    test(`tool-missing text on route 1 output falls back to toybox: ${text}`, async () => {
      const { adapter, calls } = await make((_c, n) => (n === 1 ? `${text}\n` : `${H}  /sdcard/a\n`))
      const out = await adapter.sha256Output('/sdcard/a', new AbortController().signal)
      assert.equal(out, `${H}  /sdcard/a\n`)
      assert.deepEqual(calls.map((c) => c.command), [shaCmd('/sdcard/a'), toyCmd('/sdcard/a')])
    })
    test(`tool-missing text in route 1 rejection falls back to toybox: ${text}`, async () => {
      const { adapter, calls } = await make((_c, n) => {
        if (n === 1) throw new Error(text)
        return `${H}  /sdcard/a\n`
      })
      const out = await adapter.sha256Output('/sdcard/a', new AbortController().signal)
      assert.equal(out, `${H}  /sdcard/a\n`)
      assert.deepEqual(calls.map((c) => c.command), [shaCmd('/sdcard/a'), toyCmd('/sdcard/a')])
    })
  }

  test('both routes missing rejects with RemoteHashUnavailable after exactly the two commands', async () => {
    const { adapter, calls } = await make(() => 'sh: sha256sum: inaccessible or not found\n')
    await assert.rejects(
      () => adapter.sha256Output('/sdcard/a', new AbortController().signal),
      (e: unknown) => e instanceof RemoteHashUnavailable
    )
    assert.deepEqual(calls.map((c) => c.command), [shaCmd('/sdcard/a'), toyCmd('/sdcard/a')])
  })

  test('both routes rejecting with tool-missing text yields RemoteHashUnavailable', async () => {
    const { adapter, calls } = await make(() => {
      throw new Error('sha256sum: not found')
    })
    await assert.rejects(
      () => adapter.sha256Output('/sdcard/a', new AbortController().signal),
      (e: unknown) => e instanceof RemoteHashUnavailable
    )
    assert.equal(calls.length, 2)
  })

  for (const empty of ['', '\n', '  \r\n \n']) {
    test(`empty/whitespace output rejects with RemoteHashUnavailable: ${JSON.stringify(empty)}`, async () => {
      const { adapter, calls } = await make(() => empty)
      await assert.rejects(
        () => adapter.sha256Output('/sdcard/a', new AbortController().signal),
        (e: unknown) => e instanceof RemoteHashUnavailable
      )
      // Spec leaves open whether empty route-1 output also tries toybox; only the two known routes may ever run.
      const allowed = [shaCmd('/sdcard/a'), toyCmd('/sdcard/a')]
      assert.ok(calls.length >= 1 && calls.length <= 2)
      assert.deepEqual(calls.map((c) => c.command), allowed.slice(0, calls.length))
    })
  }

  test('data file vanished (output text): plain Error, not unavailable, no toybox fallback', async () => {
    const { adapter, calls } = await make(() => 'sha256sum: /sdcard/a: No such file or directory\n')
    await assert.rejects(() => adapter.sha256Output('/sdcard/a', new AbortController().signal), isPlainError)
    assert.deepEqual(calls.map((c) => c.command), [shaCmd('/sdcard/a')])
  })

  test('data file vanished (shell rejection): plain Error, not unavailable', async () => {
    const { adapter } = await make(() => {
      throw new Error('sha256sum: /sdcard/a: No such file or directory')
    })
    await assert.rejects(() => adapter.sha256Output('/sdcard/a', new AbortController().signal), isPlainError)
  })

  test('data file vanished reported by the toybox route: plain Error, not unavailable', async () => {
    const { adapter, calls } = await make((_c, n) =>
      n === 1 ? 'sha256sum: not found\n' : 'toybox: /sdcard/a: No such file or directory\n'
    )
    await assert.rejects(() => adapter.sha256Output('/sdcard/a', new AbortController().signal), isPlainError)
    assert.equal(calls.length, 2)
  })

  test('other shell errors are re-thrown unchanged, with no second route', async () => {
    const err = new Error('error: device offline')
    const { adapter, calls } = await make(() => {
      throw err
    })
    await assert.rejects(
      () => adapter.sha256Output('/sdcard/a', new AbortController().signal),
      (e: unknown) => e === err
    )
    assert.equal(calls.length, 1)
  })

  test('shell that always times out rejects and never yields a string digest', async () => {
    const { adapter, calls } = await make(() => {
      throw new Error('adb timed out')
    })
    let value: unknown = 'unset'
    await assert.rejects(async () => {
      value = await adapter.sha256Output('/sdcard/a', new AbortController().signal)
    })
    assert.equal(value, 'unset')
    const allowed = [shaCmd('/sdcard/a'), toyCmd('/sdcard/a')]
    assert.ok(calls.every((c) => allowed.includes(c.command)), 'only the two known routes ever run')
    assert.ok(!calls.some((c) => /stat|wc|ls|size/.test(c.command.split(' ')[0])), 'no stat/size fallback')
  })

  test('non-string shell result rejects', async () => {
    const { adapter } = await make(() => 42)
    await assert.rejects(() => adapter.sha256Output('/sdcard/a', new AbortController().signal))
  })

  test('multibyte output over maxOutputBytes rejects with plain Error', async () => {
    const { adapter } = await make(() => 'é'.repeat(6), { maxOutputBytes: 10 })
    await assert.rejects(() => adapter.sha256Output('/sdcard/a', new AbortController().signal), isPlainError)
  })

  test('ASCII hash output over maxOutputBytes rejects with plain Error', async () => {
    const raw = `${H}  /a\n`
    const { adapter } = await make(() => raw, { maxOutputBytes: raw.length - 1 })
    await assert.rejects(() => adapter.sha256Output('/a', new AbortController().signal), isPlainError)
  })
})

// ------------------------------------------------------------------ abort

describe('abort handling', () => {
  test('already-aborted signal: stat rejects ChecksumCancelled without calling shell', async () => {
    const ac = new AbortController()
    ac.abort()
    const { adapter, calls } = await make(() => 'regular file|1|1\n')
    await assert.rejects(
      () => adapter.stat('/a', ac.signal),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    assert.equal(calls.length, 0)
  })

  test('already-aborted signal: sha256Output rejects ChecksumCancelled without calling shell', async () => {
    const ac = new AbortController()
    ac.abort()
    const { adapter, calls } = await make(() => `${H}  /a\n`)
    await assert.rejects(
      () => adapter.sha256Output('/a', ac.signal),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    assert.equal(calls.length, 0)
  })

  test('abort while sha256 shell never resolves rejects promptly with ChecksumCancelled', async () => {
    const ac = new AbortController()
    const { adapter, calls } = await make(() => new Promise<string>(() => undefined))
    const p = adapter.sha256Output('/a', ac.signal)
    p.catch(() => undefined)
    await new Promise((r) => setImmediate(r))
    assert.equal(calls.length, 1)
    ac.abort()
    await assert.rejects(withTimeout(p, 1000), (e: unknown) => e instanceof ChecksumCancelled)
    assert.equal(calls[0].options.signal.aborted, true)
  })

  test('abort while stat shell never resolves rejects promptly with ChecksumCancelled', async () => {
    const ac = new AbortController()
    const { adapter } = await make(() => new Promise<string>(() => undefined))
    const p = adapter.stat('/a', ac.signal)
    p.catch(() => undefined)
    setTimeout(() => ac.abort(), 5)
    await assert.rejects(withTimeout(p, 1000), (e: unknown) => e instanceof ChecksumCancelled)
  })

  test('shell rejecting after abort still yields ChecksumCancelled (sha256)', async () => {
    const ac = new AbortController()
    const { adapter } = await make(
      (c) =>
        new Promise<string>((_resolve, reject) => {
          c.options.signal.addEventListener('abort', () => reject(new Error('killed')), { once: true })
          setTimeout(() => ac.abort(), 5)
        })
    )
    await assert.rejects(
      withTimeout(adapter.sha256Output('/a', ac.signal), 1000),
      (e: unknown) => e instanceof ChecksumCancelled
    )
  })

  test('shell rejecting after abort still yields ChecksumCancelled (stat)', async () => {
    const ac = new AbortController()
    const { adapter } = await make(
      (c) =>
        new Promise<string>((_resolve, reject) => {
          c.options.signal.addEventListener('abort', () => reject(new Error('killed')), { once: true })
          setTimeout(() => ac.abort(), 5)
        })
    )
    await assert.rejects(
      withTimeout(adapter.stat('/a', ac.signal), 1000),
      (e: unknown) => e instanceof ChecksumCancelled
    )
  })

  test('shell resolving "no such file" after abort is cancelled, not null', async () => {
    const ac = new AbortController()
    const { adapter } = await make(() => {
      ac.abort()
      return 'stat: /a: No such file or directory\n'
    })
    await assert.rejects(
      withTimeout(adapter.stat('/a', ac.signal), 1000),
      (e: unknown) => e instanceof ChecksumCancelled
    )
  })

  test('aborting between route 1 and route 2 prevents route 2', async () => {
    const ac = new AbortController()
    const { adapter, calls } = await make(() => {
      ac.abort()
      return 'sha256sum: not found\n'
    })
    await assert.rejects(
      withTimeout(adapter.sha256Output('/a', ac.signal), 1000),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    assert.deepEqual(calls.map((c) => c.command), [shaCmd('/a')])
  })
})

// ------------------------------------------------------------------ integration with verifyTransfer

interface FakeDevice {
  /** remote path -> local backing path */
  files: Record<string, string>
  /** which hash routes exist on the phone */
  sha256sum?: boolean
  toybox?: boolean
  /** replace the hash line printed for a path */
  hashLine?: (remotePath: string, hex: string) => string
}

function unquote(word: string): string {
  assert.ok(word.startsWith("'") && word.endsWith("'"), `not single-quoted: ${word}`)
  return word.slice(1, -1).split("'\\''").join("'")
}

function deviceShell(dev: FakeDevice) {
  const commands: string[] = []
  const shell = async (_serial: string, command: string, _options: ShellOptions): Promise<string> => {
    commands.push(command)
    let m = /^stat -c '%F\|%s\|%Y' (.+)$/s.exec(command)
    if (m) {
      const rp = unquote(m[1])
      const backing = dev.files[rp]
      if (backing === undefined || !fs.existsSync(backing)) {
        throw new Error(`stat: '${rp}': No such file or directory`)
      }
      const st = fs.statSync(backing)
      const kind = st.isDirectory() ? 'directory' : st.size === 0 ? 'regular empty file' : 'regular file'
      return `${kind}|${st.size}|${Math.floor(st.mtimeMs / 1000)}\n`
    }
    m = /^(toybox )?sha256sum (.+)$/s.exec(command)
    if (m) {
      const viaToybox = m[1] !== undefined
      const present = viaToybox ? dev.toybox === true : dev.sha256sum === true
      if (!present) return viaToybox ? 'toybox: Unknown command sha256sum\n' : 'sh: sha256sum: inaccessible or not found\n'
      const rp = unquote(m[2])
      const backing = dev.files[rp]
      if (backing === undefined || !fs.existsSync(backing)) {
        return `sha256sum: ${rp}: No such file or directory\n`
      }
      const hex = sha(fs.readFileSync(backing))
      return dev.hashLine ? dev.hashLine(rp, hex) : `${hex}  ${rp}\n`
    }
    throw new Error(`unexpected command: ${command}`)
  }
  return { shell, commands }
}

async function adapterFor(dev: FakeDevice): Promise<{ remote: RemoteAdapter; commands: string[] }> {
  const mod = await load()
  const { shell, commands } = deviceShell(dev)
  return { remote: mod.createRemoteAdapter({ ...CTX }, { shell }), commands }
}

const RP = '/sdcard/Droidwire/it\'s a file.bin'

function pair(data: Buffer, remoteData: Buffer = data): { local: string; backing: string } {
  const dir = freshDir()
  const local = path.join(dir, 'local.bin')
  const backing = path.join(dir, 'phone.bin')
  fs.writeFileSync(local, data)
  fs.writeFileSync(backing, remoteData)
  return { local, backing }
}

describe('integration with verifyTransfer', () => {
  for (const direction of ['download', 'upload'] as const) {
    test(`${direction}: matching content is verified`, async () => {
      const data = crypto.randomBytes(3000)
      const { local, backing } = pair(data)
      const { remote } = await adapterFor({ files: { [RP]: backing }, sha256sum: true })
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote, chunkSize: 512 })
      assert.equal(out.status, 'verified')
      if (out.status === 'verified') assert.equal(out.digest, sha(data))
    })

    test(`${direction}: empty file is verified`, async () => {
      const { local, backing } = pair(Buffer.alloc(0))
      const { remote } = await adapterFor({ files: { [RP]: backing }, sha256sum: true })
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
      assert.equal(out.status, 'verified')
    })

    test(`${direction}: same size, different content is content-mismatch`, async () => {
      const a = crypto.randomBytes(2000)
      const b = Buffer.from(a)
      b[100] ^= 0xff
      const { local, backing } = pair(a, b)
      const { remote } = await adapterFor({ files: { [RP]: backing }, sha256sum: true })
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
      assert.equal(out.status, 'mismatch')
      if (out.status === 'mismatch') assert.equal(out.reason, 'content-mismatch')
    })

    test(`${direction}: no sha256sum anywhere is unavailable remote-tool-missing`, async () => {
      const { local, backing } = pair(Buffer.from('payload'))
      const { remote, commands } = await adapterFor({ files: { [RP]: backing } })
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
      assert.deepEqual(out, { status: 'unavailable', reason: 'remote-tool-missing' })
      assert.ok(commands.some((c) => c === shaCmd(RP)))
      assert.ok(commands.some((c) => c === toyCmd(RP)))
    })

    test(`${direction}: hash output naming a different file is unavailable remote-output-invalid`, async () => {
      const { local, backing } = pair(Buffer.from('payload'))
      const { remote } = await adapterFor({
        files: { [RP]: backing },
        sha256sum: true,
        hashLine: (_rp, hex) => `${hex}  /sdcard/other.bin\n`
      })
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
      assert.deepEqual(out, { status: 'unavailable', reason: 'remote-output-invalid' })
    })
  }

  test('download: vanished remote file is failed missing-source', async () => {
    const { local } = pair(Buffer.from('x'))
    const { remote } = await adapterFor({ files: {}, sha256sum: true })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-source' })
  })

  test('upload: vanished remote file is failed missing-destination', async () => {
    const { local } = pair(Buffer.from('x'))
    const { remote } = await adapterFor({ files: {}, sha256sum: true })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-destination' })
  })

  test('remote path that is a directory is failed io-error', async () => {
    const { local } = pair(Buffer.from('x'))
    const dir = freshDir()
    const { remote } = await adapterFor({ files: { [RP]: dir }, sha256sum: true })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
  })

  test('toybox-only phone is verified through the toybox route (toybox format)', async () => {
    const data = crypto.randomBytes(1500)
    const { local, backing } = pair(data)
    const { remote, commands } = await adapterFor({ files: { [RP]: backing }, toybox: true })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    assert.ok(commands.includes(toyCmd(RP)))
  })

  test('busybox-format output "<hex>  <path>" is verified', async () => {
    const data = crypto.randomBytes(1500)
    const { local, backing } = pair(data)
    const { remote } = await adapterFor({
      files: { [RP]: backing },
      sha256sum: true,
      hashLine: (rp, hex) => `${hex}  ${rp}\n`
    })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
  })

  test('uppercase hex from the phone is verified with a lowercase digest', async () => {
    const data = crypto.randomBytes(900)
    const { local, backing } = pair(data)
    const { remote } = await adapterFor({
      files: { [RP]: backing },
      sha256sum: true,
      hashLine: (rp, hex) => `${hex.toUpperCase()}  ${rp}\n`
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    if (out.status === 'verified') assert.equal(out.digest, sha(data))
  })

  test('parseRemoteSha256 accepts uppercase hex and lowercases it', () => {
    assert.equal(parseRemoteSha256(`${H2.toUpperCase()}  /p\n`, '/p'), H2)
  })

  test('verified run uses only stat and sha256sum commands, all quoted for the hostile path', async () => {
    const { local, backing } = pair(Buffer.from('payload'))
    const { remote, commands } = await adapterFor({ files: { [RP]: backing }, sha256sum: true })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    const allowed = new Set([statCmd(RP), shaCmd(RP), toyCmd(RP)])
    assert.ok(commands.length > 0)
    assert.ok(commands.every((c) => allowed.has(c)))
  })
})
