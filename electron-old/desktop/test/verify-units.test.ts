import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fromJobFp, fromRemoteStat, isValidSize, sameAsJobFp, toJobFp, toRowMs } from '../src/main/jobs/verify-units.ts'
import { localFingerprint } from '../src/main/lib/checksum.ts'

describe('isValidSize', () => {
  test('accepts non-negative safe integers beyond 4 GiB only', () => {
    for (const v of [0, 1, 2 ** 31, 2 ** 32 + 1, Number.MAX_SAFE_INTEGER]) assert.equal(isValidSize(v), true)
    for (const v of [-1, 1.5, NaN, Infinity, 2 ** 53, '1', null, undefined]) assert.equal(isValidSize(v), false)
  })
})

describe('toJobFp', () => {
  test('floors milliseconds to seconds, never rounds up', () => {
    assert.deepEqual(toJobFp({ size: 5, mtimeMs: 1_700_000_000_999.7 }), { size: 5, mtime: 1_700_000_000 })
    assert.deepEqual(toJobFp({ size: 5, mtimeMs: 1_700_000_001_000 }), { size: 5, mtime: 1_700_000_001 })
    assert.deepEqual(toJobFp({ size: 0, mtimeMs: 0 }), { size: 0, mtime: 0 })
  })
  test('pre-epoch values floor toward negative infinity like the runner', () => {
    assert.equal(toJobFp({ size: 1, mtimeMs: -1 }).mtime, -1)
    assert.equal(toJobFp({ size: 1, mtimeMs: -1000 }).mtime, -1)
    assert.equal(toJobFp({ size: 1, mtimeMs: -1001 }).mtime, -2)
  })
  test('large sizes pass through unchanged', () => {
    assert.equal(toJobFp({ size: 2 ** 32 + 5, mtimeMs: 1000 }).size, 2 ** 32 + 5)
  })
  test('invalid input throws RangeError', () => {
    const bad: unknown[] = [
      { size: -1, mtimeMs: 0 }, { size: 1.5, mtimeMs: 0 }, { size: 2 ** 53, mtimeMs: 0 },
      { size: 1, mtimeMs: NaN }, { size: 1, mtimeMs: Infinity }, { size: 1, mtimeMs: 1e300 },
      { size: '1', mtimeMs: 0 }, { size: 1 }, null, undefined, 5
    ]
    for (const b of bad) assert.throws(() => toJobFp(b as never), RangeError)
  })
})

describe('fromJobFp / fromRemoteStat', () => {
  test('seconds become exact milliseconds and round-trip', () => {
    const ms = fromJobFp({ size: 9, mtime: 1_700_000_000 })
    assert.deepEqual(ms, { size: 9, mtimeMs: 1_700_000_000_000 })
    assert.deepEqual(toJobFp(ms), { size: 9, mtime: 1_700_000_000 })
  })
  test('remote stat maps like verifyTransfer: seconds times 1000', () => {
    assert.deepEqual(fromRemoteStat({ size: 3, mtimeSec: 1_700_000_000 }), { size: 3, mtimeMs: 1_700_000_000_000 })
    assert.equal(toJobFp(fromRemoteStat({ size: 3, mtimeSec: 1_700_000_000 })).mtime, 1_700_000_000)
  })
  test('invalid values throw RangeError', () => {
    for (const b of [{ size: 1, mtime: 1.5 }, { size: 1, mtime: NaN }, { size: -1, mtime: 1 }, { size: 1, mtime: Number.MAX_SAFE_INTEGER }, null]) {
      assert.throws(() => fromJobFp(b as never), RangeError)
    }
    for (const b of [{ size: 1, mtimeSec: NaN }, { size: 1.2, mtimeSec: 1 }, { size: 1 }, null]) {
      assert.throws(() => fromRemoteStat(b as never), RangeError)
    }
  })
  test('seconds must be safe integers whose millisecond product is also safe', () => {
    const bad: unknown[] = [
      Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, 1.5, -0.5, 1e-9,
      2 ** 53, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1,
      '1', null, undefined, true
    ]
    for (const mtimeSec of bad) assert.throws(() => fromRemoteStat({ size: 1, mtimeSec } as never), RangeError, String(mtimeSec))
    assert.throws(() => fromRemoteStat({ size: NaN, mtimeSec: 1 }), RangeError)
  })
  test('boundary seconds convert to safe integer milliseconds and valid fingerprints', () => {
    const max = Math.floor(Number.MAX_SAFE_INTEGER / 1000)
    for (const mtimeSec of [0, -1, 1, max, -max]) {
      const fp = fromRemoteStat({ size: 0, mtimeSec })
      assert.ok(Number.isSafeInteger(fp.mtimeMs))
      assert.equal(fp.mtimeMs, mtimeSec * 1000)
      assert.deepEqual(toJobFp(fp), { size: 0, mtime: mtimeSec })
      assert.equal(toRowMs(fp), fp.mtimeMs)
    }
    assert.equal(fromRemoteStat({ size: 0, mtimeSec: -0 }).mtimeMs === 0, true)
  })
})

