import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { SimulatedCrash } from '../src/main/jobs/runner.ts'
import type { VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, forcePolicy, opts, sandbox, sha256, type FakePhone, type Sandbox } from './jobs-harness.ts'

// F01 checksum pipeline for an individual adb pull with no conflict. All hashing goes through an injected fake executor.

const REMOTE = '/sdcard/DCIM/photo.jpg'
const DATA = bytes(4096)
const POLICIES: VerifyPolicy[] = ['best-effort', 'required']

interface Rig { sb: Sandbox; fc: FakeChecksum; dest: string }
function rig(env: Parameters<typeof sandbox>[0] = {}, seam = true): Rig {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: DATA, mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  const fc = new FakeChecksum(sb.transport)
  if (seam) sb.transport.checksum = fc
  return { sb, fc, dest: path.join(sb.downloads, 'photo.jpg') }
}
const spec = (r: Rig, policy: VerifyPolicy | undefined, id = 'dl-1') =>
  ({ id, kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: r.dest, verifyPolicy: policy })
const leftovers = (r: Rig): string[] => fs.readdirSync(r.sb.downloads).filter(n => n.includes('.droidwire-'))
const rows = (r: Rig, id = 'dl-1') => r.sb.runner.store.verificationHistory(id)
const outcomes = (r: Rig, id = 'dl-1'): string[] => rows(r, id).map(v => `${v.phase}:${v.outcome}`)
function assertNeverCompletedUnverified(r: Rig, id = 'dl-1'): void {
  const job = r.sb.runner.store.get(id)!
  assert.notEqual(job.state, 'completed')
}

// --- policy matrix: happy path -------------------------------------------------------------

for (const policy of POLICIES) {
  test(`${policy}: verified staging and published copies complete the job with matching digests`, async () => {
    const r = rig()
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.equal(job.verify, 'size', 'legacy field keeps its meaning; the digest lives in the evidence')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.deepEqual(leftovers(r), [])
    const v = rows(r)
    assert.deepEqual(outcomes(r).sort(), ['published:verified', 'staging:verified'])
    for (const row of v) { assert.equal(row.digest, sha256(DATA)); assert.equal(row.attempt, 1); assert.equal(row.deviceConn, 'USB-A'); assert.equal(row.deviceId, 'adb:hw:PIXEL1') }
    assert.equal(r.sb.runner.store.attempts('dl-1')[0].outcome, 'completed')
    r.sb.cleanup()
  })
}

test('default off: the seam is never touched, no evidence rows, completes with size verification', async () => {
  const r = rig()
  const job = await r.sb.runner.start(spec(r, undefined), opts())
  assert.equal(job.state, 'completed')
  assert.equal(job.verify, 'size')
  assert.deepEqual(r.fc.calls, { stat: 0, hash: 0, adapters: 0 })
  assert.deepEqual(rows(r), [])
  const off = await r.sb.runner.start({ ...spec(r, 'off', 'dl-2'), destPath: path.join(r.sb.downloads, 'b.jpg') }, opts())
  assert.equal(off.state, 'completed')
  assert.deepEqual(r.fc.calls, { stat: 0, hash: 0, adapters: 0 })
  r.sb.cleanup()
})

// --- same-size corruption, source/destination change --------------------------------------------

