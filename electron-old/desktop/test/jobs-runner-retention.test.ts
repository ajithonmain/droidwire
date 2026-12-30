import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { SimulatedCrash } from '../src/main/jobs/runner.ts'
import { COMPLETED_MAX, COMPLETED_RETENTION_MS, UNFINISHED_RETENTION_MS } from '../src/main/jobs/store.ts'
import type { JobRecord, VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, opts, sandbox, type FakePhone, type Sandbox } from './jobs-harness.ts'

// A replaced original is named on its job row from the moment it is parked until its release is confirmed. The row is
// the only record of where it is, so it cannot be dismissed, deleted or pruned while it names an original that exists.

const POLICIES: VerifyPolicy[] = ['best-effort', 'required']
const ORIG = 'approved original'
const REMOTE = '/sdcard/DCIM/photo.jpg'
const RDEST = '/sdcard/Download/up file.bin'
const RASIDE = '/sdcard/Download/.droidwire-replaced-ul-1-1'
const YEAR = 365 * 24 * 60 * 60 * 1000

interface Rig { sb: Sandbox; dest: string; aside: string; local: string; files: FakePhone['files'] }
function rig(env: Parameters<typeof sandbox>[0] = {}): Rig {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: bytes(4096), mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  sb.transport.checksum = new FakeChecksum(sb.transport)
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(600, 7))
  const dest = path.join(sb.downloads, 'photo.jpg')
  return { sb, dest, aside: path.join(sb.downloads, '.droidwire-replaced-dl-1-1'), local, files: phone.files }
}
const pull = (r: Rig, policy: VerifyPolicy | undefined, id = 'dl-1') => ({ id, kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: r.dest, verifyPolicy: policy })
const push = (r: Rig, policy: VerifyPolicy | undefined) => ({ id: 'ul-1', kind: 'push' as const, ctx: A, sourcePath: r.local, destPath: RDEST, verifyPolicy: policy })
const withOrig = (r: Rig): void => { fs.writeFileSync(r.dest, ORIG); fs.utimesSync(r.dest, 1000, 1000) }
const withRemoteOrig = (r: Rig): void => { r.files.set(RDEST, { data: Buffer.from(ORIG), mtime: 5 }) }
const row = (r: Rig, id: string): JobRecord => r.sb.runner.store.get(id) as JobRecord
const FAR = Date.now() + 5 * YEAR

// --- crash after the commit, before the release ---------------------------------------------------

for (const policy of POLICIES) {
  test(`pull ${policy}: crash after the commit, before the release, leaves a completed job that still names the original`, async () => {
    const r = rig({ boundary: p => { if (p === 'committed') throw new SimulatedCrash(p) } })
    withOrig(r)
    await assert.rejects(r.sb.runner.start(pull(r, policy), opts()), SimulatedCrash)
    assert.equal(row(r, 'dl-1').state, 'completed')
    assert.equal(row(r, 'dl-1').backupPath, r.aside, 'named before any recovery runs')
    r.sb.relaunch({})
    r.sb.runner.recover()
    assert.equal(row(r, 'dl-1').backupPath, r.aside)
    assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
    r.sb.cleanup()
  })

  test(`push ${policy}: crash after the commit, before the release, names the phone original without touching the phone`, async () => {
    const r = rig({ boundary: p => { if (p === 'committed') throw new SimulatedCrash(p) } })
    withRemoteOrig(r)
    await assert.rejects(r.sb.runner.start(push(r, policy), opts()), SimulatedCrash)
    r.sb.transport.log.length = 0
    r.sb.relaunch({})
    r.sb.runner.recover()
    assert.equal(row(r, 'ul-1').state, 'completed')
    assert.equal(row(r, 'ul-1').backupPath, RASIDE)
    assert.equal(r.files.get(RASIDE)!.data.toString(), ORIG)
    assert.deepEqual(r.sb.transport.log, [], 'recovery issued no phone command')
    r.sb.cleanup()
  })
}

