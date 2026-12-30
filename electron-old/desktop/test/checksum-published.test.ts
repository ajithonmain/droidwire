import { test, describe, after, mock } from 'node:test'
import { getEventListeners } from 'node:events'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  RemoteHashUnavailable,
  isSha256Hex,
  verifyPublishedLocal,
  verifyPublishedRemote
} from '../src/main/lib/checksum.ts'
import type { PublishedOutcome, RemoteAdapter, RemoteStat } from '../src/main/lib/checksum.ts'
import { createRemoteAdapter } from '../src/main/lib/checksum-remote.ts'

const MIB = 1024 * 1024
const roots: string[] = []
function freshDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-published-'))
  roots.push(d)
  return d
}
after(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true })
})
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex')
function write(dir: string, name: string, data: Buffer | string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, data)
  return p
}
function status(o: PublishedOutcome): string {
  return o.status === 'failed' || o.status === 'mismatch' || o.status === 'unavailable' ? `${o.status}:${o.reason}` : o.status
}

// ---------------------------------------------------------------- isSha256Hex

describe('isSha256Hex', () => {
  test('accepts only canonical lowercase 64 hex', () => {
    assert.equal(isSha256Hex(sha('a')), true)
    assert.equal(isSha256Hex(sha('a').toUpperCase()), false)
    assert.equal(isSha256Hex(sha('a').slice(1)), false)
    assert.equal(isSha256Hex(sha('a') + '0'), false)
    assert.equal(isSha256Hex('g'.repeat(64)), false)
    assert.equal(isSha256Hex(` ${sha('a')}`), false)
    assert.equal(isSha256Hex(null), false)
    assert.equal(isSha256Hex(42), false)
  })
})

// ---------------------------------------------------------------- verifyPublishedLocal

