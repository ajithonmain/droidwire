import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRemoteAdapter } from '../src/main/lib/checksum-remote.ts'
import { ChecksumCancelled, RemoteHashUnavailable, verifyTransfer } from '../src/main/lib/checksum.ts'
import { shQuote } from '../src/main/lib/shell.ts'

// Classification of sha256sum/stat output by createRemoteAdapter. A strictly valid digest line for the requested path is
// returned unchanged whatever the path text says; error text is recognised only when anchored as a tool/shell error line.

interface ShellOptions {
  timeoutMs: number
  maxOutputBytes: number
  signal: AbortSignal
}
type Handler = (command: string, n: number) => unknown

function recorder(handler: Handler) {
  const commands: string[] = []
  const shell = async (_serial: string, command: string, _options: ShellOptions): Promise<string> => {
    commands.push(command)
    return (await handler(command, commands.length)) as string
  }
  return { shell, commands }
}

const CTX = { transport: 'adb', serial: 'SER123' }
const H = 'a'.repeat(64)
const shaCmd = (p: string) => `sha256sum ${shQuote(p)}`
const toyCmd = (p: string) => `toybox sha256sum ${shQuote(p)}`
const STAT_PREFIX = "stat -c '%F|%s|%Y' "
const signal = () => new AbortController().signal

function make(handler: Handler, extra: Record<string, unknown> = {}) {
  const rec = recorder(handler)
  const adapter = createRemoteAdapter({ ...CTX }, { shell: rec.shell, ...extra })
  return { adapter, commands: rec.commands }
}

const isPlainError = (e: unknown): boolean =>
  e instanceof Error && !(e instanceof RemoteHashUnavailable) && !(e instanceof ChecksumCancelled)

const roots: string[] = []
after(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true })
})

// ------------------------------------------------------------------ A: valid digest wins

const PHRASE_PATHS: Array<[string, string]> = [
  ['no such file or directory', '/sdcard/Download/no such file or directory.txt'],
  ['mixed case no such file', '/sdcard/Download/No Such File Or Directory.txt'],
  ['not found inside a directory name', '/sdcard/x/sha256sum: not found/y.bin'],
  ['inaccessible or not found', '/sdcard/inaccessible or not found'],
  ['inaccessible', '/sdcard/inaccessible/file.bin'],
  ['applet not found', '/sdcard/applet not found.bin'],
  ['unknown command', '/sdcard/unknown command.bin'],
  ['not an applet', '/sdcard/not an applet.bin'],
  [
    'all phrases together',
    '/sdcard/no such file or directory/No Such File Or Directory/not found/inaccessible/applet not found/unknown command/not an applet.bin'
  ]
]

describe('sha256Output: a strictly valid digest line is returned unchanged', () => {
  for (const [label, p] of PHRASE_PATHS) {
    for (const [form, sep] of [['two-space', '  '], ['star', ' *']] as const) {
      test(`${label}, ${form} form, first route`, async () => {
        const line = `${H}${sep}${p}`
        const { adapter, commands } = make(() => line)
        assert.equal(await adapter.sha256Output(p, signal()), line)
        assert.deepEqual(commands, [shaCmd(p)])
      })
      test(`${label}, ${form} form, with trailing newline`, async () => {
        const line = `${H}${sep}${p}\n`
        const { adapter, commands } = make(() => line)
        assert.equal(await adapter.sha256Output(p, signal()), line)
        assert.deepEqual(commands, [shaCmd(p)])
      })
    }

    test(`${label}: toybox route success after a genuine tool-missing first route`, async () => {
      const line = `${H}  ${p}`
      const { adapter, commands } = make((_c, n) => (n === 1 ? 'sha256sum: not found' : line))
      assert.equal(await adapter.sha256Output(p, signal()), line)
      assert.deepEqual(commands, [shaCmd(p), toyCmd(p)])
    })
  }

  test('route 2 is not called when route 1 succeeded with a phrase-bearing path', async () => {
    const p = PHRASE_PATHS[PHRASE_PATHS.length - 1][1]
    const { adapter, commands } = make(() => `${H}  ${p}`)
    await adapter.sha256Output(p, signal())
    assert.equal(commands.length, 1)
    assert.ok(!commands.includes(toyCmd(p)))
  })
})

