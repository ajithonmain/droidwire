import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileProof, RecheckRefused, RECHECKING_REFUSAL, RestartRefused, SimulatedCrash, type RecheckResult } from '../src/main/jobs/runner.ts'
import type { JobRecord, VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, opts, sandbox, type FakePhone, type Sandbox } from './jobs-harness.ts'

// Wave 43. The recheck operation: a required, interrupted, individual adb pull whose staging copy was verified and
// whose published file is still the one the attempt wrote. Local only: no phone command, no transfer, no destination write.

const REMOTE = '/sdcard/DCIM/photo.jpg'
const ORIG = 'approved original'
const DATA = bytes(4096)
const CLEAN_MTIME = 2_000_000_000

interface Rig { sb: Sandbox; dest: string; aside: string; fake: FakeChecksum }
function rig(env: Parameters<typeof sandbox>[0] = {}, size = 4096): Rig {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: size === 4096 ? DATA : bytes(size), mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  const fake = new FakeChecksum(sb.transport)
  sb.transport.checksum = fake
  return { sb, dest: path.join(sb.downloads, 'photo.jpg'), aside: path.join(sb.downloads, '.droidwire-replaced-dl-1-1'), fake }
}
const spec = (r: Rig, policy: VerifyPolicy | undefined, id = 'dl-1') => ({ id, kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: r.dest, verifyPolicy: policy })
const withOrig = (r: Rig): void => { fs.writeFileSync(r.dest, ORIG); fs.utimesSync(r.dest, 1000, 1000) }
const row = (r: Rig, id = 'dl-1'): JobRecord => r.sb.runner.store.get(id) as JobRecord
const db = (r: Rig): DatabaseSync => (r.sb.opened.store as unknown as { db: DatabaseSync }).db

/** Crash after publishing, before the published check; relaunch and recover: interrupted with the recheck state. */
async function interrupted(policy: VerifyPolicy = 'required', replace = false, size = 4096): Promise<Rig> {
  const r = rig({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } }, size)
  if (replace) withOrig(r)
  await assert.rejects(r.sb.runner.start(spec(r, policy), opts()), SimulatedCrash)
  return relaunched(r)
}
function relaunched(r: Rig, env: Parameters<typeof sandbox>[0] = {}): Rig {
  r.sb.relaunch(env)
  r.sb.runner.recover()
  assert.equal(row(r).state, 'interrupted')
  r.sb.transport.log.length = 0
  r.fake.calls.adapters = 0; r.fake.calls.hash = 0; r.fake.calls.stat = 0
  return r
}
/** Give the published file a clean mtime and re-point the stored proof at it, so a same-inode edit can restore the proof exactly. */
function pinProof(r: Rig): string {
  fs.utimesSync(r.dest, CLEAN_MTIME, CLEAN_MTIME)
  const p = fileProof(r.dest) as string
  r.sb.runner.store.update('dl-1', { publishProof: p })
  return p
}
function snapshot(r: Rig) {
  const j = row(r)
  const st = r.sb.runner.store
  return {
    row: { ...j, updatedAt: 0 },
    evidence: st.verificationHistory('dl-1'),
    attempts: st.attempts('dl-1'),
    dest: fs.existsSync(j.destPath) && fs.lstatSync(j.destPath).isFile() ? { hex: fs.readFileSync(j.destPath).toString('hex'), proof: fileProof(j.destPath) } : null,
    backup: j.backupPath && fs.existsSync(j.backupPath) ? fs.readFileSync(j.backupPath, 'utf8') : null,
  }
}
const checks = (r: Rig): number => r.fake.calls.adapters + r.fake.calls.hash + r.fake.calls.stat
const noPhone = (r: Rig): void => { assert.deepEqual(r.sb.transport.log, [], 'no phone command'); assert.equal(checks(r), 0, 'no remote checksum seam use') }
async function refused(r: Rig, re: RegExp = /./): Promise<void> {
  const before = snapshot(r)
  await assert.rejects(r.sb.runner.recheck('dl-1'), (e: unknown) => e instanceof RecheckRefused && re.test(e.message))
  assert.deepEqual(snapshot(r), before, 'a refusal changes nothing')
  noPhone(r)
}
const summary = async (r: Rig) => (await r.sb.runner.list()).find(j => j.id === 'dl-1')

