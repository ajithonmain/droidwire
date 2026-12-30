import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileProof, KEPT_PUBLISHED_REFUSAL, RestartRefused, SimulatedCrash } from '../src/main/jobs/runner.ts'
import type { JobRecord, VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, opts, sandbox, type FakePhone, type Sandbox } from './jobs-harness.ts'

// Wave 40. R1: a restart, requeue or run must not bump the attempt or clear the publish proof of an interrupted
// checksum-policy pull whose published file is still the one this attempt wrote and whose staging copy was verified
// (the future recheck operation needs exactly that state). R7: a delayed release of the retained original deletes it
// only when it is still the approved original (regular file, no symlink, recorded fingerprint).

const POLICIES: VerifyPolicy[] = ['best-effort', 'required']
const REMOTE = '/sdcard/DCIM/photo.jpg'
const RDEST = '/sdcard/Download/up file.bin'
const RASIDE = '/sdcard/Download/.droidwire-replaced-ul-1-1'
const ORIG = 'approved original'
const DATA = bytes(4096)

interface Rig { sb: Sandbox; dest: string; aside: string; local: string; files: FakePhone['files'] }
function rig(env: Parameters<typeof sandbox>[0] = {}): Rig {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: DATA, mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  sb.transport.checksum = new FakeChecksum(sb.transport)
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(600, 7))
  return { sb, dest: path.join(sb.downloads, 'photo.jpg'), aside: path.join(sb.downloads, '.droidwire-replaced-dl-1-1'), local, files: phone.files }
}
const pull = (r: Rig, policy: VerifyPolicy | undefined, id = 'dl-1') => ({ id, kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: r.dest, verifyPolicy: policy })
const push = (r: Rig, policy: VerifyPolicy | undefined) => ({ id: 'ul-1', kind: 'push' as const, ctx: A, sourcePath: r.local, destPath: RDEST, verifyPolicy: policy })
const withOrig = (r: Rig): void => { fs.writeFileSync(r.dest, ORIG); fs.utimesSync(r.dest, 1000, 1000) }
const withRemoteOrig = (r: Rig): void => { r.files.set(RDEST, { data: Buffer.from(ORIG), mtime: 5 }) }
const row = (r: Rig, id = 'dl-1'): JobRecord => r.sb.runner.store.get(id) as JobRecord

/** True when the restart was not stopped by the recheck guard (it may succeed or fail for any other reason). */
async function notGuarded(r: Rig): Promise<boolean> {
  try { await r.sb.runner.restart('dl-1', {}, opts()) } catch (e) { return !(e instanceof RestartRefused && /recheck/i.test(e.message)) }
  return true
}

/** Crash after the file was published but before the published check, then a relaunch recovery: interrupted. */
async function interruptedAfterPublish(policy: VerifyPolicy, replace: boolean): Promise<Rig> {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  if (replace) withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, policy), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  assert.equal(row(r).state, 'interrupted')
  r.sb.transport.log.length = 0 // the original attempt's pull is history; only commands after recovery matter
  return r
}

/** Everything the future recheck depends on, captured so a refusal can be shown to change none of it. */
function snapshot(r: Rig, id = 'dl-1') {
  const j = row(r, id)
  const st = r.sb.runner.store
  return {
    row: { state: j.state, attempts: j.attempts, publishProof: j.publishProof, backupPath: j.backupPath, tempPath: j.tempPath, failureCode: j.failureCode, failureMessage: j.failureMessage, finishedAt: j.finishedAt, bytesDone: j.bytesDone, deviceConn: j.deviceConn, deviceId: j.deviceId },
    evidence: st.verificationHistory(id),
    attempts: st.attempts(id),
    dest: fs.existsSync(j.destPath) ? { bytes: fs.readFileSync(j.destPath).toString('hex'), proof: fileProof(j.destPath) } : null,
    backup: j.backupPath && fs.existsSync(j.backupPath) ? fs.readFileSync(j.backupPath, 'utf8') : null,
  }
}

// --- R1: the recheck state survives restart, requeue and run -----------------------------------------------

