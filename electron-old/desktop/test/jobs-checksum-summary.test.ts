import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { projectChecksum, type ChecksumSummaryJob } from '../src/main/jobs/checksum-summary.ts'
import { SimulatedCrash } from '../src/main/jobs/runner.ts'
import { A, bytes, FakeChecksum, opts, sandbox, sha256, type FakePhone } from './jobs-harness.ts'

// Wave 36: digest-free checksum summary. Pure projection tests first (hostile rows), then runner.list() integration.

const D1 = 'a'.repeat(64)
const D2 = 'b'.repeat(64)
const FP = { size: 10, mtimeMs: 1000 }

const job = (over: Partial<ChecksumSummaryJob> = {}): ChecksumSummaryJob => ({
  id: 'j1', state: 'completed', attempts: 1, deviceConn: 'USB-A', deviceId: 'adb:hw:P1', verifyPolicy: 'required',
  backupPath: null, publishedOnDisk: false, ...over,
})
const row = (phase: 'staging' | 'published', outcome: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  jobId: 'j1', attempt: 1, phase, outcome, reason: null, digest: outcome === 'verified' ? D1 : null,
  source: outcome === 'verified' ? FP : null, destination: outcome === 'verified' ? FP : null,
  deviceConn: 'USB-A', deviceId: 'adb:hw:P1', checkedAt: 5, algorithm: 'sha256', ...over,
})
const sum = (j: ChecksumSummaryJob, rows: unknown[] | null) => projectChecksum(j, rows).checksum

// --- absence ---------------------------------------------------------------------------------------

test('policy off, missing and unknown policies have no checksum, and no retained flag without a backup path', () => {
  for (const verifyPolicy of ['off', undefined, 'sha256', 5, null, {}]) {
    const p = projectChecksum(job({ verifyPolicy }), [row('staging', 'verified'), row('published', 'verified')])
    assert.deepEqual(p, {}, String(verifyPolicy))
  }
})

test('retained original is conveyed for off, unknown and missing policy in every state (the store protects any backupPath)', () => {
  for (const verifyPolicy of ['off', undefined, 'sha256', 5, null, {}]) {
    for (const state of ['queued', 'running', 'finalizing', 'completed', 'failed', 'interrupted', 'cancelled']) {
      const p = projectChecksum(job({ verifyPolicy, state, backupPath: '/x/orig' }), [row('staging', 'verified'), row('published', 'verified')])
      assert.deepEqual(p, { retainedOriginal: true }, `${String(verifyPolicy)}/${state}`)
    }
  }
  for (const backupPath of [null, '', 7 as unknown as string, undefined as unknown as string]) {
    assert.deepEqual(projectChecksum(job({ verifyPolicy: 'off', backupPath }), []), {}, String(backupPath))
  }
})

test('queued: no checksum, but a retained original is still conveyed separately', () => {
  assert.deepEqual(projectChecksum(job({ state: 'queued' }), [row('staging', 'verified')]), {})
  assert.deepEqual(projectChecksum(job({ state: 'queued', backupPath: '/x/orig' }), [row('staging', 'verified')]), { retainedOriginal: true })
})

// --- verified only when completed, both phases, one digest, both fingerprints -----------------------------

for (const policy of ['best-effort', 'required']) {
  test(`${policy}: completed with both verified rows and one digest is verified at the published phase`, () => {
    assert.deepEqual(sum(job({ verifyPolicy: policy }), [row('staging', 'verified'), row('published', 'verified')]),
      { policy, outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: false })
  })
}

test('both verified but not completed is staging-verified, never verified', () => {
  for (const state of ['running', 'finalizing', 'interrupted', 'failed', 'cancelled']) {
    assert.equal(sum(job({ state }), [row('staging', 'verified'), row('published', 'verified')])?.outcome, 'staging-verified', state)
  }
})

test('staging-only evidence is staging-verified at the staging phase, even on a completed job', () => {
  assert.deepEqual(sum(job({ verifyPolicy: 'best-effort' }), [row('staging', 'verified')]),
    { policy: 'best-effort', outcome: 'staging-verified', phase: 'staging', needsRecheck: false, retainedOriginal: false })
})

test('size-only completion (best-effort, nothing verified) is never verified', () => {
  for (const o of ['unavailable', 'failed', 'skipped']) {
    const s = sum(job({ verifyPolicy: 'best-effort' }), [row('staging', o), row('published', o)])
    assert.equal(s?.outcome, o)
    assert.notEqual(s?.outcome, 'verified')
  }
})