// --- success ---------------------------------------------------------------------------------------------

test('success without a replaced original: completed, published evidence, destination untouched, no phone contact', async () => {
  const r = await interrupted()
  const before = snapshot(r)
  const mtimeBefore = fs.statSync(r.dest).mtimeMs
  assert.equal((await summary(r))?.checksum?.needsRecheck, true)
  const out = await r.sb.runner.recheck('dl-1')
  assert.equal(out.status, 'completed')
  const j = row(r)
  assert.equal(j.state, 'completed'); assert.equal(j.verify, 'size'); assert.equal(j.publishProof, null); assert.equal(j.backupPath, null); assert.equal(j.attempts, 1)
  const a = r.sb.runner.store.attempts('dl-1')[0]
  assert.equal(a.outcome, 'completed-after-recheck')
  assert.deepEqual(r.sb.runner.store.currentVerifications('dl-1').map(x => [x.phase, x.outcome]), [['staging', 'verified'], ['published', 'verified']])
  assert.equal(snapshot(r).dest?.hex, before.dest?.hex)
  assert.equal(fs.statSync(r.dest).mtimeMs, mtimeBefore, 'destination mtime untouched')
  noPhone(r)
  const s = await summary(r)
  assert.equal(s?.checksum?.outcome, 'verified'); assert.equal(s?.checksum?.needsRecheck, false)
  await assert.rejects(r.sb.runner.recheck('dl-1'), RecheckRefused, 'a second recheck is refused')
  r.sb.cleanup()
})

test('success with a replaced original: released only after the commit, then the name is cleared', async () => {
  const seen: string[] = []
  const r = await interrupted('required', true)
  assert.ok(fs.existsSync(r.aside)); assert.equal(row(r).backupPath, r.aside)
  r.sb.relaunch({
    boundary: p => {
      seen.push(`${p}:${row(r).state}:${fs.existsSync(r.aside)}:${row(r).backupPath === null ? 'unnamed' : 'named'}`)
    },
  })
  r.sb.runner.recover()
  seen.length = 0
  const out = await r.sb.runner.recheck('dl-1')
  assert.equal(out.status, 'completed')
  const committed = seen.find(x => x.startsWith('recheck-committed'))
  const released = seen.find(x => x.startsWith('recheck-released'))
  assert.equal(committed, 'recheck-committed:completed:true:named', 'at the commit the original is still on disk and named')
  assert.equal(released, 'recheck-released:completed:false:unnamed')
  assert.equal(fs.existsSync(r.aside), false); assert.equal(row(r).backupPath, null)
  assert.ok(seen.findIndex(x => x.startsWith('recheck-hashed')) < seen.findIndex(x => x.startsWith('recheck-committed')))
  noPhone(r)
  r.sb.cleanup()
})

test('a retained original that is no longer the approved file is not deleted; the job still completes and names it', async () => {
  for (const swap of ['content', 'symlink'] as const) {
    const r = await interrupted('required', true)
    fs.rmSync(r.aside)
    if (swap === 'content') fs.writeFileSync(r.aside, 'someone else wrote this')
    else { fs.writeFileSync(path.join(r.sb.root, 'target'), 'x'); fs.symlinkSync(path.join(r.sb.root, 'target'), r.aside) }
    const out = await r.sb.runner.recheck('dl-1')
    assert.equal(out.status, 'completed', swap)
    assert.equal(row(r).state, 'completed')
    assert.equal(row(r).backupPath, r.aside, 'the name stays')
    assert.match(row(r).failureMessage ?? '', /not removed/)
    assert.ok(fs.lstatSync(r.aside), 'the object at the backup path is untouched')
    r.sb.cleanup()
  }
})

test('a retained original already gone: only the name is cleared', async () => {
  const r = await interrupted('required', true)
  fs.rmSync(r.aside)
  assert.equal((await r.sb.runner.recheck('dl-1')).status, 'completed')
  assert.equal(row(r).backupPath, null)
  r.sb.cleanup()
})