for (const policy of POLICIES) {
  for (const replace of [false, true]) {
    const tag = `${policy}${replace ? ' with a replaced original' : ''}`
    test(`${tag}: restart is refused truthfully and the interrupted attempt is preserved exactly`, async () => {
      const r = await interruptedAfterPublish(policy, replace)
      const before = snapshot(r)
      assert.notEqual(before.row.publishProof, null)
      assert.equal(before.evidence.length, 1)
      assert.equal(before.evidence[0].phase, 'staging')
      assert.equal(before.row.backupPath !== null, replace)
      await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), (e: unknown) =>
        e instanceof RestartRefused && e.message === KEPT_PUBLISHED_REFUSAL && /not completed/.test(e.message) && /recheck is needed/.test(e.message) && !/completes?\b|try again|restart it/i.test(e.message))
      assert.deepEqual(snapshot(r), before)
      await assert.rejects(r.sb.runner.prepareRestart('dl-1', {}), RestartRefused)
      assert.deepEqual(snapshot(r), before, 'prepareRestart left the row interrupted, not queued')
      assert.throws(() => r.sb.runner.requeue('dl-1'), /recheck/i)
      assert.deepEqual(snapshot(r), before)
      assert.ok(!r.sb.transport.log.some(l => l.startsWith('pull')), 'no transfer was started after recovery')
      r.sb.cleanup()
    })
  }

  test(`${policy}: run() on a queued row that still carries a kept published attempt does not start an attempt`, async () => {
    const r = await interruptedAfterPublish(policy, true)
    const before = snapshot(r)
    r.sb.runner.store.update('dl-1', { state: 'queued' }) // what an older build's requeue left behind
    r.sb.transport.log.length = 0
    const out = await r.sb.runner.run('dl-1', A, opts())
    assert.equal(out.state, 'interrupted')
    assert.equal(out.attempts, before.row.attempts)
    assert.equal(out.publishProof, before.row.publishProof)
    assert.equal(out.backupPath, before.row.backupPath)
    assert.deepEqual(r.sb.transport.log, [], 'no phone command')
    assert.deepEqual({ ...snapshot(r), row: { ...snapshot(r).row, failureMessage: null } }, { ...before, row: { ...before.row, failureMessage: null } })
    assert.match(out.failureMessage ?? '', /recheck/i)
    r.sb.cleanup()
  })

  test(`${policy}: a second recovery and a relaunch keep the same preserved state`, async () => {
    const r = await interruptedAfterPublish(policy, true)
    const before = snapshot(r)
    r.sb.runner.recover()
    r.sb.relaunch({})
    r.sb.runner.recover()
    assert.deepEqual(snapshot(r), before)
    await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), RestartRefused)
    r.sb.cleanup()
  })
}

test('the guard needs all of: published file is this attempt\'s own file, non-symlink, verified staging evidence', async () => {
  // dest replaced by other content: proof no longer matches, restart is not blocked by the guard
  let r = await interruptedAfterPublish('required', false)
  fs.rmSync(r.dest); fs.writeFileSync(r.dest, 'someone else')
  assert.equal(await notGuarded(r), true)
  r.sb.cleanup()
  // dest missing
  r = await interruptedAfterPublish('required', false)
  fs.rmSync(r.dest)
  const out = await r.sb.runner.restart('dl-1', {}, opts())
  assert.equal(out.attempts, 2)
  r.sb.cleanup()
  // a symlink left at dest pointing at the moved published file is not "the published destination"
  r = await interruptedAfterPublish('required', false)
  const moved = path.join(r.sb.root, 'moved.bin')
  fs.renameSync(r.dest, moved)
  fs.symlinkSync(moved, r.dest)
  assert.equal(fileProof(r.dest), fileProof(moved), 'precondition: fileProof follows the link')
  assert.equal(await notGuarded(r), true)
  assert.equal(fs.readFileSync(moved).length, DATA.length, 'the moved file was never touched')
  r.sb.cleanup()
  // policy off: no evidence, never guarded
  const off = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(off.sb.runner.start(pull(off, undefined), opts()), SimulatedCrash)
  off.sb.relaunch({})
  off.sb.runner.recover()
  assert.equal(await notGuarded(off), true)
  off.sb.cleanup()
})