test('verified staging with an unavailable published check reports unavailable at published', () => {
  const s = sum(job({ verifyPolicy: 'best-effort' }), [row('staging', 'verified'), row('published', 'unavailable')])
  assert.deepEqual([s?.outcome, s?.phase], ['unavailable', 'published'])
})

test('weak outcome priority: failed over unavailable over skipped', () => {
  assert.equal(sum(job(), [row('staging', 'skipped'), row('published', 'failed')])?.outcome, 'failed')
  assert.equal(sum(job(), [row('staging', 'failed'), row('published', 'skipped')])?.outcome, 'failed')
  assert.equal(sum(job(), [row('staging', 'unavailable'), row('published', 'skipped')])?.outcome, 'unavailable')
})

// --- mismatch / changed ------------------------------------------------------------------------------------

test('mismatch dominates everything', () => {
  assert.deepEqual([sum(job(), [row('staging', 'verified'), row('published', 'mismatch')])?.outcome, sum(job(), [row('staging', 'verified'), row('published', 'mismatch')])?.phase], ['mismatch', 'published'])
  assert.equal(sum(job(), [row('staging', 'mismatch'), row('published', 'failed')])?.outcome, 'mismatch')
  assert.equal(sum(job(), [row('staging', 'changed'), row('published', 'mismatch')])?.outcome, 'mismatch')
})

test('changed is reported as failed, not mismatch', () => {
  assert.equal(sum(job(), [row('staging', 'changed')])?.outcome, 'failed')
  assert.equal(sum(job(), [row('staging', 'verified'), row('published', 'changed')])?.outcome, 'failed')
})

test('two different verified digests are a mismatch, never verified', () => {
  const s = sum(job(), [row('staging', 'verified'), row('published', 'verified', { digest: D2 })])
  assert.deepEqual([s?.outcome, s?.phase], ['mismatch', 'published'])
})

// --- malicious / inconsistent rows -------------------------------------------------------------------------

test('malformed or foreign rows can only produce failed, never verified', () => {
  const good = [row('staging', 'verified'), row('published', 'verified')]
  const bads: Array<[string, unknown[]]> = [
    ['other job', [row('staging', 'verified', { jobId: 'zzz' }), good[1]]],
    ['old attempt', [row('staging', 'verified', { attempt: 0 }), good[1]]],
    ['future attempt', [good[0], row('published', 'verified', { attempt: 2 })]],
    ['other connection', [good[0], row('published', 'verified', { deviceConn: 'USB-B' })]],
    ['other identity', [good[0], row('published', 'verified', { deviceId: 'adb:hw:P2' })]],
    ['null identity', [good[0], row('published', 'verified', { deviceId: null })]],
    ['bad phase', [good[0], row('published', 'verified', { phase: 'later' })]],
    ['bad outcome', [good[0], row('published', 'sha256')]],
    ['bad algorithm', [good[0], row('published', 'verified', { algorithm: 'md5' })]],
    ['short digest', [good[0], row('published', 'verified', { digest: 'abc' })]],
    ['upper digest', [good[0], row('published', 'verified', { digest: D1.toUpperCase().replace(/A/g, 'F') })]],
    ['missing fingerprint', [good[0], row('published', 'verified', { destination: null })]],
    ['bad fingerprint', [good[0], row('published', 'verified', { source: { size: -1, mtimeMs: 1 } })]],
    ['digest on failed row', [good[0], row('published', 'failed', { digest: D1 })]],
    ['duplicate phase', [good[0], good[0]]],
    ['three rows', [good[0], good[1], good[1]]],
    ['not an object', [good[0], 'x']],
    ['null row', [good[0], null]],
    ['published without staging', [good[1]]],
  ]
  for (const [name, rows] of bads) {
    const s = sum(job(), rows)
    assert.equal(s?.outcome, 'failed', name)
    assert.equal(s?.needsRecheck, false, name)
  }
})

test('a genuine mismatch row still wins when another row is junk or duplicated', () => {
  for (const rows of [
    [row('published', 'mismatch'), row('staging', 'verified', { digest: 'zz' })],
    [row('staging', 'verified', { jobId: 'zzz' }), row('published', 'mismatch')],
    [row('published', 'mismatch'), row('published', 'verified')],
    [row('published', 'mismatch'), row('staging', 'verified'), row('staging', 'verified')],
  ]) assert.equal(sum(job(), rows)?.outcome, 'mismatch')
  assert.equal(sum(job(), [row('published', 'mismatch', { jobId: 'zzz' }), row('staging', 'verified')])?.outcome, 'failed', 'a foreign mismatch row is not believed')
})