// --- mismatch and unusable results -----------------------------------------------------------------------

test('same-size corruption with an identical proof: atomic failure, both copies kept, evidence recorded', async () => {
  const r = await interrupted('required', true)
  const proof = pinProof(r)
  const fd = fs.openSync(r.dest, 'r+'); fs.writeSync(fd, Buffer.from([0xff, 0xee, 0xdd]), 0, 3, 100); fs.closeSync(fd)
  fs.utimesSync(r.dest, CLEAN_MTIME, CLEAN_MTIME)
  assert.equal(fileProof(r.dest), proof, 'the edit leaves the proof identical, only the hash can tell')
  const backupBefore = fs.readFileSync(r.aside, 'utf8')
  const out = await r.sb.runner.recheck('dl-1')
  assert.equal(out.status, 'mismatch')
  const j = row(r)
  assert.equal(j.state, 'failed'); assert.equal(j.failureCode, 'checksum-mismatch'); assert.equal(j.publishProof, proof); assert.equal(j.backupPath, r.aside)
  assert.match(j.failureMessage ?? '', new RegExp(`stays at .*photo\\.jpg.*original is kept as .*${path.basename(r.aside)}`))
  assert.equal(fs.readFileSync(r.aside, 'utf8'), backupBefore); assert.ok(fs.existsSync(r.dest))
  const pub = r.sb.runner.store.verificationHistory('dl-1').find(x => x.phase === 'published')
  assert.equal(pub?.outcome, 'mismatch'); assert.equal(pub?.digest, null)
  assert.equal(r.sb.runner.store.attempts('dl-1')[0].outcome, 'failed-after-recheck')
  assert.equal((await summary(r))?.checksum?.outcome, 'mismatch')
  noPhone(r)
  r.sb.cleanup()
})

test('a destination changed in place (new proof), truncated, appended, deleted or turned into a symlink is refused up front', async () => {
  const variants: Array<[string, (r: Rig) => void, RegExp]> = [
    ['rewritten', r => fs.writeFileSync(r.dest, bytes(4096, 9)), /missing, replaced/],
    ['truncated', r => fs.truncateSync(r.dest, 100), /missing, replaced/],
    ['appended', r => fs.appendFileSync(r.dest, 'x'), /missing, replaced/],
    ['deleted', r => fs.rmSync(r.dest), /missing, replaced/],
    ['symlink', r => { const t = path.join(r.sb.root, 'moved.bin'); fs.renameSync(r.dest, t); fs.symlinkSync(t, r.dest) }, /missing, replaced/],
    ['directory', r => { fs.rmSync(r.dest); fs.mkdirSync(r.dest) }, /missing, replaced/],
  ]
  for (const [name, edit, re] of variants) {
    const r = await interrupted('required', true)
    edit(r)
    if (name === 'symlink') assert.equal((await summary(r))?.checksum?.needsRecheck, false, 'the button is never offered for a symlink')
    await refused(r, re)
    assert.equal(row(r).state, 'interrupted', name)
    r.sb.cleanup()
  }
})

test('an unreadable file or an unusable hash result writes nothing and leaves the job interrupted', async () => {
  const r = await interrupted('required', true)
  const before = snapshot(r)
  fs.chmodSync(r.dest, 0)
  const out = await r.sb.runner.recheck('dl-1')
  fs.chmodSync(r.dest, 0o644)
  assert.equal(out.status, 'failed'); assert.match((out as { message: string }).message, /could not be read/)
  assert.deepEqual(snapshot(r), before)
  assert.equal(row(r).state, 'interrupted')
  assert.equal(r.sb.runner.store.verificationHistory('dl-1').filter(x => x.phase === 'published').length, 0, 'no new evidence')
  assert.equal((await r.sb.runner.recheck('dl-1')).status, 'completed', 'a later retry works')
  r.sb.cleanup()
})

// --- preconditions ----------------------------------------------------------------------------------------

