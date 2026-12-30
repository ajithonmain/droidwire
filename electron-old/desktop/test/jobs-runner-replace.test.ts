import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { SimulatedCrash } from '../src/main/jobs/runner.ts'
import type { VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, opts, sandbox, type FakePhone, type Sandbox } from './jobs-harness.ts'

// F01 checksum pipeline, replace conflicts. The approved original stays parked from the moment the new file is published
// until the policy's completion conditions are met (atomic commitComplete); only then is it released. Failures keep both
// files and name them. Hashing goes through an injected fake executor.

const POLICIES: VerifyPolicy[] = ['best-effort', 'required']
const ORIG = 'approved original'
const REMOTE = '/sdcard/DCIM/photo.jpg'
const DATA = bytes(4096)
const UP = bytes(600, 7)
const RDEST = '/sdcard/Download/up file.bin'
const RASIDE = '/sdcard/Download/.droidwire-replaced-ul-1-1'

interface Rig { sb: Sandbox; fc: FakeChecksum; dest: string; aside: string; local: string; files: FakePhone['files'] }
function rig(env: Parameters<typeof sandbox>[0] = {}): Rig {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: DATA, mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  const fc = new FakeChecksum(sb.transport)
  sb.transport.checksum = fc
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, UP)
  const dest = path.join(sb.downloads, 'photo.jpg')
  return { sb, fc, dest, aside: path.join(sb.downloads, '.droidwire-replaced-dl-1-1'), local, files: phone.files }
}
const pull = (r: Rig, policy: VerifyPolicy | undefined) => ({ id: 'dl-1', kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: r.dest, verifyPolicy: policy })
const push = (r: Rig, policy: VerifyPolicy | undefined) => ({ id: 'ul-1', kind: 'push' as const, ctx: A, sourcePath: r.local, destPath: RDEST, verifyPolicy: policy })
const withOrig = (r: Rig): void => { fs.writeFileSync(r.dest, ORIG); fs.utimesSync(r.dest, 1000, 1000) }
const withRemoteOrig = (r: Rig): void => { r.files.set(RDEST, { data: Buffer.from(ORIG), mtime: 5 }) }
const names = (r: Rig): string[] => fs.readdirSync(r.sb.downloads).sort()
const row = (r: Rig, id: string) => r.sb.runner.store.get(id)!
const outcomes = (r: Rig, id: string): string[] => r.sb.runner.store.verificationHistory(id).map(v => `${v.phase}:${v.outcome}`).sort()

// --- pull -----------------------------------------------------------------------------------------