test('unreadable store (null rows) is failed; no rows is not-run', () => {
  assert.equal(sum(job({ state: 'running' }), null)?.outcome, 'failed')
  assert.deepEqual(sum(job({ state: 'running' }), []), { policy: 'required', outcome: 'not-run', phase: 'staging', needsRecheck: false, retainedOriginal: false })
})

test('attempt, connection and identity of the JOB are what rows are matched against', () => {
  const rows = [row('staging', 'verified'), row('published', 'verified')]
  assert.equal(sum(job({ attempts: 2 }), rows)?.outcome, 'failed')
  assert.equal(sum(job({ deviceConn: 'USB-B' }), rows)?.outcome, 'failed')
  assert.equal(sum(job({ deviceId: 'adb:hw:P2' }), rows)?.outcome, 'failed')
  assert.equal(sum(job({ deviceId: null }), rows)?.outcome, 'failed')
})

test('forged verified rows (fingerprint units, algorithm) never verify', () => {
  const ok = [row('staging', 'verified'), row('published', 'verified')]
  assert.equal(sum(job(), ok)?.outcome, 'verified')
  const forgeries: Array<[string, Record<string, unknown>]> = [
    ['huge finite ms', { source: { size: 10, mtimeMs: 1e300 } }],
    ['unsafe integer ms', { destination: { size: 10, mtimeMs: Number.MAX_SAFE_INTEGER + 2 } }],
    ['fractional ms', { destination: { size: 10, mtimeMs: 1000.5 } }],
    ['NaN ms', { source: { size: 10, mtimeMs: Number.NaN } }],
    ['Infinity ms', { source: { size: 10, mtimeMs: Infinity } }],
    ['string ms', { source: { size: 10, mtimeMs: '1000' } }],
    ['unsafe size', { source: { size: 2 ** 60, mtimeMs: 1000 } }],
    ['fractional size', { destination: { size: 1.5, mtimeMs: 1000 } }],
    ['negative size', { destination: { size: -1, mtimeMs: 1000 } }],
    ['array fingerprint', { source: [10, 1000] }],
    ['algorithm undefined', { algorithm: undefined }],
    ['algorithm sha1', { algorithm: 'sha1' }],
    ['algorithm uppercase', { algorithm: 'SHA256' }],
    ['algorithm number', { algorithm: 256 }],
  ]
  for (const [name, over] of forgeries) {
    for (const phase of [0, 1]) {
      const rows = [...ok]
      rows[phase] = row(phase === 0 ? 'staging' : 'published', 'verified', over)
      const s2 = sum(job(), rows)
      assert.notEqual(s2?.outcome, 'verified', `${name}/${phase}`)
      assert.equal(s2?.outcome, 'failed', `${name}/${phase}`)
    }
  }
  // a row object with no algorithm key at all
  const noAlgo = { ...ok[1] } as Record<string, unknown>
  delete noAlgo.algorithm
  assert.equal(sum(job(), [ok[0], noAlgo])?.outcome, 'failed')
})

test('source guard: projection requires sha256 exactly and safe-integer milliseconds', async () => {
  const src = (await import('node:fs')).readFileSync(path.join(import.meta.dirname, '../src/main/jobs/checksum-summary.ts'), 'utf8')
  assert.ok(src.includes("r.algorithm !== 'sha256'"))
  assert.ok(!src.includes('r.algorithm !== undefined'))
  assert.ok(src.includes('Number.isSafeInteger(f.mtimeMs)'))
  assert.ok(!src.includes('Number.isFinite(f.mtimeMs)'))
})

test('the summary contains no digest, path, device identifier, reason or time', () => {
  const p = projectChecksum(job({ backupPath: '/secret/orig', publishedOnDisk: true }), [row('staging', 'verified', { reason: 'secret reason' }), row('published', 'verified')])
  const text = JSON.stringify(p)
  for (const leak of [D1, '/secret', 'adb:hw', 'USB-A', 'secret reason', 'checkedAt', '1000']) assert.ok(!text.includes(leak), leak)
  assert.deepEqual(Object.keys(p.checksum!).sort(), ['needsRecheck', 'outcome', 'phase', 'policy', 'retainedOriginal'])
})

// --- needsRecheck ------------------------------------------------------------------------------------------