describe('verifyPublishedLocal', () => {
  test('verified for matching content, includes fingerprint', async () => {
    const dir = freshDir()
    const p = write(dir, 'a.bin', 'hello world')
    const out = await verifyPublishedLocal({ path: p, expectedDigest: sha('hello world'), expectedSize: 11 })
    assert.equal(out.status, 'verified')
    if (out.status === 'verified') {
      assert.equal(out.digest, sha('hello world'))
      assert.equal(out.fingerprint.size, 11)
    }
  })

  test('empty file verifies against the empty digest', async () => {
    const p = write(freshDir(), 'e', '')
    assert.equal((await verifyPublishedLocal({ path: p, expectedDigest: sha('') })).status, 'verified')
  })

  test('same-size corruption is a content mismatch carrying the actual digest', async () => {
    const p = write(freshDir(), 'a', 'AAAAAAAAAA')
    const out = await verifyPublishedLocal({ path: p, expectedDigest: sha('AAAAAAAAAB'), expectedSize: 10 })
    assert.equal(status(out), 'mismatch:content-mismatch')
    if (out.status === 'mismatch') assert.equal(out.actualDigest, sha('AAAAAAAAAA'))
  })

  test('a size match alone never verifies', async () => {
    const p = write(freshDir(), 'a', 'xxxx')
    const out = await verifyPublishedLocal({ path: p, expectedDigest: '0'.repeat(64), expectedSize: 4 })
    assert.equal(status(out), 'mismatch:content-mismatch')
  })

  test('expected size mismatch is reported without reading content', async () => {
    const p = write(freshDir(), 'a', 'xxxx')
    let chunks = 0
    const out = await verifyPublishedLocal({ path: p, expectedDigest: sha('xxxx'), expectedSize: 5, onChunk: () => { chunks++ } })
    assert.equal(status(out), 'mismatch:size-mismatch')
    assert.equal(chunks, 0)
  })

  test('invalid expected digest, size or path is refused before any file access', async () => {
    const dir = freshDir()
    const p = write(dir, 'a', 'x')
    let chunks = 0
    const onChunk = () => { chunks++ }
    for (const bad of [sha('x').toUpperCase(), 'abc', '', ' ' + sha('x'), sha('x') + '\n']) {
      assert.equal(status(await verifyPublishedLocal({ path: p, expectedDigest: bad, onChunk })), 'failed:invalid-digest')
    }
    assert.equal(status(await verifyPublishedLocal({ path: p, expectedDigest: undefined as unknown as string })), 'failed:invalid-digest')
    for (const size of [-1, 1.5, NaN, Infinity, 2 ** 53, '1' as unknown as number]) {
      assert.equal(status(await verifyPublishedLocal({ path: p, expectedDigest: sha('x'), expectedSize: size })), 'failed:invalid-expected-size')
    }
    assert.equal(status(await verifyPublishedLocal({ path: '', expectedDigest: sha('x') })), 'failed:invalid-path')
    assert.equal(status(await verifyPublishedLocal({ path: 'a\0b', expectedDigest: sha('x') })), 'failed:invalid-path')
    assert.equal(chunks, 0)
  })

  test('missing file, directory and symlink are refused', async () => {
    const dir = freshDir()
    const real = write(dir, 'real', 'data')
    fs.symlinkSync(real, path.join(dir, 'link'))
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'dangling'))
    fs.mkdirSync(path.join(dir, 'sub'))
    fs.symlinkSync(path.join(dir, 'sub'), path.join(dir, 'dirlink'))
    const d = sha('data')
    assert.equal(status(await verifyPublishedLocal({ path: path.join(dir, 'nope'), expectedDigest: d })), 'failed:missing-destination')
    assert.equal(status(await verifyPublishedLocal({ path: path.join(dir, 'sub'), expectedDigest: d })), 'failed:not-regular-file')
    assert.equal(status(await verifyPublishedLocal({ path: path.join(dir, 'link'), expectedDigest: d })), 'failed:symlink')
    assert.equal(status(await verifyPublishedLocal({ path: path.join(dir, 'dangling'), expectedDigest: d })), 'failed:symlink')
    assert.equal(status(await verifyPublishedLocal({ path: path.join(dir, 'dirlink'), expectedDigest: d })), 'failed:symlink')
  })

  test('a symlinked parent directory is not the target and a regular file under it still verifies', async () => {
    const dir = freshDir()
    fs.mkdirSync(path.join(dir, 'real'))
    write(path.join(dir, 'real'), 'f', 'data')
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'alias'))
    // Only the final component is judged; documented limit.
    assert.equal((await verifyPublishedLocal({ path: path.join(dir, 'alias', 'f'), expectedDigest: sha('data') })).status, 'verified')
  })

  test('content appended while hashing is reported changed', async () => {
    const p = write(freshDir(), 'a', Buffer.alloc(8 * 4096, 7))
    let hit = false
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(Buffer.alloc(8 * 4096, 7)),
      chunkSize: 4096,
      onChunk: () => {
        if (!hit) { hit = true; fs.appendFileSync(p, 'x') }
      }
    })
    assert.equal(out.status, 'changed')
  })

  test('mtime-only touch while hashing is reported changed', async () => {
    const p = write(freshDir(), 'a', Buffer.alloc(4 * 4096, 1))
    let hit = false
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(Buffer.alloc(4 * 4096, 1)),
      chunkSize: 4096,
      onChunk: () => {
        if (!hit) { hit = true; const t = new Date(Date.now() + 5000); fs.utimesSync(p, t, t) }
      }
    })
    assert.equal(out.status, 'changed')
  })

  test('same size and mtime but a different inode (swap) is reported changed', async () => {
    const dir = freshDir()
    const data = Buffer.alloc(4 * 4096, 3)
    const p = write(dir, 'a', data)
    const st = fs.statSync(p)
    let hit = false
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(data),
      chunkSize: 4096,
      onChunk: () => {
        if (hit) return
        hit = true
        const other = write(dir, 'other', data)
        fs.utimesSync(other, st.atimeMs / 1000, st.mtimeMs / 1000)
        const o = fs.statSync(other)
        // The swap must be invisible to size and mtime, otherwise this test would not isolate dev/ino.
        assert.equal(o.mtimeMs, st.mtimeMs)
        assert.equal(o.size, st.size)
        assert.notEqual(o.ino, st.ino)
        fs.renameSync(other, p)
      }
    })
    assert.equal(out.status, 'changed')
  })

  test('file replaced by a symlink while hashing is reported changed', async () => {
    const dir = freshDir()
    const data = Buffer.alloc(4 * 4096, 5)
    const p = write(dir, 'a', data)
    const elsewhere = write(dir, 'elsewhere', data)
    let hit = false
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(data),
      chunkSize: 4096,
      onChunk: () => {
        if (hit) return
        hit = true
        fs.rmSync(p)
        fs.symlinkSync(elsewhere, p)
      }
    })
    assert.equal(out.status, 'changed')
  })

  test('file deleted while hashing is reported changed, not verified', async () => {
    const dir = freshDir()
    const data = Buffer.alloc(4 * 4096, 5)
    const p = write(dir, 'a', data)
    let hit = false
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(data),
      chunkSize: 4096,
      onChunk: () => { if (!hit) { hit = true; fs.rmSync(p) } }
    })
    assert.equal(out.status, 'changed')
  })

  test('a symlink swapped in between the check and the open is not followed', async () => {
    // Direct check of the open flag through the public option.
    const dir = freshDir()
    const real = write(dir, 'real', 'data')
    fs.symlinkSync(real, path.join(dir, 'link'))
    const { hashFileSha256 } = await import('../src/main/lib/checksum.ts')
    await assert.rejects(hashFileSha256(path.join(dir, 'link'), { noFollow: true }), (e: NodeJS.ErrnoException) => e.code === 'ELOOP')
    assert.equal(await hashFileSha256(real, { noFollow: true }), sha('data'))
  })

  test('verifyPublishedLocal opens with O_NOFOLLOW (call-site wiring)', async () => {
    const p = write(freshDir(), 'a', 'data')
    const spy = mock.method(fs, 'openSync')
    try {
      assert.equal((await verifyPublishedLocal({ path: p, expectedDigest: sha('data') })).status, 'verified')
      const flags = spy.mock.calls.map(c => c.arguments[1] as number)
      assert.equal(flags.length, 1)
      assert.ok((flags[0] & fs.constants.O_NOFOLLOW) !== 0)
    } finally {
      spy.mock.restore()
    }
  })

  test('open failing with ELOOP or ENOENT after a successful lstat is changed, other errors are io-error', async () => {
    const p = write(freshDir(), 'a', 'data')
    for (const [code, expected] of [['ELOOP', 'changed'], ['ENOENT', 'changed'], ['EACCES', 'failed:io-error']] as const) {
      const spy = mock.method(fs, 'openSync', () => { throw Object.assign(new Error(code), { code }) })
      try {
        assert.equal(status(await verifyPublishedLocal({ path: p, expectedDigest: sha('data') })), expected, code)
      } finally {
        spy.mock.restore()
      }
    }
  })

  test('caller signal listeners are removed after success, failure and abort', async () => {
    const dir = freshDir()
    const p = write(dir, 'a', Buffer.alloc(8 * 4096, 1))
    const ac = new AbortController()
    await verifyPublishedLocal({ path: p, expectedDigest: sha(Buffer.alloc(8 * 4096, 1)), signal: ac.signal })
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0)
    await verifyPublishedLocal({ path: path.join(dir, 'nope'), expectedDigest: sha('x'), signal: ac.signal })
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0)
    const ac2 = new AbortController()
    let n = 0
    await verifyPublishedLocal({ path: p, expectedDigest: sha('x'), signal: ac2.signal, chunkSize: 4096, onChunk: () => { if (++n === 2) ac2.abort() } })
    assert.equal(getEventListeners(ac2.signal, 'abort').length, 0)
  })

  test('already-aborted signal returns cancelled and reads nothing', async () => {
    const p = write(freshDir(), 'a', 'x')
    const ac = new AbortController()
    ac.abort()
    let chunks = 0
    const out = await verifyPublishedLocal({ path: p, expectedDigest: sha('x'), signal: ac.signal, onChunk: () => { chunks++ } })
    assert.equal(out.status, 'cancelled')
    assert.equal(chunks, 0)
  })

  test('abort mid-hash stops reading and returns cancelled', async () => {
    const p = write(freshDir(), 'a', Buffer.alloc(64 * 4096, 2))
    const ac = new AbortController()
    let chunks = 0
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(Buffer.alloc(64 * 4096, 2)),
      chunkSize: 4096,
      signal: ac.signal,
      onChunk: () => { chunks++; if (chunks === 2) ac.abort() }
    })
    assert.equal(out.status, 'cancelled')
    assert.ok(chunks < 64, `stopped early, saw ${chunks}`)
  })

  test('invalid chunk size is a failure, not a throw', async () => {
    const p = write(freshDir(), 'a', 'x')
    assert.equal(status(await verifyPublishedLocal({ path: p, expectedDigest: sha('x'), chunkSize: 0 })), 'failed:io-error')
  })

  test('streams in bounded chunks', async () => {
    const data = Buffer.alloc(5 * MIB + 123, 9)
    const p = write(freshDir(), 'big', data)
    const sizes: number[] = []
    let last = 0
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: sha(data),
      chunkSize: MIB,
      onChunk: n => sizes.push(n),
      onProgress: n => { assert.ok(n > last); last = n }
    })
    assert.equal(out.status, 'verified')
    assert.ok(Math.max(...sizes) <= MIB)
    assert.equal(sizes.reduce((a, b) => a + b, 0), data.length)
    assert.equal(last, data.length)
  })

  test('file larger than 2 GiB streams without whole-file reads (sparse)', { timeout: 120_000 }, async () => {
    const dir = freshDir()
    const p = path.join(dir, 'sparse')
    const size = 2 ** 31 + 7
    const fd = fs.openSync(p, 'w')
    fs.ftruncateSync(fd, size)
    fs.closeSync(fd)
    const h = crypto.createHash('sha256')
    const zeros = Buffer.alloc(16 * MIB)
    let left = size
    while (left > 0) { const n = Math.min(left, zeros.length); h.update(zeros.subarray(0, n)); left -= n }
    const expected = h.digest('hex')
    let max = 0
    let total = 0
    const out = await verifyPublishedLocal({
      path: p,
      expectedDigest: expected,
      expectedSize: size,
      chunkSize: 16 * MIB,
      onChunk: n => { max = Math.max(max, n); total += n }
    })
    assert.equal(out.status, 'verified')
    assert.ok(max <= 16 * MIB)
    assert.equal(total, size)
  })
})