// ------------------------------------------------------------------ B: anchored error forms

describe('sha256Output: genuine data-file-missing forms are a plain error and stop the route chain', () => {
  const P = '/sdcard/a b.txt'
  const forms: string[] = [
    'sha256sum: /sdcard/a b.txt: No such file or directory',
    'sha256sum: /sdcard/a b.txt: No such file or directory\n',
    'toybox sha256sum: /sdcard/a: No such file or directory',
    'toybox sha256sum: /sdcard/a: No such file or directory\n',
    'No such file or directory'
  ]
  for (const text of forms) {
    test(`file missing: ${JSON.stringify(text)}`, async () => {
      const { adapter, commands } = make(() => text)
      await assert.rejects(adapter.sha256Output(P, signal()), (e: unknown) => isPlainError(e))
      assert.deepEqual(commands, [shaCmd(P)])
    })
  }
})

describe('sha256Output: genuine tool-missing forms fall through to the toybox route', () => {
  const P = '/sdcard/a.bin'
  const forms: string[] = [
    'sha256sum: not found',
    '/system/bin/sh: sha256sum: not found',
    'sh: sha256sum: inaccessible or not found',
    'sha256sum: applet not found',
    'toybox: Unknown command sha256sum',
    'sh: toybox: not found',
    'sha256sum: not found\n'
  ]
  for (const text of forms) {
    test(`route 1 missing then route 2 digest: ${JSON.stringify(text)}`, async () => {
      const line = `${H}  ${P}`
      const { adapter, commands } = make((_c, n) => (n === 1 ? text : line))
      assert.equal(await adapter.sha256Output(P, signal()), line)
      assert.deepEqual(commands, [shaCmd(P), toyCmd(P)])
    })
    test(`both routes missing is RemoteHashUnavailable: ${JSON.stringify(text)}`, async () => {
      const { adapter, commands } = make(() => text)
      await assert.rejects(adapter.sha256Output(P, signal()), (e: unknown) => e instanceof RemoteHashUnavailable)
      assert.deepEqual(commands, [shaCmd(P), toyCmd(P)])
    })
  }
})

describe('sha256Output: phrases in unanchored text are not errors; raw text is returned', () => {
  const P = '/sdcard/a'
  const rawCases: Array<[string, string]> = [
    ['valid digest syntax, different name containing "no such file or directory"', `${H}  /sdcard/other/no such file or directory`],
    ['valid digest syntax, different name containing "not found"', `${H}  /sdcard/other/not found`],
    ['garbage with trailing path phrase', 'garbage /x/not found'],
    ['prefix text then absolute path phrase', 'prefix text /sdcard/no such file or directory'],
    ['phrase only on a later line (bare)', 'some output\nNo such file or directory\n'],
    ['phrase only on a later line (tool prefixed)', 'some output\nsha256sum: not found']
  ]
  for (const [label, text] of rawCases) {
    test(`returned raw, not thrown, no fallback: ${label}`, async () => {
      const { adapter, commands } = make(() => text)
      assert.equal(await adapter.sha256Output(P, signal()), text)
      assert.deepEqual(commands, [shaCmd(P)])
    })
  }
})