test('needsRecheck: required + interrupted + publish proof + verified staging only', () => {
  const j = job({ state: 'interrupted', publishedOnDisk: true })
  assert.equal(sum(j, [row('staging', 'verified')])?.needsRecheck, true)
  assert.equal(sum(j, [row('staging', 'verified'), row('published', 'unavailable')])?.needsRecheck, false, 'a published row of any outcome withdraws the offer (the recheck refuses it)')
})

test('needsRecheck is not inferred from an interrupted transfer alone', () => {
  const rows = [row('staging', 'verified')]
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: false }), rows)?.needsRecheck, false, 'not published')
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: true }), [])?.needsRecheck, false, 'no staging evidence')
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: true }), [row('staging', 'unavailable')])?.needsRecheck, false, 'staging not verified')
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: true, verifyPolicy: 'best-effort' }), rows)?.needsRecheck, false, 'best-effort')
  for (const state of ['running', 'finalizing', 'failed', 'cancelled', 'completed']) {
    assert.equal(sum(job({ state, publishedOnDisk: true }), rows)?.needsRecheck, false, state)
  }
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: true }), [row('staging', 'verified'), row('published', 'verified')])?.needsRecheck, false, 'already verified')
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: true }), [row('staging', 'verified'), row('published', 'mismatch')])?.needsRecheck, false, 'mismatch')
  assert.equal(sum(job({ state: 'interrupted', publishedOnDisk: true }), [row('staging', 'changed')])?.needsRecheck, false, 'changed')
})

// --- retained original ----------------------------------------------------------------------------------------

test('retainedOriginal reflects backupPath on every state, including completed', () => {
  for (const state of ['running', 'finalizing', 'completed', 'failed', 'interrupted', 'cancelled']) {
    const p = projectChecksum(job({ state, backupPath: '/x/orig' }), [row('staging', 'verified'), row('published', 'verified')])
    assert.equal(p.checksum?.retainedOriginal, true, state)
    assert.equal(p.retainedOriginal, true, state)
  }
  assert.equal(projectChecksum(job({ backupPath: '' }), []).checksum?.retainedOriginal, false)
  assert.equal(projectChecksum(job({ backupPath: null }), []).retainedOriginal, undefined)
})

// --- runner.list() integration ------------------------------------------------------------------------------

const REMOTE = '/sdcard/DCIM/photo.jpg'
const DATA = bytes(4096)
function rig(env: Parameters<typeof sandbox>[0] = {}) {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: DATA, mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  sb.transport.checksum = new FakeChecksum(sb.transport)
  return { sb, dest: path.join(sb.downloads, 'photo.jpg') }
}
const spec = (dest: string, policy: 'best-effort' | 'required' | 'off' | undefined, id = 'dl-1') =>
  ({ id, kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: dest, verifyPolicy: policy })

for (const policy of ['best-effort', 'required'] as const) {
  test(`list(): ${policy} completed pull is verified; summary carries no digest`, async () => {
    const r = rig()
    await r.sb.runner.start(spec(r.dest, policy), opts())
    const s = (await r.sb.runner.list())[0]
    assert.deepEqual(s.checksum, { policy, outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: false })
    assert.ok(!JSON.stringify(s).includes(sha256(DATA)))
    r.sb.cleanup()
  })
}

test('list(): policy off and legacy default have exactly the legacy keys', async () => {
  const r = rig()
  await r.sb.runner.start(spec(r.dest, undefined), opts())
  await r.sb.runner.start(spec(path.join(r.sb.downloads, 'b.jpg'), 'off', 'dl-2'), opts())
  for (const s of await r.sb.runner.list()) {
    assert.ok(!('checksum' in s))
    assert.ok(!('retainedOriginal' in s))
  }
  r.sb.cleanup()
})