for (const policy of POLICIES) {
  test(`pull replace ${policy}: verified replacement completes and only then releases the original`, async () => {
    const seen: string[] = []
    const r = rig({
      boundary: p => {
        if (p === 'verified' || p === 'committed') {
          seen.push(`${p}:${fs.existsSync(r.aside)}:${row(r, 'dl-1').state}:${row(r, 'dl-1').backupPath === null ? 'nopath' : 'path'}`)
        }
      },
    })
    withOrig(r)
    const job = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.deepEqual(seen, ['verified:true:finalizing:path', 'committed:true:completed:path'], 'original parked and named through the check and the commit')
    assert.deepEqual(names(r), ['photo.jpg'], 'released afterwards')
    assert.equal(job.backupPath, null)
    assert.deepEqual(outcomes(r, 'dl-1'), ['published:verified', 'staging:verified'])
    r.sb.cleanup()
  })

  test(`pull replace ${policy}: a corrupt published replacement fails and keeps both files, named`, async () => {
    const r = rig({ boundary: p => { if (p === 'published') fs.writeFileSync(path.join(r.sb.downloads, 'photo.jpg'), bytes(4096, 9)) } })
    withOrig(r)
    const job = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.deepEqual(fs.readFileSync(r.dest), bytes(4096, 9), 'failed copy never deleted')
    assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG, 'original kept')
    assert.equal(job.backupPath, r.aside)
    assert.ok((job.failureMessage ?? '').includes(r.aside))
    r.sb.cleanup()
  })

  test(`pull replace ${policy}: staging mismatch never touches the original`, async () => {
    const r = rig({ boundary: p => { if (p === 'transferred') fs.writeFileSync(row(r, 'dl-1').tempPath!, bytes(4096, 9)) } })
    withOrig(r)
    const job = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.equal(fs.readFileSync(r.dest, 'utf8'), ORIG)
    assert.deepEqual(names(r), ['photo.jpg'])
    r.sb.cleanup()
  })

  test(`pull replace ${policy}: cancel before publication and a collision leave the original or the other file alone`, async () => {
    const ac = new AbortController()
    const a = rig({ boundary: p => { if (p === 'finalizing') ac.abort() } })
    withOrig(a)
    const j = await a.sb.runner.start(pull(a, policy), opts(ac.signal))
    assert.equal(j.failureCode, 'cancelled')
    assert.equal(fs.readFileSync(a.dest, 'utf8'), ORIG)
    assert.deepEqual(names(a), ['photo.jpg'])
    a.sb.cleanup()

    const b = rig({ boundary: p => { if (p === 'prepublish') { fs.writeFileSync(path.join(b.sb.downloads, 'photo.jpg'), 'someone else'); fs.utimesSync(b.dest, 2000, 2000) } } })
    withOrig(b)
    const k = await b.sb.runner.start(pull(b, policy), opts())
    assert.equal(k.failureCode, 'dest-changed')
    assert.equal(fs.readFileSync(b.dest, 'utf8'), 'someone else')
    assert.deepEqual(names(b), ['photo.jpg'], 'nothing left parked')
    assert.equal(k.backupPath, null)
    b.sb.cleanup()
  })

  test(`pull replace ${policy}: cancel and quit during the published check keep both files, named`, async () => {
    for (const quit of [false, true]) {
      const ac = new AbortController()
      const r = rig({ boundary: p => { if (p === 'published') { if (quit) r.sb.runner.shutdown(); ac.abort() } } })
      withOrig(r)
      const job = await r.sb.runner.start(pull(r, policy), opts(ac.signal))
      assert.equal(job.state, quit ? 'interrupted' : 'failed')
      assert.deepEqual(fs.readFileSync(r.dest), DATA)
      assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
      assert.equal(job.backupPath, r.aside)
      r.sb.cleanup()
    }
  })

  test(`pull replace ${policy}: a store throw at the completion commit keeps both files, named`, async () => {
    const r = rig()
    withOrig(r)
    r.sb.runner.store.commitComplete = () => { throw new Error('SQLITE_BUSY') }
    const job = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.match(job.failureMessage ?? '', /SQLITE_BUSY/)
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
    assert.equal(job.backupPath, r.aside)
    assert.ok((job.failureMessage ?? '').includes(r.aside))
    r.sb.cleanup()
  })

  test(`pull replace ${policy}: a release that fails leaves a completed job that names the kept original`, async () => {
    const r = rig({ boundary: p => { if (p === 'committed') { fs.rmSync(path.join(r.sb.downloads, '.droidwire-replaced-dl-1-1')); fs.mkdirSync(r.aside) } } })
    withOrig(r)
    const job = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.equal(job.backupPath, r.aside)
    assert.match(job.failureMessage ?? '', /Completed\. The original is kept as/)
    assert.ok(fs.existsSync(r.aside))
    r.sb.cleanup()
  })
}

test('pull replace required: unavailable hashing fails before publication and leaves the original', async () => {
  const r = rig()
  withOrig(r)
  r.fc.mode = 'tool-missing'
  const job = await r.sb.runner.start(pull(r, 'required'), opts())
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.equal(fs.readFileSync(r.dest, 'utf8'), ORIG)
  assert.deepEqual(names(r), ['photo.jpg'])
  r.sb.cleanup()
})