test('refused up front: unknown job, best-effort, off, push, wrong state, no staging evidence, published row present', async () => {
  const none = rig()
  await assert.rejects(none.sb.runner.recheck('nope'), RecheckRefused)
  none.sb.cleanup()

  const be = await interrupted('best-effort'); await refused(be, /required checksum/); be.sb.cleanup()

  const off = await interrupted('required'); off.sb.runner.store.update('dl-1', { verifyPolicy: 'off' }); await refused(off, /required checksum/); off.sb.cleanup()

  for (const state of ['queued', 'failed', 'cancelled', 'completed'] as const) {
    const r = await interrupted(); r.sb.runner.store.update('dl-1', { state }); await refused(r, /interrupted/); r.sb.cleanup()
  }
  const kind = await interrupted(); kind.sb.runner.store.update('dl-1', { kind: 'zip-pull' }); await refused(kind, /phone over USB/); kind.sb.cleanup()
  const push = await interrupted(); push.sb.runner.store.update('dl-1', { kind: 'push' }); await refused(push, /phone over USB/); push.sb.cleanup()
  const mtp = await interrupted(); mtp.sb.runner.store.update('dl-1', { deviceTransport: 'mtp' }); await refused(mtp, /phone over USB/); mtp.sb.cleanup()

  const noStage = await interrupted(); db(noStage).exec("DELETE FROM job_verifications"); await refused(noStage, /not checked before/); noStage.sb.cleanup()
  const noProof = await interrupted(); noProof.sb.runner.store.update('dl-1', { publishProof: null }); await refused(noProof, /no saved file/); noProof.sb.cleanup()
  const open = await interrupted(); db(open).exec('UPDATE job_attempts SET ended_at = NULL'); await refused(open, /not closed/); open.sb.cleanup()
  const bytesOff = await interrupted(); bytesOff.sb.runner.store.update('dl-1', { bytesTotal: 5 }); await refused(bytesOff, /recorded size/); bytesOff.sb.cleanup()
  const pubRow = await interrupted()
  db(pubRow).exec(`INSERT INTO job_verifications (job_id, attempt, phase, algorithm, outcome, reason, digest, src_size, src_mtime_ms, dst_size, dst_mtime_ms, device_id, device_conn, checked_at)
    VALUES ('dl-1',1,'published','sha256','unavailable','r',NULL,NULL,NULL,NULL,NULL,'adb:hw:PIXEL1','USB-A',1)`)
  await refused(pubRow, /already has a final check/); pubRow.sb.cleanup()
})

test('a stale attempt (attempts moved on) has no current evidence and is refused', async () => {
  const r = await interrupted()
  r.sb.runner.store.update('dl-1', { attempts: 2 })
  await refused(r, /not checked before/)
  r.sb.cleanup()
})

// --- races between the hash and the commit ---------------------------------------------------------------

test('races after the hash: moved proof on disk, changed stored proof, deleted row, moved state: nothing is recorded', async () => {
  const cases: Array<[string, (r: Rig) => void, RegExp]> = [
    ['disk proof moved', r => fs.utimesSync(r.dest, 1234567, 1234567), /changed while it was being checked/],
    ['stored proof changed', r => r.sb.runner.store.update('dl-1', { publishProof: '9:9:9:9' }), /no longer the one this transfer wrote/],
    ['row deleted', r => r.sb.runner.store.delete('dl-1'), /changed while/],
    ['state moved', r => r.sb.runner.store.update('dl-1', { state: 'queued' }), /no longer waiting/],
    ['attempt moved', r => r.sb.runner.store.update('dl-1', { attempts: 2 }), /changed while/],
  ]
  for (const [name, act, re] of cases) {
    const replace = name !== 'row deleted' // the store never deletes a row that names a retained original
    const r = await interrupted('required', replace)
    let armed = false
    r.sb.relaunch({ boundary: p => { if (armed && p === 'recheck-hashed') act(r) } })
    r.sb.runner.recover()
    armed = true
    const destHex = fs.readFileSync(r.dest).toString('hex')
    const out = await r.sb.runner.recheck('dl-1')
    assert.equal(out.status, 'failed', name); assert.match((out as { message: string }).message, re, name)
    assert.equal(r.sb.runner.store.verificationHistory('dl-1').filter(x => x.phase === 'published').length, 0, `${name}: no published evidence`)
    if (name !== 'row deleted') assert.notEqual(row(r).state, 'completed', name)
    assert.equal(fs.readFileSync(r.dest).toString('hex'), destHex)
    if (replace) assert.ok(fs.existsSync(r.aside), `${name}: original kept`)
    r.sb.cleanup()
  }
})

