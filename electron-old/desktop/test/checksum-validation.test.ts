import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChecksumCancelled, hashFileSha256, verifyTransfer } from '../src/main/lib/checksum.ts'
import type { RemoteAdapter, RemoteStat } from '../src/main/lib/checksum.ts'

// Wave 7 red tests: remote.stat runtime validation inside verifyTransfer (spec A) and cancellation raised from inside
// hashFileSha256 callbacks (spec B). All remote behaviour is an in-test fake; files live in os.tmpdir() mkdtemp dirs.

const RP = '/sdcard/Droidwire/validation.bin'

const roots: string[] = []
function freshDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-checksum-validation-'))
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

type StatResult = RemoteStat | null | unknown
interface FakeRemote extends RemoteAdapter {
  statCalls: number
  hashCalls: number
}
/** Fake remote: statFor(call) returns whatever the adapter "reports" (deliberately untyped to model a malformed adapter). */
function fakeRemote(statFor: (call: number) => StatResult, content: Buffer): FakeRemote {
  const r: FakeRemote = {
    statCalls: 0,
    hashCalls: 0,
    async stat() {
      r.statCalls++
      return statFor(r.statCalls) as RemoteStat | null
    },
    async sha256Output() {
      r.hashCalls++
      return `${sha(content)}  ${RP}\n`
    }
  }
  return r
}

const DATA = crypto.randomBytes(64)
const GOOD_MTIME = 1_700_000_000

// ------------------------------------------------------------------ spec A