// --- failed release, reopen, dismiss, prune --------------------------------------------------------

test('a failed release stays named across a reopen and cannot be dismissed or pruned', async () => {
  for (const kind of ['pull', 'push'] as const) {
    const r = rig({ boundary: p => { if (p === 'committed' && kind === 'pull') { fs.rmSync(r.aside); fs.mkdirSync(r.aside) } } })
    const id = kind === 'pull' ? 'dl-1' : 'ul-1'
    if (kind === 'pull') withOrig(r); else { withRemoteOrig(r); r.sb.transport.hooks.keepOnRemove = p => p === RASIDE }
    const job = await r.sb.runner.start(kind === 'pull' ? pull(r, 'required') : push(r, 'required'), opts())
    const named = kind === 'pull' ? r.aside : RASIDE
    assert.equal(job.state, 'completed')
    assert.equal(job.backupPath, named)
    r.sb.relaunch({})
    assert.equal(row(r, id).backupPath, named, 'durable across reopen')
    await assert.rejects(r.sb.runner.dismiss(id), /still holds your original/)
    assert.ok(r.sb.runner.store.get(id), 'dismiss changed nothing')
    r.sb.runner.store.delete(id)
    assert.ok(r.sb.runner.store.get(id), 'direct delete is a no-op for a row holding an original')
    assert.equal(r.sb.runner.store.prune(FAR), 0)
    assert.ok(r.sb.runner.store.get(id), 'pruned by age never')
    r.sb.cleanup()
  }
})

test('prune never removes a protected row by age or by the count cap, and counts only unprotected rows', async () => {
  const r = rig()
  withOrig(r)
  const kept = await r.sb.runner.start(pull(r, 'required'), opts())
  assert.equal(kept.state, 'completed')
  r.sb.runner.store.update('dl-1', { backupPath: r.aside, finishedAt: 1, updatedAt: 1 }) // oldest, protected
  const base = { ...row(r, 'dl-1'), backupPath: null }
  for (let i = 0; i < COMPLETED_MAX + 2; i++) r.sb.runner.store.insert({ ...base, id: `c${i}`, finishedAt: FAR - i, updatedAt: FAR - i })
  const removed = r.sb.runner.store.prune(FAR)
  assert.equal(removed, 2, 'the two over the cap, never the protected oldest one')
  assert.ok(r.sb.runner.store.get('dl-1'))
  r.sb.runner.store.insert({ ...base, id: 'old', finishedAt: 1, updatedAt: 1 })
  assert.ok(FAR - 1 > COMPLETED_RETENTION_MS)
  r.sb.cleanup()
})

test('unfinished rows holding an original survive the long unfinished retention', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  assert.equal(row(r, 'dl-1').state, 'interrupted')
  assert.equal(r.sb.runner.store.prune(FAR + UNFINISHED_RETENTION_MS), 0)
  assert.ok(r.sb.runner.store.get('dl-1'))
  await assert.rejects(r.sb.runner.dismiss('dl-1'), /still holds your original/)
  r.sb.cleanup()
})

test('a successful release clears the name and permits dismissal and pruning', async () => {
  for (const kind of ['pull', 'push'] as const) {
    const r = rig()
    if (kind === 'pull') withOrig(r); else withRemoteOrig(r)
    const id = kind === 'pull' ? 'dl-1' : 'ul-1'
    const job = await r.sb.runner.start(kind === 'pull' ? pull(r, 'required') : push(r, 'required'), opts())
    assert.equal(job.state, 'completed')
    assert.equal(job.backupPath, null, 'cleared only after the confirmed release')
    assert.equal(row(r, id).backupPath, null)
    await r.sb.runner.dismiss(id)
    assert.equal(r.sb.runner.store.get(id), null)
    r.sb.cleanup()
  }
  const r = rig()
  withOrig(r)
  await r.sb.runner.start(pull(r, 'best-effort'), opts())
  assert.equal(r.sb.runner.store.prune(FAR), 1)
  r.sb.cleanup()
})

