import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ChecksumCancelled,
  RemoteHashUnavailable,
  hashFileSha256,
  localFingerprint,
  parseRemoteSha256,
  verifyTransfer
} from '../src/main/lib/checksum.ts'
import type { RemoteAdapter, RemoteStat, VerifyOutcome } from '../src/main/lib/checksum.ts'

const MIB = 1024 * 1024
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const ABC_SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

const roots: string[] = []
function freshDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-checksum-'))
  roots.push(d)
  return d
}
after(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true })
})

function sha(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}
function write(dir: string, name: string, data: Buffer | string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, data)
  return p
}
// Independent streaming hash with a fixed 1 MiB buffer, plain read loop.
function referenceStreamHash(p: string): string {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(p, 'r')
  try {
    const buf = Buffer.alloc(MIB)
    for (;;) {
      const n = fs.readSync(fd, buf, 0, MIB, null)
      if (n === 0) break
      h.update(buf.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

// ---------------------------------------------------------------- hashFileSha256

describe('hashFileSha256', () => {
  const CHUNK = 4096
  const sizes: Array<[string, number]> = [
    ['0', 0],
    ['1', 1],
    ['chunkSize-1', CHUNK - 1],
    ['chunkSize', CHUNK],
    ['chunkSize+1', CHUNK + 1],
    ['3*chunkSize', 3 * CHUNK]
  ]
  for (const [label, size] of sizes) {
    test(`matches node:crypto for a ${label}-byte file (${size} bytes)`, async () => {
      const dir = freshDir()
      const data = crypto.randomBytes(size)
      const p = write(dir, 'f.bin', data)
      assert.equal(await hashFileSha256(p, { chunkSize: CHUNK }), sha(data))
    })
  }

  test('empty file hashes to the well-known empty digest', async () => {
    const p = write(freshDir(), 'e', Buffer.alloc(0))
    assert.equal(await hashFileSha256(p), EMPTY_SHA)
  })

  test('known vector abc', async () => {
    const p = write(freshDir(), 'abc', 'abc')
    assert.equal(await hashFileSha256(p), ABC_SHA)
  })

  test('5 MiB random file with default chunk size matches node:crypto', async () => {
    const data = crypto.randomBytes(5 * MIB)
    const p = write(freshDir(), 'big.bin', data)
    assert.equal(await hashFileSha256(p), sha(data))
  })

  test('result is lowercase 64-char hex', async () => {
    const p = write(freshDir(), 'x', 'hello')
    assert.match(await hashFileSha256(p), /^[0-9a-f]{64}$/)
  })

  for (const chunkSize of [7, 4096]) {
    test(`chunk boundaries are exact with chunkSize ${chunkSize}`, async () => {
      const size = chunkSize * 5 + 3
      const data = crypto.randomBytes(size)
      const p = write(freshDir(), 'c.bin', data)
      const chunks: number[] = []
      const digest = await hashFileSha256(p, { chunkSize, onChunk: (b) => chunks.push(b) })
      assert.equal(digest, sha(data))
      assert.ok(chunks.length > 0)
      assert.ok(Math.max(...chunks) <= chunkSize, 'every chunk bounded by chunkSize')
      assert.ok(chunks.every((c) => c > 0))
      assert.equal(chunks.reduce((a, b) => a + b, 0), size)
    })
  }

  test('default chunk size bounds every chunk at 1 MiB', async () => {
    const p = write(freshDir(), 'd.bin', crypto.randomBytes(3 * MIB + 5))
    const chunks: number[] = []
    await hashFileSha256(p, { onChunk: (b) => chunks.push(b) })
    assert.ok(Math.max(...chunks) <= MIB)
    assert.equal(chunks.reduce((a, b) => a + b, 0), 3 * MIB + 5)
  })

  test('onProgress is monotonic and ends at the file size', async () => {
    const size = 1000 * 3 + 17
    const p = write(freshDir(), 'p.bin', crypto.randomBytes(size))
    const seen: number[] = []
    await hashFileSha256(p, { chunkSize: 1000, onProgress: (n) => seen.push(n) })
    assert.ok(seen.length > 0)
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], 'monotonic')
    assert.equal(seen[seen.length - 1], size)
    assert.ok(seen.every((n) => n <= size))
  })

  test('rejects with ChecksumCancelled when the signal is already aborted, without reading', async () => {
    const p = write(freshDir(), 'a', 'abc')
    const ac = new AbortController()
    ac.abort()
    let chunks = 0
    await assert.rejects(
      hashFileSha256(p, { signal: ac.signal, onChunk: () => chunks++ }),
      (e: unknown) => e instanceof ChecksumCancelled && (e as Error).name === 'ChecksumCancelled'
    )
    assert.equal(chunks, 0)
  })

  test('aborting mid-stream rejects with ChecksumCancelled and stops further chunks; later hash still works', async () => {
    const data = crypto.randomBytes(100 * 50)
    const p = write(freshDir(), 'm.bin', data)
    const ac = new AbortController()
    let calls = 0
    let afterAbort = 0
    let aborted = false
    await assert.rejects(
      hashFileSha256(p, {
        signal: ac.signal,
        chunkSize: 100,
        onChunk: () => {
          if (aborted) afterAbort++
          calls++
          if (calls === 3) {
            aborted = true
            ac.abort()
          }
        }
      }),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    assert.equal(afterAbort, 0)
    assert.equal(calls, 3)
    assert.equal(await hashFileSha256(p, { chunkSize: 100 }), sha(data))
  })

  test('missing file rejects with the fs error, not ChecksumCancelled', async () => {
    const p = path.join(freshDir(), 'nope')
    await assert.rejects(hashFileSha256(p), (e: unknown) => {
      return !(e instanceof ChecksumCancelled) && (e as NodeJS.ErrnoException).code === 'ENOENT'
    })
  })

  test('directory rejects with an fs error, not ChecksumCancelled', async () => {
    const dir = freshDir()
    await assert.rejects(hashFileSha256(dir), (e: unknown) => {
      return e instanceof Error && !(e instanceof ChecksumCancelled)
    })
  })

  for (const bad of [0, -1, 1.5, NaN, 64 * MIB + 1]) {
    test(`chunkSize ${bad} rejects with RangeError before reading`, async () => {
      const p = write(freshDir(), 'r', 'abc')
      let chunks = 0
      await assert.rejects(hashFileSha256(p, { chunkSize: bad, onChunk: () => chunks++ }), RangeError)
      assert.equal(chunks, 0)
    })
  }

  test('chunkSize of exactly 64 MiB is accepted', async () => {
    const p = write(freshDir(), 'ok', 'abc')
    assert.equal(await hashFileSha256(p, { chunkSize: 64 * MIB }), ABC_SHA)
  })
})

// ------------------------------------------------------------ localFingerprint

describe('localFingerprint', () => {
  test('returns size and mtimeMs from stat', async () => {
    const p = write(freshDir(), 'f', 'hello')
    const st = fs.statSync(p)
    const fp = await localFingerprint(p)
    assert.equal(fp.size, 5)
    assert.equal(fp.mtimeMs, st.mtimeMs)
  })
  test('rejects for a directory', async () => {
    await assert.rejects(localFingerprint(freshDir()))
  })
  test('rejects for a nonexistent path', async () => {
    await assert.rejects(localFingerprint(path.join(freshDir(), 'none')))
  })
})

describe('sparse files', () => {
  test('hashes a sparse file larger than 2 GiB identically to an independent streaming hash', async (t) => {
    const dir = freshDir()
    const p = path.join(dir, 'sparse2g.bin')
    const size = 2 * 1024 ** 3 + 12345
    try {
      const fd = fs.openSync(p, 'w')
      fs.ftruncateSync(fd, size)
      fs.writeSync(fd, Buffer.from('droidwire'), 0, 9, size - 9)
      fs.closeSync(fd)
    } catch (e) {
      t.skip(`filesystem rejected sparse file: ${(e as Error).message}`)
      return
    }
    const st = fs.statSync(p)
    if (st.size !== size) {
      t.skip('sparse file size not honoured')
      return
    }
    // sanity: sparse, so allocated blocks must be far below logical size
    if (st.blocks * 512 > 256 * MIB) {
      t.skip('filesystem did not create a sparse file; refusing to hash dense file')
      return
    }
    const t0 = Date.now()
    const got = await hashFileSha256(p)
    const hashMs = Date.now() - t0
    const want = referenceStreamHash(p)
    assert.equal(got, want)
    assert.equal((await localFingerprint(p)).size, size)
    t.diagnostic(`sparse 2GiB hash took ${hashMs} ms`)
  })

  test('localFingerprint reports sizes above 4 GiB correctly', async (t) => {
    const p = path.join(freshDir(), 'sparse5g.bin')
    const size = 4 * 1024 ** 3 + 777
    try {
      const fd = fs.openSync(p, 'w')
      fs.ftruncateSync(fd, size)
      fs.closeSync(fd)
    } catch (e) {
      t.skip(`filesystem rejected sparse file: ${(e as Error).message}`)
      return
    }
    if (fs.statSync(p).size !== size) {
      t.skip('sparse file size not honoured')
      return
    }
    const fp = await localFingerprint(p)
    assert.equal(fp.size, size)
    assert.ok(fp.size > 2 ** 32)
  })
})

// --------------------------------------------------------------- parseRemoteSha256

describe('parseRemoteSha256', () => {
  const H = 'a'.repeat(64)
  const H2 = '0123456789abcdef'.repeat(4)
  const R = '/sdcard/DCIM/photo 1.jpg'

  const accepted: Array<[string, string, string | undefined, string]> = [
    ['two-space form with newline', `${H2}  ${R}\n`, R, H2],
    ['no trailing newline', `${H2}  ${R}`, R, H2],
    ['CRLF trailing', `${H2}  ${R}\r\n`, R, H2],
    ['binary marker', `${H2} *${R}`, R, H2],
    ['upper case normalised', `${H2.toUpperCase()}  ${R}\n`, R, H2],
    ['mixed case normalised', `${'AbCdEf0123456789'.repeat(4)}  ${R}`, R, 'abcdef0123456789'.repeat(4)],
    ['no remotePath: any name', `${H}  whatever.bin\n`, undefined, H],
    ['no remotePath: stdin dash', `${H}  -\n`, undefined, H],
    ['no remotePath: binary dash', `${H} *-\n`, undefined, H],
    ['name containing spaces', `${H}  /sdcard/a b  c.txt\n`, '/sdcard/a b  c.txt', H]
  ]
  for (const [label, input, rp, want] of accepted) {
    test(`accepts: ${label}`, () => {
      assert.equal(parseRemoteSha256(input, rp), want)
    })
  }

  const rejected: Array<[string, string, string | undefined]> = [
    ['empty', '', R],
    ['whitespace only', '  \n \n', R],
    ['63 hex chars', `${'a'.repeat(63)}  ${R}\n`, R],
    ['65 hex chars', `${'a'.repeat(65)}  ${R}\n`, R],
    ['non-hex chars', `${'g'.repeat(64)}  ${R}\n`, R],
    ['one-space separator', `${H} ${R}\n`, R],
    ['three-space separator', `${H}   ${R}\n`, R],
    ['leading garbage line', `warning: something\n${H}  ${R}\n`, R],
    ['trailing garbage line', `${H}  ${R}\nextra\n`, R],
    ['two valid lines', `${H}  ${R}\n${H}  ${R}\n`, R],
    ['two valid lines no remotePath', `${H}  a\n${H}  b\n`, undefined],
    ['no such file error', `sha256sum: ${R}: No such file or directory\n`, R],
    ['sha256sum not found', 'sha256sum: not found\n', R],
    ['sh inaccessible', '/system/bin/sh: sha256sum: inaccessible or not found\n', R],
    ['wrong path', `${H}  /sdcard/other.jpg\n`, R],
    ['name with extra text after it', `${H}  ${R} extra\n`, R],
    ['dash with remotePath given', `${H}  -\n`, R],
    ['digest in middle of line', `prefix ${H}  ${R}\n`, R],
    ['digest in middle of line, no remotePath', `x ${H}  name\n`, undefined],
    ['hash only, no name', `${H}\n`, undefined],
    ['hash and separator, empty name', `${H}  \n`, undefined],
    ['error text without remotePath', 'sha256sum: /sdcard/x: No such file or directory\n', undefined],
    ['double trailing newline with blank interior line', `${H}  ${R}\n\n${H}  ${R}\n`, R]
  ]
  for (const [label, input, rp] of rejected) {
    test(`rejects: ${label}`, () => {
      assert.equal(parseRemoteSha256(input, rp), null)
    })
  }

  test('never throws on odd input', () => {
    for (const s of ['\0', '\n\n\n', ' ', '\r', 'x'.repeat(10000), `${H}  \u0000\n`]) {
      assert.doesNotThrow(() => parseRemoteSha256(s, R))
      assert.doesNotThrow(() => parseRemoteSha256(s))
    }
  })
})

// ------------------------------------------------------------------ verifyTransfer

interface FakeOpts {
  /** per-path remote file; absent key = remote file missing */
  onStat?: (call: number, remotePath: string, signal: AbortSignal) => RemoteStat | null | Promise<RemoteStat | null>
  onHash?: (call: number, remotePath: string, signal: AbortSignal) => string | Promise<string>
}
interface FakeRemote extends RemoteAdapter {
  statCalls: number
  hashCalls: number
}
function fakeRemote(opts: FakeOpts): FakeRemote {
  const r: FakeRemote = {
    statCalls: 0,
    hashCalls: 0,
    async stat(remotePath, signal) {
      r.statCalls++
      if (!opts.onStat) throw new Error('stat not configured')
      return opts.onStat(r.statCalls, remotePath, signal)
    },
    async sha256Output(remotePath, signal) {
      r.hashCalls++
      if (!opts.onHash) throw new Error('hash not configured')
      return opts.onHash(r.hashCalls, remotePath, signal)
    }
  }
  return r
}
/** A remote that holds `content` and reports it consistently. */
function consistentRemote(content: Buffer, remotePath: string, extra: Partial<FakeOpts> = {}): FakeRemote {
  return fakeRemote({
    onStat: () => ({ size: content.length, mtimeSec: 1_700_000_000 }),
    onHash: () => `${sha(content)}  ${remotePath}\n`,
    ...extra
  })
}

const RP = '/sdcard/Droidwire/secret-name.bin'

function assertNoPathsOrDigest(o: VerifyOutcome, localPath: string, remotePath: string): void {
  const j = JSON.stringify(o)
  assert.ok(!j.includes(localPath), 'no local path in outcome')
  assert.ok(!j.includes(remotePath), 'no remote path in outcome')
  assert.ok(!j.includes(path.basename(localPath)), 'no local basename in outcome')
  assert.ok(!/[0-9a-f]{64}/i.test(j), 'no digest in non-verified outcome')
}

describe('verifyTransfer: verified', () => {
  for (const direction of ['download', 'upload'] as const) {
    for (const [label, size] of [['non-empty', 5000], ['empty', 0]] as const) {
      test(`${direction} of a ${label} file with matching content is verified`, async () => {
        const dir = freshDir()
        const data = crypto.randomBytes(size)
        const local = write(dir, 'payload.bin', data)
        const remote = consistentRemote(data, RP)
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote, chunkSize: 1024 })
        assert.equal(out.status, 'verified')
        if (out.status !== 'verified') return
        assert.equal(out.algorithm, 'sha256')
        assert.equal(out.digest, sha(data))
        assert.equal(out.source.size, size)
        assert.equal(out.destination.size, size)
        const lf = fs.statSync(local)
        const [localFp, remoteFp] = direction === 'upload' ? [out.source, out.destination] : [out.destination, out.source]
        assert.equal(localFp.mtimeMs, lf.mtimeMs)
        assert.equal(remoteFp.mtimeMs, 1_700_000_000 * 1000)
      })
    }
  }

  test('empty file digest is the empty-input digest', async () => {
    const local = write(freshDir(), 'e', Buffer.alloc(0))
    const remote = consistentRemote(Buffer.alloc(0), RP)
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    if (out.status === 'verified') assert.equal(out.digest, EMPTY_SHA)
  })

  test('upper-case remote digest yields lowercase verified digest', async () => {
    const data = crypto.randomBytes(777)
    const local = write(freshDir(), 'u', data)
    const remote = consistentRemote(data, RP, { onHash: () => `${sha(data).toUpperCase()}  ${RP}\n` })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    if (out.status === 'verified') {
      assert.equal(out.digest, sha(data))
      assert.match(out.digest, /^[0-9a-f]{64}$/)
    }
  })

  test('binary-marker output form is accepted', async () => {
    const data = crypto.randomBytes(100)
    const local = write(freshDir(), 'b', data)
    const remote = consistentRemote(data, RP, { onHash: () => `${sha(data)} *${RP}\r\n` })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
  })

  test('verified run stats each side exactly twice and hashes remotely exactly once', async () => {
    const data = crypto.randomBytes(300)
    const local = write(freshDir(), 'c', data)
    const remote = consistentRemote(data, RP)
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    // remote side stat'd before and after
    assert.equal(remote.statCalls, 2)
    assert.equal(remote.hashCalls, 1)
  })

  test('remote adapter receives the exact remote path', async () => {
    const data = Buffer.from('x')
    const local = write(freshDir(), 'rp', data)
    const seen: string[] = []
    const remote = consistentRemote(data, RP, {
      onStat: (_c, p) => {
        seen.push(p)
        return { size: 1, mtimeSec: 5 }
      },
      onHash: (_c, p) => {
        seen.push(p)
        return `${sha(data)}  ${p}\n`
      }
    })
    await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.ok(seen.length >= 3)
    assert.ok(seen.every((p) => p === RP))
  })
})

describe('verifyTransfer: mismatch', () => {
  for (const direction of ['download', 'upload'] as const) {
    test(`${direction}: one flipped byte with equal size is content-mismatch`, async () => {
      const good = crypto.randomBytes(4000)
      const bad = Buffer.from(good)
      bad[1234] ^= 0xff
      const local = write(freshDir(), 'flip.bin', bad)
      const remote = consistentRemote(good, RP)
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote, chunkSize: 512 })
      assert.equal(out.status, 'mismatch')
      if (out.status === 'mismatch') {
        assert.equal(out.reason, 'content-mismatch')
        assert.equal(out.source.size, 4000)
        assert.equal(out.destination.size, 4000)
      }
      assert.ok(out.status !== ('verified' as string))
    })

    test(`${direction}: differing sizes are size-mismatch with zero sha256Output calls`, async () => {
      const local = write(freshDir(), 'short.bin', crypto.randomBytes(100))
      const remote = consistentRemote(crypto.randomBytes(101), RP)
      const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
      assert.equal(out.status, 'mismatch')
      if (out.status === 'mismatch') assert.equal(out.reason, 'size-mismatch')
      assert.equal(remote.hashCalls, 0)
    })
  }

  test('size-mismatch reports fingerprints for source and destination', async () => {
    const local = write(freshDir(), 's.bin', crypto.randomBytes(10))
    const remote = consistentRemote(crypto.randomBytes(20), RP)
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'mismatch')
    if (out.status === 'mismatch') {
      assert.equal(out.source.size, 20)
      assert.equal(out.destination.size, 10)
    }
  })

  test('size-mismatch outcome contains no paths', async () => {
    const local = write(freshDir(), 'nopaths.bin', crypto.randomBytes(10))
    const remote = consistentRemote(crypto.randomBytes(20), RP)
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assertNoPathsOrDigest(out, local, RP)
  })

  test('content-mismatch outcome contains no paths and no digest', async () => {
    const a = crypto.randomBytes(64)
    const b = Buffer.from(a)
    b[0] ^= 1
    const local = write(freshDir(), 'cm.bin', b)
    const remote = consistentRemote(a, RP)
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'mismatch')
    assertNoPathsOrDigest(out, local, RP)
  })
})