test('push replace required: the tool vanishing for the published check keeps both files', async () => {
  const r = rig()
  withRemoteOrig(r)
  let n = 0
  r.fc.onHash = () => { if (++n === 2) r.fc.mode = 'tool-missing' }
  const job = await r.sb.runner.start(push(r, 'required'), opts())
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.deepEqual(r.files.get(RDEST)!.data, UP)
  assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
  assert.equal(job.backupPath, RASIDE)
  r.sb.cleanup()
})

test('pull replace best-effort: explicit size-only fallback completes and then releases the original', async () => {
  for (const mode of ['tool-missing', 'throw'] as const) {
    const r = rig()
    withOrig(r)
    r.fc.mode = mode
    const job = await r.sb.runner.start(pull(r, 'best-effort'), opts())
    assert.equal(job.state, 'completed')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.deepEqual(names(r), ['photo.jpg'])
    assert.deepEqual(outcomes(r, 'dl-1'), ['published:skipped', `staging:${mode === 'throw' ? 'failed' : 'unavailable'}`])
    r.sb.cleanup()
  }
})

for (const policy of POLICIES) {
  for (const point of ['aside', 'linked', 'published', 'verified', 'committed', 'released']) {
    test(`pull replace ${policy}: crash at ${point} is recovered conservatively`, async () => {
      const r = rig({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
      withOrig(r)
      await assert.rejects(r.sb.runner.start(pull(r, policy), opts()), SimulatedCrash)
      r.sb.relaunch({})
      r.sb.runner.recover()
      const job = row(r, 'dl-1')
      if (point === 'aside') {
        assert.equal(job.state, 'interrupted')
        assert.equal(fs.readFileSync(r.dest, 'utf8'), ORIG, 'original put back')
        assert.deepEqual(names(r), ['photo.jpg'])
      } else if (point === 'committed') {
        assert.equal(job.state, 'completed')
        assert.deepEqual(fs.readFileSync(r.dest), DATA)
        assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG, 'not deleted by recovery')
        assert.equal(job.backupPath, r.aside, 'named again')
      } else if (point === 'released') {
        assert.equal(job.state, 'completed')
        assert.deepEqual(names(r), ['photo.jpg'])
        assert.equal(job.backupPath, null)
      } else {
        assert.equal(job.state, 'interrupted', 'never completed from proof alone')
        assert.deepEqual(fs.readFileSync(r.dest), DATA)
        assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
        assert.equal(job.backupPath, r.aside)
        assert.ok((job.failureMessage ?? '').includes(r.aside))
      }
      r.sb.cleanup()
    })
  }

  test(`pull replace ${policy}: a retry after an interrupted replace never overwrites or forgets the kept original`, async () => {
    // Wave 40 (R1): the verified staging copy and its published file are kept for a recheck, so the restart is refused
    // before it can bump the attempt or clear the proof (it used to fail with dest-changed after destroying both).
    const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
    withOrig(r)
    await assert.rejects(r.sb.runner.start(pull(r, policy), opts()), SimulatedCrash)
    r.sb.relaunch({})
    r.sb.runner.recover()
    const before = r.sb.runner.store.get('dl-1')!
    await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), /recheck/i)
    const after = r.sb.runner.store.get('dl-1')!
    assert.equal(after.state, 'interrupted')
    assert.equal(after.attempts, before.attempts)
    assert.equal(after.publishProof, before.publishProof)
    assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
    assert.equal(after.backupPath, r.aside)
    assert.deepEqual(fs.readFileSync(r.dest), DATA, 'published copy untouched, not silently adopted')
    r.sb.cleanup()
  })
}

// --- push -----------------------------------------------------------------------------------------