for (const policy of POLICIES) {
  test(`${policy}: same-size corruption of the staged copy fails checksum-mismatch and is never published`, async () => {
    const r = rig({ boundary: p => { if (p === 'transferred') { const t = r.sb.runner.store.get('dl-1')!.tempPath!; fs.writeFileSync(t, bytes(4096, 9)) } } })
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(leftovers(r), [])
    assert.deepEqual(outcomes(r), ['staging:mismatch'])
    assert.equal(rows(r)[0].digest, null)
    r.sb.cleanup()
  })

  test(`${policy}: phone file changes while it is hashed: source-changed, nothing published`, async () => {
    const r = rig()
    r.fc.onHash = () => { r.sb.transport.phones.get('USB-A')!.files.get(REMOTE)!.mtime = 555 }
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'source-changed')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(leftovers(r), [])
    assert.deepEqual(outcomes(r), ['staging:changed'])
    r.sb.cleanup()
  })

  test(`${policy}: staged copy touched while it is hashed: checksum-mismatch, nothing published`, async () => {
    const r = rig()
    r.fc.onHash = () => { const t = r.sb.runner.store.get('dl-1')!.tempPath!; fs.utimesSync(t, 12345, 12345) }
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(outcomes(r), ['staging:changed'])
    r.sb.cleanup()
  })

  test(`${policy}: a remote fingerprint that disagrees with the job's recorded source is a source change`, async () => {
    const r = rig()
    r.fc.mtimeSkew = 7
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'source-changed')
    assert.equal(fs.existsSync(r.dest), false)
    assert.ok(!outcomes(r).includes('staging:verified'))
    r.sb.cleanup()
  })

  test(`${policy}: published file corrupted after publication fails checksum-mismatch and the file is kept`, async () => {
    const r = rig({ boundary: p => { if (p === 'published') fs.writeFileSync(path.join(r.sb.downloads, 'photo.jpg'), bytes(4096, 9)) } })
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.deepEqual(fs.readFileSync(r.dest), bytes(4096, 9), 'never deleted automatically')
    assert.match(job.failureMessage ?? '', /photo\.jpg/)
    assert.deepEqual(outcomes(r).sort(), ['published:mismatch', 'staging:verified'])
    r.sb.cleanup()
  })
}

// --- missing tools -------------------------------------------------------------------------------