describe('verifyTransfer through the adapter with phrase-bearing filenames', () => {
  function setup(_remotePath: string, shaText: (digest: string) => string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-checksum-class-'))
    roots.push(dir)
    const localPath = path.join(dir, 'local.bin')
    const body = Buffer.from('classification payload')
    fs.writeFileSync(localPath, body)
    const digest = crypto.createHash('sha256').update(body).digest('hex')
    const { adapter, commands } = make((command) =>
      command.startsWith(STAT_PREFIX) ? `regular file|${body.length}|1700000000` : shaText(digest)
    )
    return { adapter, commands, localPath }
  }

  test('matching real digest for a no-such-file-named path verifies', async () => {
    const remotePath = '/sdcard/Download/no such file or directory.txt'
    const { adapter, localPath } = setup(remotePath, (d) => `${d}  ${remotePath}\n`)
    const out = await verifyTransfer({ direction: 'download', localPath, remotePath, remote: adapter })
    assert.equal(out.status, 'verified')
  })

  test('matching real digest for a not-found-named path (star form) verifies', async () => {
    const remotePath = '/sdcard/x/sha256sum: not found/y.bin'
    const { adapter, localPath } = setup(remotePath, (d) => `${d} *${remotePath}`)
    const out = await verifyTransfer({ direction: 'download', localPath, remotePath, remote: adapter })
    assert.equal(out.status, 'verified')
  })

  test('digest line for a different name is remote-output-invalid', async () => {
    const remotePath = '/sdcard/a'
    const { adapter, localPath } = setup(remotePath, (d) => `${d}  /sdcard/other/no such file or directory`)
    const out = await verifyTransfer({ direction: 'download', localPath, remotePath, remote: adapter })
    assert.deepEqual(out, { status: 'unavailable', reason: 'remote-output-invalid' })
  })
})

// ------------------------------------------------------------------ C: stat handling unchanged

describe('stat: missing-file forms resolve to null; success lines parse', () => {
  const P = '/sdcard/x'
  const missing: string[] = [
    'No such file or directory',
    'stat: /x: No such file or directory',
    'stat: /x: No such file or directory\n',
    'toybox stat: /x: No such file or directory'
  ]
  for (const text of missing) {
    test(`null for ${JSON.stringify(text)}`, async () => {
      const { adapter } = make(() => text)
      assert.equal(await adapter.stat(P, signal()), null)
    })
  }

  test('regular file line parses for a path containing the phrases', async () => {
    const p = PHRASE_PATHS[PHRASE_PATHS.length - 1][1]
    const { adapter, commands } = make(() => 'regular file|42|1700000000\n')
    assert.deepEqual(await adapter.stat(p, signal()), { size: 42, mtimeSec: 1700000000 })
    assert.deepEqual(commands, [`${STAT_PREFIX}${shQuote(p)}`])
  })
})

// ------------------------------------------------------------------ D: deps validation

describe('createRemoteAdapter: numeric deps validation', () => {
  const shell = async (): Promise<string> => ''
  const keys = ['statTimeoutMs', 'hashTimeoutMs', 'maxOutputBytes'] as const
  const invalid: Array<[string, unknown]> = [
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ["'5'", '5'],
    ['null', null],
    ['true', true],
    ['2**53', 2 ** 53],
    ['{}', {}]
  ]
  for (const key of keys) {
    for (const [label, value] of invalid) {
      test(`${key} = ${label} throws synchronously`, () => {
        assert.throws(() => createRemoteAdapter({ ...CTX }, { shell, [key]: value } as never))
      })
    }
    for (const [label, value] of [['1', 1], ['15000', 15000], ['MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER]] as const) {
      test(`${key} = ${label} is accepted`, () => {
        assert.doesNotThrow(() => createRemoteAdapter({ ...CTX }, { shell, [key]: value }))
      })
    }
    test(`${key} undefined uses the default`, () => {
      assert.doesNotThrow(() => createRemoteAdapter({ ...CTX }, { shell, [key]: undefined }))
    })
  }

  test('a small valid maxOutputBytes still rejects oversize output after the shell returns', async () => {
    const { adapter } = make(() => 'x'.repeat(100), { maxOutputBytes: 10 })
    await assert.rejects(adapter.sha256Output('/sdcard/a', signal()), (e: unknown) => isPlainError(e))
    await assert.rejects(adapter.stat('/sdcard/a', signal()), (e: unknown) => isPlainError(e))
  })
})