test('a commit that throws leaves everything unchanged and reports failed', async () => {
  const r = await interrupted('required', true)
  const before = snapshot(r)
  db(r).exec("CREATE TRIGGER boom BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'injected'); END")
  const out = await r.sb.runner.recheck('dl-1')
  assert.equal(out.status, 'failed'); assert.match((out as { message: string }).message, /Nothing was changed/)
  assert.deepEqual(snapshot(r), before)
  db(r).exec('DROP TRIGGER boom')
  assert.equal((await r.sb.runner.recheck('dl-1')).status, 'completed')
  r.sb.cleanup()
})

// --- crash seams -----------------------------------------------------------------------------------------

test('crash after the hash, before the commit: nothing written', async () => {
  const r = await interrupted('required', true)
  const before = snapshot(r)
  r.sb.relaunch({ boundary: p => { if (p === 'recheck-hashed') throw new SimulatedCrash(p) } })
  r.sb.runner.recover()
  await assert.rejects(r.sb.runner.recheck('dl-1'), SimulatedCrash)
  assert.deepEqual({ ...snapshot(r), row: { ...snapshot(r).row, updatedAt: 0 } }, { ...before })
  r.sb.relaunch({}); r.sb.runner.recover()
  assert.equal((await r.sb.runner.recheck('dl-1')).status, 'completed', 'the id is not stuck in the recheck set')
  r.sb.cleanup()
})

test('crash after the commit, before the release: completed with the original named; recovery keeps the name and dismiss refuses', async () => {
  const r = await interrupted('required', true)
  r.sb.relaunch({ boundary: p => { if (p === 'recheck-committed') throw new SimulatedCrash(p) } })
  r.sb.runner.recover()
  await assert.rejects(r.sb.runner.recheck('dl-1'), SimulatedCrash)
  assert.equal(row(r).state, 'completed'); assert.equal(row(r).backupPath, r.aside); assert.ok(fs.existsSync(r.aside))
  r.sb.relaunch({}); r.sb.runner.recover()
  assert.equal(row(r).backupPath, r.aside)
  await assert.rejects(r.sb.runner.dismiss('dl-1'), /still holds your original/)
  assert.ok(fs.existsSync(r.aside))
  r.sb.cleanup()
})

test('crash after the release, before anything else: completed and unnamed', async () => {
  const r = await interrupted('required', true)
  r.sb.relaunch({ boundary: p => { if (p === 'recheck-released') throw new SimulatedCrash(p) } })
  r.sb.runner.recover()
  await assert.rejects(r.sb.runner.recheck('dl-1'), SimulatedCrash)
  assert.equal(row(r).state, 'completed'); assert.equal(row(r).backupPath, null); assert.equal(fs.existsSync(r.aside), false)
  r.sb.cleanup()
})

// --- concurrency -----------------------------------------------------------------------------------------

test('while a recheck is in flight: another recheck, restart, requeue, run and dismiss are refused before and after awaits; the row reads as tracked', async () => {
  const r = await interrupted('required', true)
  const observed: string[] = []
  r.sb.relaunch({
    boundary: p => {
      if (p !== 'recheck-chunk') return
      observed.push(p)
    },
  })
  r.sb.runner.recover()
  const first = r.sb.runner.recheck('dl-1') // registered synchronously, before its first await
  await assert.rejects(r.sb.runner.recheck('dl-1'), /already being checked/)
  await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), (e: unknown) => e instanceof RestartRefused && e.message === RECHECKING_REFUSAL)
  await assert.rejects(r.sb.runner.prepareRestart('dl-1', {}), RestartRefused)
  assert.throws(() => r.sb.runner.requeue('dl-1'), new RegExp(RECHECKING_REFUSAL.slice(0, 30)))
  await assert.rejects(r.sb.runner.run('dl-1', A, opts()), RestartRefused)
  await assert.rejects(r.sb.runner.dismiss('dl-1'), /being checked/)
  assert.equal((await summary(r))?.tracked, true)
  assert.equal(row(r).state, 'interrupted', 'none of the refused actions moved the row')
  assert.equal((await first).status, 'completed')
  assert.equal((await summary(r))?.tracked, false)
  assert.ok(observed.length >= 1, 'the chunk seam fired during the hash')
  assert.deepEqual(r.sb.transport.log, [], 'no pull or any phone command')
  r.sb.cleanup()
})