for (const mode of ['tool-missing', 'throw'] as const) {
  test(`required: ${mode} on the phone fails checksum-unavailable, staged copy discarded, nothing published`, async () => {
    const r = rig()
    r.fc.mode = mode
    const job = await r.sb.runner.start(spec(r, 'required'), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-unavailable')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(leftovers(r), [])
    assert.ok(!outcomes(r).some(o => o.endsWith(':verified')))
    r.sb.cleanup()
  })

  test(`best-effort: ${mode} completes size-only with truthful evidence, never verified`, async () => {
    const r = rig()
    r.fc.mode = mode
    const job = await r.sb.runner.start(spec(r, 'best-effort'), opts())
    assert.equal(job.state, 'completed')
    assert.equal(job.verify, 'size')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.deepEqual(outcomes(r).sort(), [`published:skipped`, `staging:${mode === 'throw' ? 'failed' : 'unavailable'}`])
    assert.ok(rows(r).every(v => v.digest === null))
    r.sb.cleanup()
  })
}

test('required without a checksum seam fails before any data moves', async () => {
  const r = rig({}, false)
  const job = await r.sb.runner.start(spec(r, 'required'), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.deepEqual(r.sb.transport.log.filter(l => l.startsWith('pull')), [])
  assert.equal(fs.existsSync(r.dest), false)
  r.sb.cleanup()
})

test('required whose seam throws when asked for an adapter fails the same way', async () => {
  const r = rig()
  r.sb.transport.checksum = { remoteAdapter() { throw new Error('no adb') } }
  const job = await r.sb.runner.start(spec(r, 'required'), opts())
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.deepEqual(r.sb.transport.log.filter(l => l.startsWith('pull')), [])
  r.sb.cleanup()
})

test('best-effort without a checksum seam completes size-only with unavailable evidence', async () => {
  const r = rig({}, false)
  const job = await r.sb.runner.start(spec(r, 'best-effort'), opts())
  assert.equal(job.state, 'completed')
  assert.deepEqual(outcomes(r).sort(), ['published:skipped', 'staging:unavailable'])
  r.sb.cleanup()
})

test('best-effort: published file replaced by a same-size symlink is not checked as verified; completes size-only, evidence failed', async () => {
  const r = rig()
  const target = path.join(r.sb.root, 'target.bin')
  fs.writeFileSync(target, DATA)
  r.sb.relaunch({ boundary: p => { if (p === 'published') { fs.rmSync(r.dest); fs.symlinkSync(target, r.dest) } } })
  const job = await r.sb.runner.start(spec(r, 'best-effort'), opts())
  assert.equal(job.state, 'completed')
  assert.deepEqual(outcomes(r).sort(), ['published:failed', 'staging:verified'])
  r.sb.cleanup()
})

test('required: published file replaced by a same-size symlink cannot complete', async () => {
  const r = rig()
  const target = path.join(r.sb.root, 'target.bin')
  fs.writeFileSync(target, DATA)
  r.sb.relaunch({ boundary: p => { if (p === 'published') { fs.rmSync(r.dest); fs.symlinkSync(target, r.dest) } } })
  const job = await r.sb.runner.start(spec(r, 'required'), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.ok(fs.lstatSync(r.dest).isSymbolicLink(), 'left as found')
  r.sb.cleanup()
})

// --- cancellation, hang, quit --------------------------------------------------------------------

for (const policy of POLICIES) {
  test(`${policy}: cancel between the staging check and publication publishes nothing`, async () => {
    const ac = new AbortController()
    const r = rig({ boundary: p => { if (p === 'finalizing') ac.abort() } })
    const job = await r.sb.runner.start(spec(r, policy), opts(ac.signal))
    assert.notEqual(job.state, 'completed')
    assert.equal(job.failureCode, 'cancelled')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(leftovers(r), [])
    r.sb.cleanup()
  })

  test(`${policy}: a hung phone hash is aborted promptly; nothing is published or left behind`, async () => {
    const r = rig()
    r.fc.mode = 'hang'
    const ac = new AbortController()
    r.fc.onHash = () => { setTimeout(() => ac.abort(), 20) }
    const t0 = Date.now()
    const job = await r.sb.runner.start(spec(r, policy), opts(ac.signal))
    assert.ok(Date.now() - t0 < 2000)
    assert.equal(job.state, 'cancelled')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(leftovers(r), [])
    assert.deepEqual(rows(r), [], 'a cancelled hash leaves no verdict')
    r.sb.cleanup()
  })
}

test('quit while hashing: interrupted app-quit, no publication', async () => {
  const r = rig()
  r.fc.mode = 'hang'
  const ac = new AbortController()
  r.fc.onHash = () => { setTimeout(() => { r.sb.runner.shutdown(); ac.abort() }, 20) }
  const job = await r.sb.runner.start(spec(r, 'required'), opts(ac.signal))
  assert.equal(job.state, 'interrupted')
  assert.equal(job.failureCode, 'app-quit')
  assert.equal(fs.existsSync(r.dest), false)
  r.sb.cleanup()
})

test('phone disconnects during the check: required does not complete, best-effort does not hide the loss', async () => {
  for (const policy of POLICIES) {
    const r = rig()
    r.fc.onHash = () => { r.sb.transport.online.delete('USB-A') }
    r.fc.mode = 'throw'
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.notEqual(job.state, 'completed')
    assert.equal(fs.existsSync(r.dest), false)
    assert.deepEqual(leftovers(r), [])
    r.sb.cleanup()
  }
})

for (const policy of POLICIES) {
  test(`${policy}: cancel during the published check is not completed and keeps the published file`, async () => {
    const ac = new AbortController()
    const r = rig({ boundary: p => { if (p === 'published') ac.abort() } })
    const job = await r.sb.runner.start(spec(r, policy), opts(ac.signal))
    assert.notEqual(job.state, 'completed')
    assert.equal(job.failureCode, 'cancelled')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.ok(!outcomes(r).includes('published:skipped'), 'a cancel is not a skipped check')
    r.sb.cleanup()
  })

  test(`${policy}: quit during the published check is interrupted app-quit, file kept`, async () => {
    const ac = new AbortController()
    const r = rig({ boundary: p => { if (p === 'published') { r.sb.runner.shutdown(); ac.abort() } } })
    const job = await r.sb.runner.start(spec(r, policy), opts(ac.signal))
    assert.equal(job.state, 'interrupted')
    assert.equal(job.failureCode, 'app-quit')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    r.sb.cleanup()
  })

  test(`${policy}: an empty file is hashed and verified like any other`, async () => {
    const r = rig()
    r.sb.transport.phones.get('USB-A')!.files.set(REMOTE, { data: Buffer.alloc(0), mtime: 100 })
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.deepEqual(outcomes(r).sort(), ['published:verified', 'staging:verified'])
    r.sb.cleanup()
  })
}

test('default off: an aborted signal at the prepublish boundary does not change the unchanged off behavior', async () => {
  const ac = new AbortController()
  const r = rig({ boundary: p => { if (p === 'prepublish') ac.abort() } })
  const job = await r.sb.runner.start(spec(r, undefined), opts(ac.signal))
  assert.equal(job.state, 'completed')
  assert.deepEqual(fs.readFileSync(r.dest), DATA)
  r.sb.cleanup()
})

// --- publication collision, stale policy, bookkeeping --------------------------------------------

for (const policy of POLICIES) {
  test(`${policy}: a file appearing at the destination before publication is never overwritten`, async () => {
    const r = rig({ boundary: p => { if (p === 'prepublish') fs.writeFileSync(path.join(r.sb.downloads, 'photo.jpg'), 'someone else') } })
    const job = await r.sb.runner.start(spec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'dest-appeared')
    assert.equal(fs.readFileSync(r.dest, 'utf8'), 'someone else')
    assert.deepEqual(leftovers(r), [])
    r.sb.cleanup()
  })
}

test('stale result: a policy changed during the attempt is rejected by the commit, not completed', async () => {
  const r = rig({ boundary: p => { if (p === 'transferred') forcePolicy(r.sb, 'dl-1', 'required') } })
  const job = await r.sb.runner.start(spec(r, 'best-effort'), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'unknown')
  assert.match(job.failureMessage ?? '', /policy-changed/)
  assert.equal(fs.existsSync(r.dest), false)
  assert.deepEqual(leftovers(r), [])
  r.sb.cleanup()
})

test('a store throw at the staging commit is a bookkeeping failure, never a checksum pass', async () => {
  const r = rig()
  const store = r.sb.runner.store
  store.commitStaging = () => { throw new Error('SQLITE_BUSY') }
  const job = await r.sb.runner.start(spec(r, 'required'), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'unknown')
  assert.match(job.failureMessage ?? '', /Could not record the checksum result \(SQLITE_BUSY\)/)
  assert.equal(fs.existsSync(r.dest), false)
  assert.deepEqual(leftovers(r), [])
  r.sb.cleanup()
})

test('a store throw at the completion commit leaves the job failed with the published file kept', async () => {
  const r = rig()
  r.sb.runner.store.commitComplete = () => { throw new Error('disk I/O error') }
  const job = await r.sb.runner.start(spec(r, 'required'), opts())
  assert.equal(job.state, 'failed')
  assert.match(job.failureMessage ?? '', /Could not record the checksum result/)
  assert.deepEqual(fs.readFileSync(r.dest), DATA)
  r.sb.cleanup()
})

// --- crash recovery ------------------------------------------------------------------------------

for (const policy of POLICIES) {
  for (const point of ['finalizing', 'prepublish', 'linked', 'published']) {
    test(`${policy}: crash at ${point} with only staging proof is interrupted by recovery, never completed`, async () => {
      const r = rig({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
      await assert.rejects(r.sb.runner.start(spec(r, policy), opts()), SimulatedCrash)
      assert.deepEqual(outcomes(r), ['staging:verified'])
      r.sb.relaunch({})
      r.sb.runner.recover()
      const job = r.sb.runner.store.get('dl-1')!
      assert.equal(job.state, 'interrupted')
      assert.equal(r.sb.runner.store.attempts('dl-1')[0].outcome, 'interrupted')
      if (point === 'linked' || point === 'published') assert.deepEqual(fs.readFileSync(r.dest), DATA, 'published file retained')
      assertNeverCompletedUnverified(r)
      r.sb.cleanup()
    })
  }
}

test('source-driven: the pipeline order and gates are in the code', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/main/jobs/runner.ts'), 'utf8')
  const code = src.split('\n').filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n')
  const at = (s: string): number => { const i = code.indexOf(s); assert.ok(i >= 0, s); return i }
  assert.ok(at('this.stageChecksum(') > at('srcNow') && at('this.stageChecksum(') < at('this.store.commitStaging('), 'size and source checks, then staging, then commit')
  assert.ok(at('this.store.commitStaging(') < at('this.publishLocal(cur, temp, keep)') || at('this.store.commitStaging(') < at('this.publishRemote'), 'commit before publication')
  assert.ok(at('this.publishLocal(cur, temp, keep)') < at('this.verifyPublishedCopy(') && at('this.verifyPublishedCopy(') < at('this.store.commitComplete('), 'publish, verify published, complete')
  assert.match(code, /if \(policy === 'off'\) return this\.complete\(/)
  assert.match(code, /!this\.checksumRoute\(/)
  assert.match(code, /\(job\.kind === 'pull' \|\| job\.kind === 'push'\) && job\.deviceTransport === 'adb' && ctx\.transport === 'adb'/)
  assert.doesNotMatch(code, /checksumRoute[^}]*zip-pull/)
  assert.match(code, /verify: 'size', bytes: out\.size/)
})

// --- an attempt that lost ownership must not touch the job ------------------------------------------

/** Models the old attempt's process-level view after something else ended it and a newer attempt took the job over. */
function handOverToNewerAttempt(r: Rig, id = 'dl-1'): void {
  const store = r.sb.runner.store
  store.endAttempt(id, 1, 'interrupted', 'app-quit', 1)
  store.update(id, { state: 'interrupted' })
  store.update(id, { state: 'queued' })
  store.update(id, { state: 'running', attempts: 2, deviceConn: 'USB-A' })
  store.beginAttempt({ jobId: id, n: 2, startedAt: 2, deviceConn: 'USB-A', tempPath: null })
}

for (const point of ['transferred', 'published'] as const) {
  test(`stale result at the ${point === 'published' ? 'completion' : 'staging'} commit never fails or closes a newer attempt`, async () => {
    const r = rig({ boundary: p => { if (p === point) handOverToNewerAttempt(r) } })
    await r.sb.runner.start(spec(r, 'required'), opts())
    const job = r.sb.runner.store.get('dl-1')!
    assert.equal(job.state, 'running', 'the newer attempt still owns the job')
    assert.equal(job.attempts, 2)
    assert.equal(job.failureCode, null)
    const att = r.sb.runner.store.attempts('dl-1')
    assert.equal(att[1].outcome ?? null, null, 'the newer attempt row is still open')
    r.sb.cleanup()
  })
}

// --- individual adb push, no conflict -------------------------------------------------------------

const UP = bytes(600, 7)
const REMOTE_DEST = '/sdcard/Download/up file.bin'
interface PushRig extends Rig { local: string; files: Map<string, { data: Buffer; mtime: number }> }
function pushRig(env: Parameters<typeof sandbox>[0] = {}, seam = true): PushRig {
  const r = rig(env, seam)
  const local = path.join(r.sb.root, 'up.bin')
  fs.writeFileSync(local, UP)
  return { ...r, local, files: r.sb.transport.phones.get('USB-A')!.files }
}
const pushSpec = (r: PushRig, policy: VerifyPolicy | undefined, id = 'ul-1', destPath = REMOTE_DEST) =>
  ({ id, kind: 'push' as const, ctx: A, sourcePath: r.local, destPath, verifyPolicy: policy })
const remoteLeft = (r: PushRig): string[] => [...r.files.keys()].filter(k => k.includes('.droidwire-'))
const pOutcomes = (r: PushRig, id = 'ul-1'): string[] => r.sb.runner.store.verificationHistory(id).map(v => `${v.phase}:${v.outcome}`).sort()

for (const policy of POLICIES) {
  test(`push ${policy}: verified staging and published copies complete the job`, async () => {
    const r = pushRig()
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.equal(job.verify, 'size')
    assert.deepEqual(r.files.get(REMOTE_DEST)!.data, UP)
    assert.deepEqual(remoteLeft(r), [])
    assert.deepEqual(pOutcomes(r), ['published:verified', 'staging:verified'])
    for (const v of r.sb.runner.store.verificationHistory('ul-1')) assert.equal(v.digest, sha256(UP))
    r.sb.cleanup()
  })

  test(`push ${policy}: same-size corruption of the staged phone copy fails and nothing is published`, async () => {
    const r = pushRig({ boundary: p => { if (p === 'transferred') for (const [k, f] of r.files) if (k.includes('.part')) f.data = bytes(600, 9) } })
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.equal(r.files.has(REMOTE_DEST), false)
    assert.deepEqual(remoteLeft(r), [])
    assert.deepEqual(pOutcomes(r), ['staging:mismatch'])
    r.sb.cleanup()
  })

  test(`push ${policy}: Mac source changes while hashing: source-changed, nothing published`, async () => {
    const r = pushRig()
    r.fc.onHash = () => { fs.utimesSync(r.local, 4000, 4000) }
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'source-changed')
    assert.equal(r.files.has(REMOTE_DEST), false)
    assert.deepEqual(remoteLeft(r), [])
    r.sb.cleanup()
  })

  test(`push ${policy}: staged phone copy changes while hashing: checksum-mismatch, nothing published`, async () => {
    const r = pushRig()
    r.fc.onHash = () => { for (const [k, f] of r.files) if (k.includes('.part')) f.mtime = 999 }
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.equal(r.files.has(REMOTE_DEST), false)
    assert.deepEqual(remoteLeft(r), [])
    r.sb.cleanup()
  })

  test(`push ${policy}: the published phone file corrupted after the move fails and is kept`, async () => {
    const r = pushRig({ boundary: p => { if (p === 'published') r.files.get(REMOTE_DEST)!.data = bytes(600, 9) } })
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.deepEqual(r.files.get(REMOTE_DEST)!.data, bytes(600, 9), 'never deleted automatically')
    assert.deepEqual(pOutcomes(r), ['published:mismatch', 'staging:verified'])
    r.sb.cleanup()
  })

  test(`push ${policy}: the published phone file changing during its own hash is a failure, never downgraded`, async () => {
    const r = pushRig()
    let n = 0
    r.fc.onHash = () => { if (++n === 2) r.files.get(REMOTE_DEST)!.mtime = 4242 }
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.ok(r.files.has(REMOTE_DEST))
    assert.deepEqual(pOutcomes(r), ['published:changed', 'staging:verified'])
    r.sb.cleanup()
  })

  test(`push ${policy}: the published check never reads the Mac source again`, async () => {
    const r = pushRig({ boundary: p => { if (p === 'published') { fs.writeFileSync(r.local, bytes(600, 99)); fs.utimesSync(r.local, 1, 1) } } })
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.state, 'completed', 'only the phone file is compared with the staging digest')
    r.sb.cleanup()
  })

  test(`push ${policy}: a file appearing at the phone destination before the move is never overwritten`, async () => {
    const r = pushRig({ boundary: p => { if (p === 'prepublish') r.files.set(REMOTE_DEST, { data: Buffer.from('someone else'), mtime: 1 }) } })
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    assert.equal(job.failureCode, 'dest-appeared')
    assert.equal(r.files.get(REMOTE_DEST)!.data.toString(), 'someone else')
    assert.deepEqual(remoteLeft(r), [])
    r.sb.cleanup()
  })

  test(`push ${policy}: cancel before the move and quit while hashing publish nothing`, async () => {
    const ac = new AbortController()
    const r = pushRig({ boundary: p => { if (p === 'finalizing') ac.abort() } })
    const job = await r.sb.runner.start(pushSpec(r, policy), opts(ac.signal))
    assert.equal(job.failureCode, 'cancelled')
    assert.equal(r.files.has(REMOTE_DEST), false)
    assert.deepEqual(remoteLeft(r), [])
    r.sb.cleanup()

    const q = pushRig()
    q.fc.mode = 'hang'
    const ac2 = new AbortController()
    q.fc.onHash = () => { setTimeout(() => { q.sb.runner.shutdown(); ac2.abort() }, 20) }
    const j2 = await q.sb.runner.start(pushSpec(q, policy), opts(ac2.signal))
    assert.equal(j2.state, 'interrupted')
    assert.equal(j2.failureCode, 'app-quit')
    assert.equal(q.files.has(REMOTE_DEST), false)
    // Quit leaves the phone temp in place by design (as for off jobs); the row still names it so the next attempt clears it
    assert.deepEqual(remoteLeft(q), [q.sb.runner.store.get('ul-1')!.tempPath])
    q.sb.cleanup()
  })

  test(`push ${policy}: a hung phone hash is aborted promptly`, async () => {
    const r = pushRig()
    r.fc.mode = 'hang'
    const ac = new AbortController()
    r.fc.onHash = () => { setTimeout(() => ac.abort(), 20) }
    const t0 = Date.now()
    const job = await r.sb.runner.start(pushSpec(r, policy), opts(ac.signal))
    assert.ok(Date.now() - t0 < 2000)
    assert.equal(job.state, 'cancelled')
    assert.equal(r.files.has(REMOTE_DEST), false)
    assert.deepEqual(remoteLeft(r), [])
    r.sb.cleanup()
  })

  test(`push ${policy}: staging-only proof after a crash is interrupted by recovery, published phone file kept`, async () => {
    const r = pushRig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
    await assert.rejects(r.sb.runner.start(pushSpec(r, policy), opts()), SimulatedCrash)
    r.sb.relaunch({})
    r.sb.runner.recover()
    assert.equal(r.sb.runner.store.get('ul-1')!.state, 'interrupted')
    assert.ok(r.files.has(REMOTE_DEST))
    r.sb.cleanup()
  })
}

for (const mode of ['tool-missing', 'throw'] as const) {
  test(`push required: ${mode} fails checksum-unavailable, nothing published`, async () => {
    const r = pushRig()
    r.fc.mode = mode
    const job = await r.sb.runner.start(pushSpec(r, 'required'), opts())
    assert.equal(job.failureCode, 'checksum-unavailable')
    assert.equal(r.files.has(REMOTE_DEST), false)
    assert.deepEqual(remoteLeft(r), [])
    r.sb.cleanup()
  })

  test(`push best-effort: ${mode} completes size-only with truthful evidence`, async () => {
    const r = pushRig()
    r.fc.mode = mode
    const job = await r.sb.runner.start(pushSpec(r, 'best-effort'), opts())
    assert.equal(job.state, 'completed')
    assert.deepEqual(pOutcomes(r), ['published:skipped', `staging:${mode === 'throw' ? 'failed' : 'unavailable'}`])
    assert.deepEqual(r.files.get(REMOTE_DEST)!.data, UP)
    r.sb.cleanup()
  })
}

test('push: the tool vanishing only for the published check fails required, size-only for best-effort', async () => {
  for (const policy of POLICIES) {
    const r = pushRig()
    let n = 0
    r.fc.onHash = () => { if (++n === 2) r.fc.mode = 'tool-missing' }
    const job = await r.sb.runner.start(pushSpec(r, policy), opts())
    if (policy === 'required') {
      assert.equal(job.failureCode, 'checksum-unavailable')
      assert.ok(r.files.has(REMOTE_DEST), 'published file kept')
    } else {
      assert.equal(job.state, 'completed')
      assert.deepEqual(pOutcomes(r), ['published:unavailable', 'staging:verified'])
    }
    r.sb.cleanup()
  }
})

test('push: a destination path the hash tool cannot address is a failed check, never verified', async () => {
  for (const policy of POLICIES) {
    const r = pushRig()
    const hostile = '/sdcard/Download/a\\b.bin'
    const job = await r.sb.runner.start(pushSpec(r, policy, 'ul-1', hostile), opts())
    if (policy === 'required') assert.equal(job.failureCode, 'checksum-unavailable')
    else { assert.equal(job.state, 'completed'); assert.deepEqual(pOutcomes(r), ['published:failed', 'staging:verified']) }
    r.sb.cleanup()
  }
})

test('push required without a seam fails before any upload; best-effort completes size-only', async () => {
  const r = pushRig({}, false)
  const job = await r.sb.runner.start(pushSpec(r, 'required'), opts())
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.deepEqual(r.sb.transport.log.filter(l => l.startsWith('push')), [])
  const b = pushRig({}, false)
  const done = await b.sb.runner.start(pushSpec(b, 'best-effort'), opts())
  assert.equal(done.state, 'completed')
  assert.deepEqual(pOutcomes(b), ['published:skipped', 'staging:unavailable'])
  r.sb.cleanup(); b.sb.cleanup()
})

test('push default off: seam untouched, no evidence', async () => {
  const r = pushRig()
  const job = await r.sb.runner.start(pushSpec(r, undefined), opts())
  assert.equal(job.state, 'completed')
  assert.deepEqual(r.fc.calls, { stat: 0, hash: 0, adapters: 0 })
  assert.deepEqual(r.sb.runner.store.verificationHistory('ul-1'), [])
  r.sb.cleanup()
})

for (const point of ['transferred', 'published'] as const) {
  test(`push: stale result at the ${point === 'published' ? 'completion' : 'staging'} commit never fails or closes a newer attempt`, async () => {
    const r = pushRig({ boundary: p => { if (p === point) handOverToNewerAttempt(r as unknown as Rig, 'ul-1') } })
    await r.sb.runner.start(pushSpec(r, 'required'), opts())
    const job = r.sb.runner.store.get('ul-1')!
    assert.equal(job.state, 'running')
    assert.equal(job.attempts, 2)
    assert.equal(r.sb.runner.store.attempts('ul-1')[1].outcome ?? null, null)
    r.sb.cleanup()
  })
}

// Ownership lost while the hash is running (QA gap): every guarded failure path leaves the newer attempt alone

for (const [name, nth, tweak] of [
  ['staging tool missing', 1, (r: PushRig) => { r.fc.mode = 'tool-missing' }],
  ['published mismatch', 2, (r: PushRig) => { r.files.get(REMOTE_DEST)!.data = bytes(600, 9) }],
  ['published change', 2, (r: PushRig) => { r.files.get(REMOTE_DEST)!.mtime = 4242 }],
  ['published tool missing', 2, (r: PushRig) => { r.fc.mode = 'tool-missing' }],
] as const) {
  test(`push required: ${name} after ownership moved to a newer attempt writes nothing`, async () => {
    const r = pushRig()
    let n = 0
    r.fc.onHash = () => { if (++n === nth) { handOverToNewerAttempt(r as unknown as Rig, 'ul-1'); tweak(r) } }
    await r.sb.runner.start(pushSpec(r, 'required'), opts())
    const job = r.sb.runner.store.get('ul-1')!
    assert.equal(job.state, 'running')
    assert.equal(job.attempts, 2)
    assert.equal(job.failureCode, null)
    assert.equal(r.sb.runner.store.attempts('ul-1')[1].outcome ?? null, null)
    r.sb.cleanup()
  })
}