test('the name is cleared only after the release is confirmed (row still names it while the file is being removed)', async () => {
  const r = rig({ boundary: p => { if (p === 'committed') assert.equal(row(r, 'dl-1').backupPath, r.aside) } })
  withOrig(r)
  const job = await r.sb.runner.start(pull(r, 'required'), opts())
  assert.equal(job.backupPath, null)
  r.sb.cleanup()
})

// --- SQL throw while clearing the metadata ------------------------------------------------------------

test('a store failure while clearing the name after a confirmed release stays conservative', async () => {
  for (const kind of ['pull', 'push'] as const) {
    const r = rig()
    if (kind === 'pull') withOrig(r); else withRemoteOrig(r)
    const store = r.sb.runner.store
    const real = store.update.bind(store)
    store.update = (id, patch) => { if (patch.backupPath === null) throw new Error('SQLITE_BUSY'); return real(id, patch) }
    const id = kind === 'pull' ? 'dl-1' : 'ul-1'
    const job = await r.sb.runner.start(kind === 'pull' ? pull(r, 'required') : push(r, 'required'), opts())
    assert.equal(job.state, 'completed', 'the transfer itself still completed')
    const named = kind === 'pull' ? r.aside : RASIDE
    assert.equal(job.backupPath, named, 'the row keeps naming the original')
    store.update = real
    // The file is really gone, so a later dismissal is allowed once that is confirmed
    if (kind === 'push') {
      assert.equal(r.files.has(RASIDE), false)
      r.sb.transport.online.delete('USB-A')
      await assert.rejects(r.sb.runner.dismiss(id), /still holds your original/, 'phone not connected: cannot confirm, so refuse')
      r.sb.transport.online.add('USB-A')
    }
    await r.sb.runner.dismiss(id)
    assert.equal(r.sb.runner.store.get(id), null)
    r.sb.cleanup()
  }
})

test('dismissal refuses while the retained original exists, and succeeds when it is positively gone', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  await assert.rejects(r.sb.runner.dismiss('dl-1'), /\.droidwire-replaced-dl-1-1/)
  fs.rmSync(r.aside)
  await r.sb.runner.dismiss('dl-1')
  assert.equal(r.sb.runner.store.get('dl-1'), null)
  r.sb.cleanup()
})

// --- off rows and recovery -----------------------------------------------------------------------------

test('an off row that holds an original is protected the same way; ordinary off rows are unchanged', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  const off = rig()
  await off.sb.runner.start(pull(off, undefined), opts())
  await off.sb.runner.dismiss('dl-1')
  assert.equal(off.sb.runner.store.get('dl-1'), null, 'an off job without an original dismisses as before')
  off.sb.cleanup()

  withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, undefined), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover() // off: proof matches, completes, releases the original as before
  assert.equal(row(r, 'dl-1').state, 'completed')
  assert.equal(row(r, 'dl-1').backupPath, null)
  r.sb.cleanup()

  const q = rig()
  withOrig(q)
  await q.sb.runner.create(pull(q, undefined))
  q.sb.runner.store.update('dl-1', { backupPath: q.aside })
  fs.writeFileSync(q.aside, ORIG)
  await assert.rejects(q.sb.runner.dismiss('dl-1'), /still holds your original/)
  q.sb.cleanup()
})

test('recovery clears a stale name on a completed pull whose original is really gone, and leaves a phone name alone', async () => {
  const a = rig()
  withOrig(a)
  await a.sb.runner.start(pull(a, 'required'), opts())
  a.sb.runner.store.update('dl-1', { backupPath: a.aside, failureMessage: `Completed. The original is kept as ${a.aside}` })
  a.sb.relaunch({})
  a.sb.runner.recover()
  assert.equal(row(a, 'dl-1').backupPath, null)
  assert.equal(row(a, 'dl-1').failureMessage, null)
  a.sb.cleanup()

  const b = rig()
  withRemoteOrig(b)
  await b.sb.runner.start(push(b, 'required'), opts())
  b.sb.runner.store.update('ul-1', { backupPath: RASIDE })
  b.sb.transport.log.length = 0
  b.sb.relaunch({})
  b.sb.runner.recover()
  assert.equal(row(b, 'ul-1').backupPath, RASIDE, 'a phone name is never cleared without asking the phone')
  assert.deepEqual(b.sb.transport.log, [])
  b.sb.cleanup()
})