// ---------------------------------------------------------------- verifyPublishedRemote

const REMOTE = '/sdcard/Download/out.bin'

interface FakeOpts {
  stats?: Array<RemoteStat | null | Error>
  output?: string | Error | (() => Promise<string>)
}
function fake(opts: FakeOpts): RemoteAdapter & { statCalls: number; hashCalls: number } {
  const stats = opts.stats ?? [{ size: 4, mtimeSec: 100 }, { size: 4, mtimeSec: 100 }]
  const self = {
    statCalls: 0,
    hashCalls: 0,
    async stat(): Promise<RemoteStat | null> {
      const v = stats[Math.min(self.statCalls++, stats.length - 1)]
      if (v instanceof Error) throw v
      return v
    },
    async sha256Output(): Promise<string> {
      self.hashCalls++
      const o = opts.output ?? `${sha('data')}  ${REMOTE}\n`
      if (typeof o === 'function') return o()
      if (o instanceof Error) throw o
      return o
    }
  }
  return self
}

describe('verifyPublishedRemote', () => {
  test('verified: one remote hash, two stats, nothing else', async () => {
    const remote = fake({})
    const out = await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), expectedSize: 4 })
    assert.equal(out.status, 'verified')
    if (out.status === 'verified') assert.deepEqual(out.fingerprint, { size: 4, mtimeMs: 100_000 })
    assert.equal(remote.hashCalls, 1)
    assert.equal(remote.statCalls, 2)
  })

  test('uppercase digest from the phone is normalised and still compared exactly', async () => {
    const remote = fake({ output: `${sha('data').toUpperCase()}  ${REMOTE}\n` })
    assert.equal((await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data') })).status, 'verified')
  })

  test('same-size content difference is a content mismatch with the actual digest', async () => {
    const remote = fake({ output: `${sha('datb')}  ${REMOTE}\n` })
    const out = await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), expectedSize: 4 })
    assert.equal(status(out), 'mismatch:content-mismatch')
    if (out.status === 'mismatch') assert.equal(out.actualDigest, sha('datb'))
  })

  test('expected size mismatch skips the remote hash', async () => {
    const remote = fake({ stats: [{ size: 9, mtimeSec: 1 }] })
    const out = await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), expectedSize: 4 })
    assert.equal(status(out), 'mismatch:size-mismatch')
    assert.equal(remote.hashCalls, 0)
  })

  test('size or mtime moving across the hash is changed', async () => {
    for (const second of [{ size: 5, mtimeSec: 100 }, { size: 4, mtimeSec: 101 }]) {
      const remote = fake({ stats: [{ size: 4, mtimeSec: 100 }, second] })
      assert.equal((await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data') })).status, 'changed')
    }
  })

  test('file vanishing or turning non-regular after the hash is changed, not a pass', async () => {
    for (const second of [null, new Error('Remote path is not a regular file')]) {
      const remote = fake({ stats: [{ size: 4, mtimeSec: 100 }, second] })
      assert.equal((await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data') })).status, 'changed')
    }
  })

  test('missing, non-regular and erroring stat map to distinct failures', async () => {
    assert.equal(status(await verifyPublishedRemote({ remote: fake({ stats: [null] }), remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:missing-destination')
    assert.equal(status(await verifyPublishedRemote({ remote: fake({ stats: [new Error('Remote path is not a regular file')] }), remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:not-regular-file')
    assert.equal(status(await verifyPublishedRemote({ remote: fake({ stats: [new Error('boom')] }), remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:io-error')
    const bad = fake({ stats: [{ size: -1, mtimeSec: 1 }] })
    assert.equal(status(await verifyPublishedRemote({ remote: bad, remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:io-error')
    assert.equal(bad.hashCalls, 0)
  })

  test('unavailable tool, invalid output and wrong-path output are never verified', async () => {
    const cases: Array<[FakeOpts, string]> = [
      [{ output: new RemoteHashUnavailable() }, 'unavailable:remote-tool-missing'],
      [{ output: '' }, 'unavailable:remote-tool-missing'],
      [{ output: 'sha256sum: not found' }, 'unavailable:remote-tool-missing'],
      [{ output: 'garbage' }, 'unavailable:remote-output-invalid'],
      [{ output: `${sha('data')}  /other/path\n` }, 'unavailable:remote-output-invalid'],
      [{ output: `${sha('data')}  ${REMOTE}\n${sha('data')}  ${REMOTE}\n` }, 'unavailable:remote-output-invalid'],
      [{ output: new Error('boom') }, 'failed:io-error']
    ]
    for (const [opts, expected] of cases) {
      const out = await verifyPublishedRemote({ remote: fake(opts), remotePath: REMOTE, expectedDigest: sha('data') })
      assert.equal(status(out), expected)
    }
  })

  test('non-string adapter output is a failure', async () => {
    const remote = fake({ output: (async () => 7) as unknown as () => Promise<string> })
    assert.equal(status(await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:io-error')
  })

  test('invalid digest, size or path never reaches the adapter', async () => {
    const remote = fake({})
    assert.equal(status(await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data').toUpperCase() })), 'failed:invalid-digest')
    assert.equal(status(await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), expectedSize: -1 })), 'failed:invalid-expected-size')
    for (const p of ['relative/path', '', '/a\nb', '/a\rb', '/a\0b', '/a\\b', '/' + 'x'.repeat(4100)]) {
      assert.equal(status(await verifyPublishedRemote({ remote, remotePath: p, expectedDigest: sha('data') })), 'failed:invalid-path')
    }
    assert.equal(remote.statCalls, 0)
    assert.equal(remote.hashCalls, 0)
  })

  test('non-integer or non-finite mtimeSec from the adapter is a failure, never a fingerprint', async () => {
    for (const mtimeSec of [1e308, Infinity, NaN, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER]) {
      const remote = fake({ stats: [{ size: 4, mtimeSec }] })
      assert.equal(status(await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:io-error', String(mtimeSec))
      assert.equal(remote.hashCalls, 0)
    }
    const after = fake({ stats: [{ size: 4, mtimeSec: 1 }, { size: 4, mtimeSec: 1e308 }] })
    assert.equal(status(await verifyPublishedRemote({ remote: after, remotePath: REMOTE, expectedDigest: sha('data') })), 'failed:io-error')
  })

  test('remote listeners are removed after completion', async () => {
    const ac = new AbortController()
    await verifyPublishedRemote({ remote: fake({}), remotePath: REMOTE, expectedDigest: sha('data'), signal: ac.signal })
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0)
  })

  test('pre-aborted signal returns cancelled with no adapter calls', async () => {
    const remote = fake({})
    const ac = new AbortController()
    ac.abort()
    assert.equal((await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), signal: ac.signal })).status, 'cancelled')
    assert.equal(remote.statCalls, 0)
  })

  test('abort while the remote hash hangs returns cancelled promptly and aborts the adapter signal', async () => {
    const ac = new AbortController()
    let adapterSignal: AbortSignal | undefined
    const remote: RemoteAdapter = {
      async stat() { return { size: 4, mtimeSec: 1 } },
      sha256Output(_p, signal) {
        adapterSignal = signal
        return new Promise<string>(() => undefined)
      }
    }
    const pending = verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), signal: ac.signal })
    await new Promise(r => setImmediate(r))
    ac.abort()
    assert.equal((await pending).status, 'cancelled')
    assert.equal(adapterSignal?.aborted, true)
  })

  test('abort while the first stat hangs returns cancelled', async () => {
    const ac = new AbortController()
    const remote: RemoteAdapter = {
      stat: () => new Promise<RemoteStat | null>(() => undefined),
      sha256Output: async () => { throw new Error('unreachable') }
    }
    const pending = verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), signal: ac.signal })
    await new Promise(r => setImmediate(r))
    ac.abort()
    assert.equal((await pending).status, 'cancelled')
  })

  test('through the real adapter: a symlink stat is refused as not-regular-file and no hash runs', async () => {
    const commands: string[] = []
    const remote = createRemoteAdapter(
      { serial: 'ABC123', transport: 'adb' },
      {
        shell: async (_serial, command) => {
          commands.push(command)
          if (command.startsWith('stat ')) return 'symbolic link|4|1\n'
          throw new Error('unexpected command')
        }
      }
    )
    const out = await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data') })
    assert.equal(status(out), 'failed:not-regular-file')
    assert.equal(commands.length, 1)
  })

  test('through the real adapter: verified path issues only stat, hash, stat', async () => {
    const commands: string[] = []
    const remote = createRemoteAdapter(
      { serial: 'ABC123', transport: 'adb' },
      {
        shell: async (_serial, command) => {
          commands.push(command.split(' ')[0])
          return command.startsWith('stat ') ? 'regular file|4|100\n' : `${sha('data')}  ${REMOTE}\n`
        }
      }
    )
    const out = await verifyPublishedRemote({ remote, remotePath: REMOTE, expectedDigest: sha('data'), expectedSize: 4 })
    assert.equal(out.status, 'verified')
    assert.deepEqual(commands, ['stat', 'sha256sum', 'stat'])
  })
})