test('other interrupted jobs still restart normally (crash before publication, ordinary cancel)', async () => {
  for (const point of ['finalizing', 'prepublish']) {
    const r = rig({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
    await assert.rejects(r.sb.runner.start(pull(r, 'required'), opts()), SimulatedCrash)
    r.sb.relaunch({})
    r.sb.runner.recover()
    assert.equal(row(r).state, 'interrupted')
    assert.equal(fs.existsSync(r.dest), false)
    const out = await r.sb.runner.restart('dl-1', {}, opts())
    assert.equal(out.state, 'completed', point)
    assert.equal(out.attempts, 2)
    r.sb.cleanup()
  }
})

test('an attempt that owns the row is never touched by a refused restart (attempt numbers and rows stay put)', async () => {
  const r = await interruptedAfterPublish('required', false)
  const attempts = r.sb.runner.store.attempts('dl-1')
  for (let i = 0; i < 3; i++) await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  assert.deepEqual(r.sb.runner.store.attempts('dl-1'), attempts)
  assert.equal(row(r).attempts, 1)
  r.sb.cleanup()
})

test('failed and cancelled rows are not guarded: they keep their ordinary restart and resume', async () => {
  for (const state of ['failed', 'cancelled'] as const) {
    const r = await interruptedAfterPublish('required', false)
    r.sb.runner.store.update('dl-1', { state })
    assert.equal(await notGuarded(r), true, state)
    r.sb.cleanup()
    const q = await interruptedAfterPublish('required', false)
    q.sb.runner.store.update('dl-1', { state })
    assert.doesNotThrow(() => q.sb.runner.requeue('dl-1'), state)
    q.sb.cleanup()
  }
})

test('run() on a cancelled or failed row with a matching proof does not use the guard; on a queued one it clears stale failure fields', async () => {
  const r = await interruptedAfterPublish('required', false)
  r.sb.runner.store.update('dl-1', { state: 'queued', failureCode: 'cancelled', finishedAt: 1 })
  const out = await r.sb.runner.run('dl-1', A, opts())
  assert.equal(out.state, 'interrupted')
  assert.equal(out.failureCode, null, 'a stale user-cancel code is not left behind')
  assert.equal(out.finishedAt, 1, 'an existing finish time is preserved')
  assert.equal(out.attempts, 1)
  r.sb.cleanup()
})

test('evidence that cannot be read refuses (the safe direction); another connection or identity on the row does not match', async () => {
  const r = await interruptedAfterPublish('required', false)
  const before = snapshot(r)
  const real = r.sb.runner.store.verificationHistory.bind(r.sb.runner.store)
  r.sb.runner.store.verificationHistory = () => { throw new Error('disk I/O error') }
  await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  r.sb.runner.store.verificationHistory = real
  assert.deepEqual(snapshot(r), before)
  // evidence recorded for a different connection or identity is not this attempt's evidence: the guard does not apply
  r.sb.runner.store.update('dl-1', { deviceConn: 'USB-OTHER' })
  assert.equal(await notGuarded(r), true)
  r.sb.cleanup()
})

// --- R7: the delayed release checks the backup's identity --------------------------------------------------

function pullAtCommit(mutate: (r: Rig) => void, policy: VerifyPolicy = 'required'): Promise<Rig> {
  const r = rig({ boundary: p => { if (p === 'committed') mutate(r) } })
  withOrig(r)
  return r.sb.runner.start(pull(r, policy), opts()).then(() => r)
}

for (const policy of POLICIES) {
  test(`pull ${policy}: the approved original is released and the name cleared (regression)`, async () => {
    const r = await pullAtCommit(() => {}, policy)
    assert.equal(row(r).state, 'completed')
    assert.equal(fs.existsSync(r.aside), false)
    assert.equal(row(r).backupPath, null)
    r.sb.cleanup()
  })

  test(`pull ${policy}: a backup swapped for another file is NOT deleted and stays named`, async () => {
    const r = await pullAtCommit(x => { fs.rmSync(x.aside); fs.writeFileSync(x.aside, 'user work, different size and content') }, policy)
    assert.equal(row(r).state, 'completed')
    assert.equal(fs.readFileSync(r.aside, 'utf8'), 'user work, different size and content')
    assert.equal(row(r).backupPath, r.aside)
    assert.match(row(r).failureMessage ?? '', /was not removed/i)
    r.sb.cleanup()
  })
}

test('pull: same size but a different modification time is a different file: kept', async () => {
  const r = await pullAtCommit(x => { fs.utimesSync(x.aside, 5000, 5000) })
  assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
  assert.equal(row(r).backupPath, r.aside)
  r.sb.cleanup()
})

test('pull: a symlink in place of the backup is not followed or removed, and its target is untouched', async () => {
  const victim = { path: '' }
  const r = await pullAtCommit(x => {
    victim.path = path.join(x.sb.root, 'victim.txt')
    fs.writeFileSync(victim.path, ORIG); fs.utimesSync(victim.path, 1000, 1000) // same size and mtime as the approved original
    fs.rmSync(x.aside); fs.symlinkSync(victim.path, x.aside)
  })
  assert.ok(fs.lstatSync(r.aside).isSymbolicLink(), 'the link itself stays')
  assert.equal(fs.readFileSync(victim.path, 'utf8'), ORIG)
  assert.equal(row(r).backupPath, r.aside)
  r.sb.cleanup()
})

test('pull: a directory in place of the backup is kept with its contents', async () => {
  const r = await pullAtCommit(x => { fs.rmSync(x.aside); fs.mkdirSync(x.aside); fs.writeFileSync(path.join(x.aside, 'inner'), 'x') })
  assert.equal(fs.readFileSync(path.join(r.aside, 'inner'), 'utf8'), 'x')
  assert.equal(row(r).backupPath, r.aside)
  r.sb.cleanup()
})

test('pull: a backup that is positively gone just clears the name', async () => {
  const r = await pullAtCommit(x => { fs.rmSync(x.aside) })
  assert.equal(row(r).state, 'completed')
  assert.equal(row(r).backupPath, null)
  r.sb.cleanup()
})

test('pull: a recorded fingerprint of null means identity cannot be proven: kept', async () => {
  const r = rig({ boundary: p => { if (p === 'committed') r.sb.runner.store.update('dl-1', { destFp: null }) } })
  withOrig(r)
  await r.sb.runner.start(pull(r, 'required'), opts())
  assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
  assert.equal(row(r).backupPath, r.aside)
  r.sb.cleanup()
})

test('pull: crash after the commit, recovery, and a later swapped backup are all still protected by name', async () => {
  const r = rig({ boundary: p => { if (p === 'committed') throw new SimulatedCrash(p) } })
  withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  assert.equal(row(r).backupPath, r.aside)
  fs.rmSync(r.aside); fs.writeFileSync(r.aside, 'other')
  r.sb.runner.recover()
  assert.equal(fs.readFileSync(r.aside, 'utf8'), 'other')
  assert.equal(row(r).backupPath, r.aside)
  await assert.rejects(r.sb.runner.dismiss('dl-1'), /still holds your original/)
  r.sb.cleanup()
})

// push: the existing transport reports a fingerprint only for a regular file (stat without -L, "regular" kinds) and
// null for both "absent" and "not a regular file". Null therefore cannot be told from a symlink or directory, so a
// null at release time keeps the name and issues no remove.

for (const policy of POLICIES) {
  test(`push ${policy}: the approved original is released after the commit and the name cleared (regression)`, async () => {
    const r = rig()
    withRemoteOrig(r)
    await r.sb.runner.start(push(r, policy), opts())
    assert.equal(row(r, 'ul-1').state, 'completed')
    assert.equal(r.files.has(RASIDE), false)
    assert.equal(row(r, 'ul-1').backupPath, null)
    r.sb.cleanup()
  })

  test(`push ${policy}: a backup replaced on the phone is NOT removed and stays named`, async () => {
    const r = rig({ boundary: p => { if (p === 'committed') r.files.set(RASIDE, { data: Buffer.from('somebody else, new content'), mtime: 77 }) } })
    withRemoteOrig(r)
    await r.sb.runner.start(push(r, policy), opts())
    assert.equal(r.files.get(RASIDE)!.data.toString(), 'somebody else, new content')
    assert.equal(row(r, 'ul-1').backupPath, RASIDE)
    r.sb.cleanup()
  })
}

test('push: same size but different modification time on the phone is kept', async () => {
  const r = rig({ boundary: p => { if (p === 'committed') r.files.set(RASIDE, { data: Buffer.from(ORIG), mtime: 6 }) } })
  withRemoteOrig(r)
  await r.sb.runner.start(push(r, 'required'), opts())
  assert.equal(r.files.has(RASIDE), true)
  assert.equal(row(r, 'ul-1').backupPath, RASIDE)
  r.sb.cleanup()
})

test('push: no fingerprint at release (absent or not a regular file) keeps the name and issues no remove', async () => {
  const removes: string[] = []
  const r = rig({ boundary: p => { if (p === 'committed') { r.files.delete(RASIDE); const t = r.sb.transport; const orig = t.removeRemote.bind(t); t.removeRemote = async (c, rp) => { removes.push(rp); return orig(c, rp) } } } })
  withRemoteOrig(r)
  await r.sb.runner.start(push(r, 'required'), opts())
  assert.deepEqual(removes, [])
  assert.equal(row(r, 'ul-1').state, 'completed')
  assert.equal(row(r, 'ul-1').backupPath, RASIDE, 'conservative: cannot tell absent from a symlink or directory')
  r.sb.cleanup()
})