test('off completion through commitComplete still clears the name', async () => {
  const r = rig()
  const store = r.sb.runner.store
  const base = await r.sb.runner.create(pull(r, undefined))
  store.update('dl-1', { state: 'running', attempts: 1, deviceConn: 'USB-A' })
  store.beginAttempt({ jobId: 'dl-1', n: 1, startedAt: 1, deviceConn: 'USB-A', tempPath: null })
  store.update('dl-1', { state: 'finalizing', backupPath: r.aside })
  const res = store.commitComplete({ jobId: 'dl-1', attempt: 1, deviceConn: 'USB-A', deviceId: base.deviceId, policy: 'off', evidence: null, verify: 'size', bytes: 5, finishedAt: 10 })
  assert.equal(res.ok, true)
  assert.equal(row(r, 'dl-1').backupPath, null)
  r.sb.cleanup()
})

// --- uncertainty is never read as "gone" (QA) ---------------------------------------------------------------

test('an unreadable folder is not read as "the original is gone": dismiss refuses and recovery keeps the name', async () => {
  const r = rig({ boundary: p => { if (p === 'committed') throw new SimulatedCrash(p) } })
  withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  fs.chmodSync(r.sb.downloads, 0o000)
  try {
    r.sb.runner.recover()
    await assert.rejects(r.sb.runner.dismiss('dl-1'), /still holds your original/)
  } finally {
    fs.chmodSync(r.sb.downloads, 0o755)
  }
  assert.equal(row(r, 'dl-1').backupPath, r.aside)
  assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG)
  r.sb.cleanup()
})

test('push dismissal refuses on every kind of uncertainty and allows only a confirmed absence', async () => {
  const make = async (idNull = false) => {
    const r = rig({ boundary: p => { if (p === 'committed') throw new SimulatedCrash(p) } })
    if (idNull) r.sb.transport.phones.get('USB-A')!.id = null
    withRemoteOrig(r)
    await assert.rejects(r.sb.runner.start(push(r, 'required'), opts()), SimulatedCrash)
    r.sb.relaunch({})
    return r
  }
  const refuses = async (r: Rig): Promise<void> => {
    await assert.rejects(r.sb.runner.dismiss('ul-1'), /still holds your original/)
    assert.equal(row(r, 'ul-1').backupPath, RASIDE)
  }
  const a = await make(true); await refuses(a); a.sb.cleanup()                       // phone has no identity
  const b = await make()
  b.sb.transport.statRemote = async () => { throw new Error('adb offline') }          // the stat itself fails
  await refuses(b); b.sb.cleanup()
  const c = await make()                                                              // two phones claim the identity
  c.sb.transport.addPhone('USB-B', { id: 'adb:hw:PIXEL1', label: 'Twin', files: new Map() })
  await refuses(c); c.sb.cleanup()
  const d = await make()
  await refuses(d)                                                                    // file really there
  d.files.delete(RASIDE)
  await d.sb.runner.dismiss('ul-1')                                                   // positively gone, phone connected
  assert.equal(d.sb.runner.store.get('ul-1'), null)
  d.sb.cleanup()
})

test('a failed job holding an original is protected from the age prune too', async () => {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  withOrig(r)
  await assert.rejects(r.sb.runner.start(pull(r, 'required'), opts()), SimulatedCrash)
  r.sb.relaunch({})
  r.sb.runner.recover()
  r.sb.runner.store.update('dl-1', { state: 'failed' })
  assert.equal(r.sb.runner.store.prune(FAR + UNFINISHED_RETENTION_MS), 0)
  assert.ok(r.sb.runner.store.get('dl-1'))
  r.sb.cleanup()
})