for (const policy of POLICIES) {
  test(`push replace ${policy}: verified replacement completes and only then releases the original`, async () => {
    const seen: string[] = []
    const r = rig({
      boundary: p => {
        if (p === 'verified' || p === 'committed') seen.push(`${p}:${r.files.has(RASIDE)}:${row(r, 'ul-1').state}`)
      },
    })
    withRemoteOrig(r)
    const job = await r.sb.runner.start(push(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.deepEqual(r.files.get(RDEST)!.data, UP)
    assert.deepEqual(seen, ['verified:true:finalizing', 'committed:true:completed'])
    assert.equal(r.files.has(RASIDE), false, 'released afterwards')
    assert.deepEqual(outcomes(r, 'ul-1'), ['published:verified', 'staging:verified'])
    r.sb.cleanup()
  })

  test(`push replace ${policy}: a corrupt published replacement fails and keeps both files, named`, async () => {
    const r = rig({ boundary: p => { if (p === 'published') r.files.get(RDEST)!.data = bytes(600, 9) } })
    withRemoteOrig(r)
    const job = await r.sb.runner.start(push(r, policy), opts())
    assert.equal(job.failureCode, 'checksum-mismatch')
    assert.deepEqual(r.files.get(RDEST)!.data, bytes(600, 9))
    assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
    assert.equal(job.backupPath, RASIDE)
    assert.ok((job.failureMessage ?? '').includes(RASIDE))
    r.sb.cleanup()
  })

  test(`push replace ${policy}: staging failure and collision never touch the original`, async () => {
    const a = rig({ boundary: p => { if (p === 'transferred') for (const [k, f] of a.files) if (k.includes('.part')) f.data = bytes(600, 9) } })
    withRemoteOrig(a)
    const j = await a.sb.runner.start(push(a, policy), opts())
    assert.equal(j.failureCode, 'checksum-mismatch')
    assert.equal(a.files.get(RDEST)!.data.toString(), ORIG)
    assert.equal(a.files.has(RASIDE), false)
    a.sb.cleanup()

    const b = rig({ boundary: p => { if (p === 'prepublish') b.files.get(RDEST)!.mtime = 777 } })
    withRemoteOrig(b)
    const k = await b.sb.runner.start(push(b, policy), opts())
    assert.equal(k.failureCode, 'dest-changed')
    assert.equal(b.files.get(RDEST)!.data.toString(), ORIG, 'their file put back')
    assert.equal(b.files.has(RASIDE), false)
    b.sb.cleanup()
  })

  test(`push replace ${policy}: cancel and quit during the published check keep both files, named`, async () => {
    for (const quit of [false, true]) {
      const ac = new AbortController()
      const r = rig({ boundary: p => { if (p === 'published') { if (quit) r.sb.runner.shutdown(); ac.abort() } } })
      withRemoteOrig(r)
      const job = await r.sb.runner.start(push(r, policy), opts(ac.signal))
      assert.equal(job.state, quit ? 'interrupted' : 'failed')
      assert.deepEqual(r.files.get(RDEST)!.data, UP)
      assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
      assert.equal(job.backupPath, RASIDE)
      r.sb.cleanup()
    }
  })

  test(`push replace ${policy}: a store throw at the completion commit keeps both files, named`, async () => {
    const r = rig()
    withRemoteOrig(r)
    r.sb.runner.store.commitComplete = () => { throw new Error('SQLITE_BUSY') }
    const job = await r.sb.runner.start(push(r, policy), opts())
    assert.equal(job.state, 'failed')
    assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
    assert.equal(job.backupPath, RASIDE)
    r.sb.cleanup()
  })

  test(`push replace ${policy}: a release that did not take leaves a completed job naming the kept original`, async () => {
    const r = rig()
    withRemoteOrig(r)
    r.sb.transport.hooks.keepOnRemove = p => p === RASIDE
    const job = await r.sb.runner.start(push(r, policy), opts())
    assert.equal(job.state, 'completed')
    assert.equal(job.backupPath, RASIDE)
    assert.match(job.failureMessage ?? '', /Completed\. The original is kept as/)
    r.sb.cleanup()
  })

  test(`push replace ${policy}: a retry after an interrupted replace never overwrites the kept original`, async () => {
    const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
    withRemoteOrig(r)
    await assert.rejects(r.sb.runner.start(push(r, policy), opts()), SimulatedCrash)
    r.sb.relaunch({})
    r.sb.runner.recover()
    assert.equal(row(r, 'ul-1').state, 'interrupted')
    assert.ok((row(r, 'ul-1').failureMessage ?? '').includes(RASIDE))
    const again = await r.sb.runner.restart('ul-1', {}, opts())
    assert.equal(again.failureCode, 'dest-changed')
    assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
    assert.deepEqual(r.files.get(RDEST)!.data, UP)
    r.sb.cleanup()
  })
}

test('push replace required: unavailable hashing fails before publication and leaves the original', async () => {
  const r = rig()
  withRemoteOrig(r)
  r.fc.mode = 'tool-missing'
  const job = await r.sb.runner.start(push(r, 'required'), opts())
  assert.equal(job.failureCode, 'checksum-unavailable')
  assert.equal(r.files.get(RDEST)!.data.toString(), ORIG)
  assert.equal(r.files.has(RASIDE), false)
  r.sb.cleanup()
})

test('push replace best-effort: explicit size-only fallback completes and releases the original', async () => {
  const r = rig()
  withRemoteOrig(r)
  r.fc.mode = 'tool-missing'
  const job = await r.sb.runner.start(push(r, 'best-effort'), opts())
  assert.equal(job.state, 'completed')
  assert.deepEqual(r.files.get(RDEST)!.data, UP)
  assert.equal(r.files.has(RASIDE), false)
  r.sb.cleanup()
})

for (const policy of POLICIES) {
  for (const point of ['aside', 'verified', 'committed']) {
    test(`push replace ${policy}: crash at ${point} is recovered conservatively`, async () => {
      const r = rig({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
      withRemoteOrig(r)
      await assert.rejects(r.sb.runner.start(push(r, policy), opts()), SimulatedCrash)
      r.sb.relaunch({})
      r.sb.runner.recover()
      const job = row(r, 'ul-1')
      if (point === 'committed') {
        // Known limit: the commit already cleared the row's path and recovery cannot stat the phone synchronously
        assert.equal(job.state, 'completed')
        assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG, 'kept on the phone, not deleted')
        assert.equal(job.backupPath, RASIDE, 'still named across the crash: the commit no longer clears it')
      } else {
        assert.equal(job.state, 'interrupted')
        assert.ok((job.failureMessage ?? '').includes(RASIDE))
        assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
        if (point === 'aside') {
          // the next attempt restores the parked original first, then replaces it normally
          const done = await r.sb.runner.restart('ul-1', {}, opts())
          assert.equal(done.state, 'completed')
          assert.deepEqual(r.files.get(RDEST)!.data, UP)
        }
      }
      r.sb.cleanup()
    })
  }
}

// --- ownership in the generic catch -----------------------------------------------------------------

test('an error thrown by a transfer that lost the job to a newer attempt neither fails it nor removes its temp', async () => {
  const r = rig()
  const newerTemp = path.join(r.sb.downloads, '.droidwire-dl-1-a2.part')
  r.sb.transport.hooks.mid = () => {
    const st = r.sb.runner.store
    st.endAttempt('dl-1', 1, 'interrupted', 'app-quit', 1)
    st.update('dl-1', { state: 'interrupted' })
    st.update('dl-1', { state: 'queued' })
    fs.writeFileSync(newerTemp, 'newer attempt data')
    st.update('dl-1', { state: 'running', attempts: 2, deviceConn: 'USB-A', tempPath: newerTemp })
    st.beginAttempt({ jobId: 'dl-1', n: 2, startedAt: 2, deviceConn: 'USB-A', tempPath: newerTemp })
    throw new Error('boom')
  }
  await r.sb.runner.start(pull(r, undefined), opts())
  const job = row(r, 'dl-1')
  assert.equal(job.state, 'running')
  assert.equal(job.attempts, 2)
  assert.equal(job.failureCode, null)
  assert.ok(fs.existsSync(newerTemp), "the newer attempt's temp is untouched")
  assert.equal(r.sb.runner.store.attempts('dl-1')[1].outcome ?? null, null)
  r.sb.cleanup()
})