const invalidSize: Array<[string, unknown]> = [
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['NaN', NaN],
  ['negative', -1],
  ['fractional 1.5', 1.5],
  ['beyond MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
  ['numeric string equal to local size', String(DATA.length)],
  ['null', null],
  ['undefined', undefined],
  ['bigint equal to local size', BigInt(DATA.length)]
]
const invalidMtime: Array<[string, unknown]> = [
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['NaN', NaN],
  ['string', '1700000000'],
  ['null', null],
  ['undefined', undefined],
  ['bigint', 1_700_000_000n]
]

interface BadCase {
  label: string
  make: () => unknown
}
const badStats: BadCase[] = [
  ...invalidSize.map(([l, v]): BadCase => ({ label: `size ${l}`, make: () => ({ size: v, mtimeSec: GOOD_MTIME }) })),
  ...invalidMtime.map(([l, v]): BadCase => ({ label: `mtimeSec ${l}`, make: () => ({ size: DATA.length, mtimeSec: v }) })),
  { label: 'non-object result: number', make: () => 42 },
  { label: 'non-object result: string', make: () => 'size=64' },
  { label: 'missing size', make: () => ({ mtimeSec: GOOD_MTIME }) },
  { label: 'missing mtimeSec', make: () => ({ size: DATA.length }) },
  { label: 'empty object', make: () => ({}) }
]

describe('verifyTransfer: remote.stat runtime validation', () => {
  for (const direction of ['download', 'upload'] as const) {
    for (const bad of badStats) {
      test(`${direction}: invalid on first stat call (${bad.label}) is failed io-error, no remote hash`, async () => {
        const local = write(freshDir(), 'v.bin', DATA)
        const remote = fakeRemote(() => bad.make(), DATA)
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
        assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
        assert.equal(remote.hashCalls, 0, 'sha256Output must not be called after a malformed first stat')
      })

      test(`${direction}: invalid only on second stat call (${bad.label}) is failed io-error, never verified`, async () => {
        const local = write(freshDir(), 'v.bin', DATA)
        const remote = fakeRemote(
          (call) => (call === 1 ? { size: DATA.length, mtimeSec: GOOD_MTIME } : bad.make()),
          DATA
        )
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
        assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
      })
    }

    for (const [label, v] of [['Infinity', Infinity], ['-Infinity', -Infinity], ['NaN', NaN]] as const) {
      test(`${direction}: mtimeSec ${label} on both stats never verifies`, async () => {
        const local = write(freshDir(), 'v.bin', DATA)
        const remote = fakeRemote(() => ({ size: DATA.length, mtimeSec: v }), DATA)
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
        assert.notEqual(out.status, 'verified')
        assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
        assert.equal(remote.hashCalls, 0)
      })
    }

    for (const [label, v] of [['Infinity', Infinity], ['-1', -1], ['1.5', 1.5], ['2**53', 2 ** 53]] as const) {
      test(`${direction}: invalid size ${label} on both stats never verifies`, async () => {
        const local = write(freshDir(), 'v.bin', DATA)
        const remote = fakeRemote(() => ({ size: v, mtimeSec: GOOD_MTIME }), DATA)
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
        assert.notEqual(out.status, 'verified')
        assert.deepEqual(out, { status: 'failed', reason: 'io-error' })
        assert.equal(remote.hashCalls, 0)
      })
    }
  }
})

describe('verifyTransfer: valid remote.stat positive controls', () => {
  const controls: Array<[string, Buffer, number]> = [
    ['size 0', Buffer.alloc(0), GOOD_MTIME],
    ['fractional mtimeSec', DATA, 1_700_000_000.5],
    ['negative finite mtimeSec', DATA, -5.5],
    ['zero mtimeSec', DATA, 0]
  ]
  for (const direction of ['download', 'upload'] as const) {
    for (const [label, content, mtimeSec] of controls) {
      test(`${direction}: ${label} still verifies with the right digest`, async () => {
        const local = write(freshDir(), 'ok.bin', content)
        const remote = fakeRemote(() => ({ size: content.length, mtimeSec }), content)
        const out = await verifyTransfer({ direction, localPath: local, remotePath: RP, remote })
        assert.equal(out.status, 'verified')
        if (out.status !== 'verified') return
        assert.equal(out.digest, sha(content))
        const remoteFp = direction === 'download' ? out.source : out.destination
        assert.equal(remoteFp.size, content.length)
        assert.equal(remoteFp.mtimeMs, mtimeSec * 1000)
        assert.equal(remote.hashCalls, 1)
        assert.equal(remote.statCalls, 2)
      })
    }
  }
})

// ------------------------------------------------------------------ spec B

describe('hashFileSha256: cancellation raised inside callbacks', () => {
  const CHUNK = 4096
  const CHUNKS = 5

  test('abort inside onChunk: onProgress not called for that data event, rejects ChecksumCancelled', async () => {
    const p = write(freshDir(), 'a.bin', crypto.randomBytes(CHUNK * CHUNKS))
    const ac = new AbortController()
    let chunkCalls = 0
    const progress: number[] = []
    await assert.rejects(
      hashFileSha256(p, {
        signal: ac.signal,
        chunkSize: CHUNK,
        onChunk: () => {
          chunkCalls++
          if (chunkCalls === 1) ac.abort()
        },
        onProgress: (n) => progress.push(n)
      }),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    assert.equal(chunkCalls, 1)
    assert.deepEqual(progress, [], 'no onProgress after the aborting onChunk')
  })

  test('abort inside onChunk on a later chunk: progress stops at the previous chunk', async () => {
    const p = write(freshDir(), 'b.bin', crypto.randomBytes(CHUNK * CHUNKS))
    const ac = new AbortController()
    let chunkCalls = 0
    const progress: number[] = []
    await assert.rejects(
      hashFileSha256(p, {
        signal: ac.signal,
        chunkSize: CHUNK,
        onChunk: () => {
          chunkCalls++
          if (chunkCalls === 3) ac.abort()
        },
        onProgress: (n) => progress.push(n)
      }),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    assert.equal(chunkCalls, 3)
    assert.deepEqual(progress, [CHUNK, CHUNK * 2])
  })

  test('abort inside onProgress rejects ChecksumCancelled with no further onChunk/onProgress calls', async () => {
    const p = write(freshDir(), 'c.bin', crypto.randomBytes(CHUNK * CHUNKS))
    const ac = new AbortController()
    let chunkCalls = 0
    let progressCalls = 0
    await assert.rejects(
      hashFileSha256(p, {
        signal: ac.signal,
        chunkSize: CHUNK,
        onChunk: () => {
          chunkCalls++
        },
        onProgress: () => {
          progressCalls++
          if (progressCalls === 2) ac.abort()
        }
      }),
      (e: unknown) => e instanceof ChecksumCancelled
    )
    // let any stray queued data events run before counting
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(progressCalls, 2)
    assert.equal(chunkCalls, 2)
  })
})