test('list(): crash after staging then recovery is interrupted; staging-verified, needsRecheck only with proof', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(r.sb.runner.start(spec(r.dest, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  const stored = r.sb.runner.store.get('dl-1')!
  const s = (await r.sb.runner.list())[0]
  assert.equal(s.state, 'interrupted')
  assert.equal(s.checksum?.outcome, 'staging-verified')
  assert.notEqual(s.checksum?.outcome, 'verified')
  assert.equal(stored.publishProof !== null, true)
  assert.equal(s.checksum?.needsRecheck, true, 'the destination really holds the published file')
  r.sb.cleanup()
})

for (const point of ['finalizing', 'prepublish']) {
  test(`list(): crash at ${point} (proof stored, nothing published) does NOT need a recheck`, async () => {
    const r = rig({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
    await assert.rejects(r.sb.runner.start(spec(r.dest, 'required'), opts()), SimulatedCrash)
    r.sb.relaunch({})
    r.sb.runner.recover()
    const stored = r.sb.runner.store.get('dl-1')!
    const s = (await r.sb.runner.list())[0]
    assert.equal(s.state, 'interrupted')
    assert.notEqual(stored.publishProof, null, 'the proof is stored before publishing')
    assert.equal(fs.existsSync(r.dest), false)
    assert.equal(s.checksum?.needsRecheck, false)
    assert.equal(s.checksum?.outcome, 'staging-verified')
    r.sb.cleanup()
  })
}

test('list(): the destination replaced by something else after the crash is not a publish', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(r.sb.runner.start(spec(r.dest, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  fs.writeFileSync(r.dest, 'someone else wrote this')
  assert.equal((await r.sb.runner.list())[0].checksum?.needsRecheck, false)
  r.sb.cleanup()
})

test('list(): an off or legacy job with a kept original shows retainedOriginal and nothing else new', async () => {
  const r = rig()
  await r.sb.runner.start(spec(r.dest, undefined), opts())
  r.sb.runner.store.update('dl-1', { backupPath: '/orig/kept' })
  const s = (await r.sb.runner.list())[0]
  assert.equal(s.retainedOriginal, true)
  assert.ok(!('checksum' in s))
  r.sb.runner.store.update('dl-1', { backupPath: null })
  assert.ok(!('retainedOriginal' in (await r.sb.runner.list())[0]))
  r.sb.cleanup()
})

test('list(): a requeued job hides the earlier attempt; retained original still shown separately', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(r.sb.runner.start(spec(r.dest, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  r.sb.runner.store.update('dl-1', { state: 'queued', backupPath: '/orig/kept' })
  const s = (await r.sb.runner.list())[0]
  assert.equal(s.state, 'queued')
  assert.ok(!('checksum' in s))
  assert.equal(s.retainedOriginal, true)
  r.sb.cleanup()
})

test('list(): a policy change on the stored row changes the projection immediately', async () => {
  const r = rig()
  await r.sb.runner.start(spec(r.dest, 'required'), opts())
  r.sb.runner.store.update('dl-1', { verifyPolicy: 'off' })
  assert.ok(!('checksum' in (await r.sb.runner.list())[0]))
  r.sb.runner.store.update('dl-1', { verifyPolicy: 'best-effort' })
  assert.equal((await r.sb.runner.list())[0].checksum?.policy, 'best-effort')
  r.sb.cleanup()
})

test('list(): connection or identity change on the row makes current evidence foreign: not verified', async () => {
  const r = rig()
  await r.sb.runner.start(spec(r.dest, 'required'), opts())
  r.sb.runner.store.update('dl-1', { deviceConn: 'USB-OTHER' })
  const s = (await r.sb.runner.list())[0]
  assert.notEqual(s.checksum?.outcome, 'verified')
  r.sb.cleanup()
})

test('list(): a throwing store read is failed, never verified', async () => {
  const r = rig()
  await r.sb.runner.start(spec(r.dest, 'required'), opts())
  r.sb.runner.store.currentVerifications = () => { throw new Error('boom') }
  assert.equal((await r.sb.runner.list())[0].checksum?.outcome, 'failed')
  r.sb.cleanup()
})

// --- wave 44 (R5): a published row of ANY outcome means the recheck refuses, so the summary must not offer it -------

test('needsRecheck requires no published row at all: every outcome, malformed and foreign rows included', () => {
  const j = job({ state: 'interrupted', publishedOnDisk: true })
  assert.equal(sum(j, [row('staging', 'verified')])?.needsRecheck, true, 'staging only: offered')
  for (const outcome of ['verified', 'mismatch', 'changed', 'unavailable', 'failed', 'skipped'] as const) {
    assert.equal(sum(j, [row('staging', 'verified'), row('published', outcome)])?.needsRecheck, false, outcome)
  }
  assert.equal(sum(j, [row('staging', 'verified'), { ...row('published', 'unavailable'), jobId: 'other' }])?.needsRecheck, false, 'foreign published row')
  assert.equal(sum(j, [row('staging', 'verified'), { phase: 'published', outcome: 'bogus' }])?.needsRecheck, false, 'malformed published row')
  assert.equal(sum(j, [row('staging', 'verified'), row('published', 'unavailable'), row('published', 'failed')])?.needsRecheck, false, 'duplicate published rows')
  assert.equal(sum(j, [row('staging', 'verified'), 'junk', null])?.needsRecheck, false, 'junk rows never offer it either')
})