test('restart after a refused recheck state is still refused by the kept-published guard, not started', async () => {
  const r = await interrupted()
  await assert.rejects(r.sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  assert.equal(row(r).attempts, 1); assert.notEqual(row(r).publishProof, null)
  r.sb.cleanup()
})

// --- shutdown --------------------------------------------------------------------------------------------

test('shutdown during the hash aborts it: cancelled, nothing written, id released; later rechecks are refused', async () => {
  const r = await interrupted('required', true, 3 * 1024 * 1024)
  let runner: Sandbox['runner'] | null = null
  r.sb.relaunch({ boundary: p => { if (p === 'recheck-chunk' && runner) { const x = runner; runner = null; x.shutdown() } } })
  r.sb.runner.recover()
  runner = r.sb.runner
  const before = snapshot(r)
  const out = await r.sb.runner.recheck('dl-1')
  assert.equal(out.status, 'cancelled')
  assert.deepEqual(snapshot(r), before)
  assert.equal(await r.sb.runner.awaitRechecks(50), true)
  await assert.rejects(r.sb.runner.recheck('dl-1'), /closing/)
  r.sb.cleanup()
})

test('awaitRechecks resolves immediately when nothing is running and waits for a running recheck', async () => {
  const r = await interrupted()
  assert.equal(await r.sb.runner.awaitRechecks(10), true)
  const p = r.sb.runner.recheck('dl-1')
  assert.equal(await r.sb.runner.awaitRechecks(5000), true)
  assert.equal((await p).status, 'completed')
  r.sb.cleanup()
})

test('a seam that throws inside the hash stops the check without escaping', async () => {
  const r = await interrupted()
  r.sb.relaunch({ boundary: p => { if (p === 'recheck-chunk') throw new Error('seam') } })
  r.sb.runner.recover()
  const out: RecheckResult = await r.sb.runner.recheck('dl-1')
  assert.equal(out.status, 'cancelled')
  assert.equal(row(r).state, 'interrupted')
  r.sb.cleanup()
})

test('dismiss: a recheck that begins while the backup is being looked at stops the dismiss before it deletes anything', async () => {
  const r = await interrupted('required', true)
  fs.rmSync(r.aside) // positively gone, so dismiss would go on to clear the name and delete the row
  const dismissing = r.sb.runner.dismiss('dl-1')
  const checking = r.sb.runner.recheck('dl-1')
  await assert.rejects(dismissing, /being checked/)
  assert.ok(r.sb.runner.store.get('dl-1'), 'the row was not deleted')
  assert.equal((await checking).status, 'completed')
  r.sb.cleanup()
})

test('restart: a row that changes state during the connected() await is not overwritten from the stale snapshot', async () => {
  const r = rig()
  await r.sb.runner.create({ ...spec(r, undefined), id: 'off-1' })
  r.sb.runner.store.update('off-1', { state: 'interrupted', failureCode: 'crash' })
  const real = r.sb.transport.connected.bind(r.sb.transport)
  r.sb.transport.connected = async () => { const x = await real(); r.sb.runner.store.update('off-1', { state: 'cancelled' }); return x }
  await assert.rejects(r.sb.runner.prepareRestart('off-1', {}), /changed in the meantime/)
  assert.equal(r.sb.runner.store.get('off-1')?.state, 'cancelled')
  r.sb.cleanup()
})