describe('sameAsJobFp', () => {
  test('equal size and whole second', () => {
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1_700_000_000_999.7 }, { size: 5, mtime: 1_700_000_000 }), true)
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1_700_000_000_000 }, { size: 5, mtime: 1_700_000_000 }), true)
  })
  test('different size or second is false, including off-by-one on both sides of the boundary', () => {
    assert.equal(sameAsJobFp({ size: 6, mtimeMs: 1000 }, { size: 5, mtime: 1 }), false)
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1_700_000_001_000 }, { size: 5, mtime: 1_700_000_000 }), false)
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1_699_999_999_999 }, { size: 5, mtime: 1_700_000_000 }), false)
  })
  test('null or malformed either side is false, never a throw', () => {
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1000 }, null), false)
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: NaN }, { size: 5, mtime: 1 }), false)
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1000 }, { size: 5, mtime: NaN }), false)
    assert.equal(sameAsJobFp(null as never, { size: 5, mtime: 1 }), false)
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1000 }, { size: 5, mtime: 1.5 }), false)
  })
  test('an ms value is not mistaken for seconds', () => {
    assert.equal(sameAsJobFp({ size: 5, mtimeMs: 1000 }, { size: 5, mtime: 1000 }), false)
  })
})

describe('toRowMs', () => {
  test('truncates fractional milliseconds toward zero', () => {
    assert.equal(toRowMs({ size: 1, mtimeMs: 1_700_000_000_999.7 }), 1_700_000_000_999)
    assert.equal(toRowMs({ size: 1, mtimeMs: -1.5 }), -1)
    assert.equal(toRowMs({ size: 1, mtimeMs: 5 }), 5)
  })
  test('result is a safe integer; invalid input throws', () => {
    assert.ok(Number.isSafeInteger(toRowMs({ size: 1, mtimeMs: 123.456 })))
    assert.equal(Object.is(toRowMs({ size: 1, mtimeMs: -0.5 }), 0), true)
    assert.equal(Object.is(toRowMs({ size: 1, mtimeMs: -0 }), 0), true)
    assert.throws(() => toRowMs({ size: 1, mtimeMs: NaN }), RangeError)
    assert.throws(() => toRowMs({ size: -1, mtimeMs: 1 }), RangeError)
  })
})

describe('agreement with the runner on a real file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-units-'))
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  test('toJobFp(localFingerprint) equals the runner statLocal formula', async () => {
    const p = path.join(dir, 'f')
    fs.writeFileSync(p, 'abc')
    fs.utimesSync(p, new Date(1_700_000_000_999), new Date(1_700_000_000_999))
    const s = fs.statSync(p)
    const runnerFp = { size: s.size, mtime: Math.floor(s.mtimeMs / 1000) }
    const fp = await localFingerprint(p)
    assert.deepEqual(toJobFp(fp), runnerFp)
    assert.equal(sameAsJobFp(fp, runnerFp), true)
    assert.equal(runnerFp.mtime, 1_700_000_000)
  })
})