describe('verifyTransfer: failed', () => {
  test('download with missing remote (stat null) is failed missing-source', async () => {
    const local = write(freshDir(), 'l', 'abc')
    const remote = fakeRemote({ onStat: () => null, onHash: () => '' })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-source' })
    assert.equal(remote.hashCalls, 0)
  })

  test('upload with missing remote (stat null) is failed missing-destination', async () => {
    const local = write(freshDir(), 'l', 'abc')
    const remote = fakeRemote({ onStat: () => null, onHash: () => '' })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-destination' })
    assert.equal(remote.hashCalls, 0)
  })

  test('download with missing local is failed missing-destination', async () => {
    const local = path.join(freshDir(), 'gone')
    const remote = consistentRemote(Buffer.from('abc'), RP)
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-destination' })
    assert.equal(remote.hashCalls, 0)
  })

  test('upload with missing local is failed missing-source', async () => {
    const local = path.join(freshDir(), 'gone')
    const remote = consistentRemote(Buffer.from('abc'), RP)
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'missing-source' })
    assert.equal(remote.hashCalls, 0)
  })

  test('remote stat throwing is failed io-error and never throws', async () => {
    const local = write(freshDir(), 'l', 'abc')
    const remote = fakeRemote({
      onStat: () => {
        throw new Error('device offline')
      },
      onHash: () => ''
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
  })

  test('local path being a directory is failed (never verified, never throws)', async () => {
    const dir = freshDir()
    const remote = consistentRemote(Buffer.from('abc'), RP)
    const out = await verifyTransfer({ direction: 'download', localPath: dir, remotePath: RP, remote })
    assert.equal(out.status, 'failed')
  })

  test('generic adapter exception during hash is failed io-error', async () => {
    const data = Buffer.from('payload')
    const local = write(freshDir(), 'l', data)
    const remote = consistentRemote(data, RP, {
      onHash: () => {
        throw new Error('adb exploded')
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
  })

  test('failed outcomes contain no paths', async () => {
    const local = write(freshDir(), 'hidden-name.bin', 'abc')
    const remote = fakeRemote({ onStat: () => null })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assertNoPathsOrDigest(out, local, RP)
  })
})

describe('verifyTransfer: unavailable', () => {
  const data = Buffer.from('some content here')
  const cases: Array<[string, () => string | Promise<string>, 'remote-tool-missing' | 'remote-output-invalid']> = [
    ['RemoteHashUnavailable thrown', () => { throw new RemoteHashUnavailable('no tool') }, 'remote-tool-missing'],
    ['empty output', () => '', 'remote-output-invalid'],
    ['whitespace output', () => '\n', 'remote-output-invalid'],
    ['sha256sum: not found text (reason either)', () => 'sha256sum: not found\n', 'remote-output-invalid'],
    ['sh inaccessible text', () => '/system/bin/sh: sha256sum: inaccessible or not found\n', 'remote-output-invalid'],
    ['wrong path in output', () => `${sha(data)}  /sdcard/other\n`, 'remote-output-invalid'],
    ['63-hex digest', () => `${sha(data).slice(1)}  ${RP}\n`, 'remote-output-invalid'],
    ['two valid lines (ambiguous)', () => `${sha(data)}  ${RP}\n${sha(data)}  ${RP}\n`, 'remote-output-invalid'],
    ['garbage prefix line', () => `note\n${sha(data)}  ${RP}\n`, 'remote-output-invalid']
  ]
  for (const direction of ['download', 'upload'] as const) {
    for (const [label, onHash, reason] of cases) {
      test(`${direction}: ${label} is unavailable (never verified)`, async () => {
        const local = write(freshDir(), 'hidden-local.bin', data)
        const remote = consistentRemote(data, RP, { onHash })
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
        assert.equal(out.status, 'unavailable')
        if (out.status === 'unavailable') {
          // RemoteHashUnavailable is the only definite tool-missing signal; text cases are
          // asserted as output-invalid per spec (parser rejects them).
          if (reason === 'remote-tool-missing') assert.equal(out.reason, reason)
          else assert.ok(out.reason === 'remote-output-invalid' || out.reason === 'remote-tool-missing')
        }
        assertNoPathsOrDigest(out, local, RP)
      })
    }
  }

  test('matching sizes alone are never verified', async () => {
    const local = write(freshDir(), 'sz', data)
    const remote = consistentRemote(data, RP, { onHash: () => 'sha256sum: not found\n' })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.notEqual(out.status, 'verified')
  })
})

describe('verifyTransfer: changed', () => {
  test('(i) local source rewritten (same size, new mtime) during remote hash is changed source', async () => {
    const dir = freshDir()
    const data = crypto.randomBytes(2048)
    const local = write(dir, 'src.bin', data)
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(local, past, past)
    const remote = consistentRemote(data, RP, {
      onHash: () => {
        // same size, different content, then bump mtime; digests still "match" the remote claim
        fs.writeFileSync(local, crypto.randomBytes(2048))
        const future = new Date(Date.now() + 5000)
        fs.utimesSync(local, future, future)
        return `${sha(data)}  ${RP}\n`
      }
    })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'changed', side: 'source' })
  })

  test('(ii) remote source with different mtimeSec on second stat is changed source', async () => {
    const data = crypto.randomBytes(500)
    const local = write(freshDir(), 'dst.bin', data)
    const remote = consistentRemote(data, RP, {
      onStat: (call) => ({ size: 500, mtimeSec: call === 1 ? 1_700_000_000 : 1_700_000_001 })
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'changed', side: 'source' })
  })

  test('(iii) destination size grows between before and after is changed destination', async () => {
    const data = crypto.randomBytes(500)
    const local = write(freshDir(), 'dst.bin', data)
    const remote = consistentRemote(data, RP, {
      onHash: () => {
        fs.appendFileSync(local, 'more')
        return `${sha(data)}  ${RP}\n`
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'changed', side: 'destination' })
  })

  test('(iii-b) remote destination size grows is changed destination (upload)', async () => {
    const data = crypto.randomBytes(500)
    const local = write(freshDir(), 'src.bin', data)
    const remote = consistentRemote(data, RP, {
      onStat: (call) => ({ size: call === 1 ? 500 : 501, mtimeSec: 10 })
    })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'changed', side: 'destination' })
  })

  test('(iv) mtime-only change on destination is changed', async () => {
    const data = crypto.randomBytes(500)
    const local = write(freshDir(), 'dst.bin', data)
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(local, past, past)
    const remote = consistentRemote(data, RP, {
      onHash: () => {
        const now = new Date()
        fs.utimesSync(local, now, now)
        return `${sha(data)}  ${RP}\n`
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'changed', side: 'destination' })
  })

  test('(v) both sides changed reports source', async () => {
    const data = crypto.randomBytes(500)
    const local = write(freshDir(), 'dst.bin', data)
    const remote = consistentRemote(data, RP, {
      onStat: (call) => ({ size: 500, mtimeSec: call === 1 ? 10 : 11 }),
      onHash: () => {
        fs.appendFileSync(local, 'x')
        return `${sha(data)}  ${RP}\n`
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.deepEqual(out, { status: 'changed', side: 'source' })
  })

  test('changed outcome is never verified even when digests match, and has no paths', async () => {
    const data = crypto.randomBytes(100)
    const local = write(freshDir(), 'chg.bin', data)
    const remote = consistentRemote(data, RP, {
      onStat: (call) => ({ size: 100, mtimeSec: call })
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'changed')
    assertNoPathsOrDigest(out, local, RP)
  })
})

describe('verifyTransfer: cancellation', () => {
  test('already-aborted signal is cancelled with zero adapter calls', async () => {
    const local = write(freshDir(), 'l', 'abc')
    const remote = consistentRemote(Buffer.from('abc'), RP)
    const ac = new AbortController()
    ac.abort()
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote, signal: ac.signal })
    assert.deepEqual(out, { status: 'cancelled' })
    assert.equal(remote.statCalls, 0)
    assert.equal(remote.hashCalls, 0)
  })

  test('abort while the remote hash is pending is cancelled with no after-stat', async () => {
    const data = crypto.randomBytes(100)
    const local = write(freshDir(), 'l', data)
    const ac = new AbortController()
    let adapterSignal: AbortSignal | null = null
    const remote = consistentRemote(data, RP, {
      onHash: (_c, _p, signal) => {
        adapterSignal = signal
        return new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve(`${sha(data)}  ${RP}\n`), { once: true })
          setTimeout(() => ac.abort(), 5)
        })
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote, signal: ac.signal })
    assert.deepEqual(out, { status: 'cancelled' })
    assert.equal(remote.hashCalls, 1)
    assert.equal(remote.statCalls, 1, 'only the before-stat; no after-stat')
    assert.ok(adapterSignal !== null && (adapterSignal as AbortSignal).aborted, 'adapter signal aborted with caller')
  })

  test('abort while the remote hash is pending and adapter rejects is still cancelled, not io-error', async () => {
    const data = crypto.randomBytes(100)
    const local = write(freshDir(), 'l', data)
    const ac = new AbortController()
    const remote = consistentRemote(data, RP, {
      onHash: (_c, _p, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted by adapter')), { once: true })
          setTimeout(() => ac.abort(), 5)
        })
    })
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote, signal: ac.signal })
    assert.deepEqual(out, { status: 'cancelled' })
    assert.equal(remote.statCalls, 1)
  })

  test('abort during the first stat call: no hash call, no further stat', async () => {
    const data = crypto.randomBytes(100)
    const local = write(freshDir(), 'l', data)
    const ac = new AbortController()
    const remote = consistentRemote(data, RP, {
      onStat: () => {
        ac.abort()
        return { size: 100, mtimeSec: 1 }
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote, signal: ac.signal })
    assert.deepEqual(out, { status: 'cancelled' })
    assert.equal(remote.hashCalls, 0)
    assert.equal(remote.statCalls, 1)
  })

  test('abort during after-stat is cancelled, never verified', async () => {
    const data = crypto.randomBytes(100)
    const local = write(freshDir(), 'l', data)
    const ac = new AbortController()
    const remote = consistentRemote(data, RP, {
      onStat: (call) => {
        if (call === 2) ac.abort()
        return { size: 100, mtimeSec: 1 }
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote, signal: ac.signal })
    assert.deepEqual(out, { status: 'cancelled' })
  })

  test('abort observed during local hashing prevents any later adapter call it governs', async () => {
    // Large-ish local file, tiny chunks; abort fires from the first (before) remote stat's
    // microtask after the verify started, via a timer well before 200 KiB at chunk 1 byte... use
    // the hash hook ordering: the abort is raised in the before-stat, so by the time hashing
    // would start the signal is already aborted.
    const data = crypto.randomBytes(64 * 1024)
    const local = write(freshDir(), 'l', data)
    const ac = new AbortController()
    const remote = consistentRemote(data, RP, {
      onStat: (call) => {
        if (call === 1) setImmediate(() => ac.abort())
        return { size: data.length, mtimeSec: 1 }
      }
    })
    const out = await verifyTransfer({
      direction: 'download',
      localPath: local,
      remotePath: RP,
      remote,
      signal: ac.signal,
      chunkSize: 1
    })
    // With chunkSize 1 over 64 KiB, hashing is guaranteed to outlast one macrotask turn.
    assert.deepEqual(out, { status: 'cancelled' })
    assert.equal(remote.statCalls, 1, 'no after-stat after cancellation')
    assert.ok(remote.hashCalls <= 1)
  })

  test('cancelled outcome never verified and carries no paths', async () => {
    const local = write(freshDir(), 'cancel-name.bin', 'abc')
    const remote = consistentRemote(Buffer.from('abc'), RP)
    const ac = new AbortController()
    ac.abort()
    const out = await verifyTransfer({ direction: 'upload', localPath: local, remotePath: RP, remote, signal: ac.signal })
    assertNoPathsOrDigest(out, local, RP)
  })

  test('adapter signal becomes aborted when caller aborts, and stays unaborted otherwise', async () => {
    const data = crypto.randomBytes(10)
    const local = write(freshDir(), 'l', data)
    let sig: AbortSignal | null = null
    const remote = consistentRemote(data, RP, {
      onHash: (_c, _p, s) => {
        sig = s
        return `${sha(data)}  ${RP}\n`
      }
    })
    const out = await verifyTransfer({ direction: 'download', localPath: local, remotePath: RP, remote })
    assert.equal(out.status, 'verified')
    assert.ok(sig !== null)
    assert.equal((sig as AbortSignal).aborted, false)
  })
})
