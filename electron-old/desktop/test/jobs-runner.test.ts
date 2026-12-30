import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { DeviceContext } from '@droidwire/shared'
import { ConfirmationRequired, RestartRefused, SimulatedCrash } from '../src/main/jobs/runner.ts'
import { A, bytes, opts, sandbox, type FakePhone, type Sandbox } from './jobs-harness.ts'

const REMOTE = '/sdcard/DCIM/a b/photo ✓.jpg'
const PIXEL = (data: Buffer = bytes(1000)): FakePhone => ({
  id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data, mtime: 100 }]]),
})

function setup(env: Parameters<typeof sandbox>[0] = {}): Sandbox {
  const sb = sandbox(env)
  sb.transport.addPhone('USB-A', PIXEL())
  return sb
}
const dest = (sb: Sandbox, name = 'photo ✓.jpg'): string => path.join(sb.downloads, name)
const pullSpec = (sb: Sandbox, id = 'dl-1', ctx: DeviceContext = A) => ({ id, kind: 'pull' as const, ctx, sourcePath: REMOTE, destPath: dest(sb) })
const leftovers = (sb: Sandbox): string[] => fs.readdirSync(sb.downloads).filter(n => n.includes('.droidwire-'))
/** The invariant behind the whole feature: a completed pull has exactly the bytes the phone had. */
function assertNoFalseCompletion(sb: Sandbox, expected: Buffer | null): void {
  for (const j of sb.runner.store.list()) {
    if (j.state === 'completed' && j.kind === 'pull') {
      assert.ok(fs.existsSync(j.destPath), 'completed job must have a destination file')
      if (expected) assert.deepEqual(fs.readFileSync(j.destPath), expected)
    }
  }
}

// --- happy paths -----------------------------------------------------------------------

test('pull completes only after the published file matches; records attempt and verification level', async () => {
  const sb = setup()
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'completed')
  assert.equal(job.verify, 'size') // size matched, explicitly not a checksum
  assert.equal(job.deviceId, 'adb:hw:PIXEL1')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  assert.deepEqual(leftovers(sb), [])
  const attempts = sb.runner.store.attempts('dl-1')
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].outcome, 'completed')
  sb.cleanup()
})

test('push goes through a remote temp name and is published by rename', async () => {
  const sb = setup()
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(500, 7))
  const remote = '/sdcard/Download/up.bin'
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts())
  assert.equal(job.state, 'completed')
  const files = sb.transport.phones.get('USB-A')!.files
  assert.deepEqual(files.get(remote)!.data, bytes(500, 7))
  assert.deepEqual([...files.keys()].filter(k => k.includes('.droidwire-')), [])
  assert.ok(sb.transport.log.some(l => l.startsWith('push USB-A /sdcard/Download/.droidwire-ul-1-a1.part')))
  sb.cleanup()
})

test('zip-pull jobs complete without a size claim', async () => {
  const sb = setup()
  const zip = path.join(sb.downloads, 'Folder.zip')
  const job = await sb.runner.start({ id: 'dl-z', kind: 'zip-pull', ctx: A, sourcePath: '/sdcard/Folder', destPath: zip }, opts())
  assert.equal(job.state, 'completed')
  assert.equal(job.verify, 'none')
  sb.cleanup()
})

// --- crashes at state boundaries -------------------------------------------------------------

for (const point of ['created', 'running', 'transferred', 'finalizing', 'prepublish'] as const) {
  test(`crash at "${point}": relaunch reports an interrupted job, never a completed one, and restart finishes it`, async () => {
    const sb = setup({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
    await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)

    sb.relaunch({})
    assert.equal(sb.runner.recover(), 1)
    const job = sb.runner.store.get('dl-1')!
    assert.equal(job.state, 'interrupted')
    assert.equal(job.failureCode, point === 'created' ? 'not-started' : 'crash')
    assert.equal(fs.existsSync(dest(sb)), false, 'nothing may be published')
    assert.deepEqual(leftovers(sb), [], 'partial data is removed')
    assertNoFalseCompletion(sb, null)

    const again = await sb.runner.restart('dl-1', {}, opts())
    assert.equal(again.state, 'completed')
    assert.equal(again.attempts, point === 'created' ? 1 : 2)
    assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
    sb.cleanup()
  })
}

test('crash right after the rename: recovery sees the published, size-matching file and completes the job', async () => {
  const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  assert.equal(sb.runner.store.get('dl-1')!.state, 'finalizing')
  sb.relaunch({})
  sb.runner.recover()
  const job = sb.runner.store.get('dl-1')!
  assert.equal(job.state, 'completed')
  assert.equal(sb.runner.store.attempts('dl-1')[0].outcome, 'completed-after-crash')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  sb.cleanup()
})

test('crash after replacing an existing file is recognised because the destination fingerprint changed', async () => {
  const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), bytes(1000, 9)) // same size, different content
  fs.utimesSync(dest(sb), 1000, 1000)
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'completed')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  sb.cleanup()
})

test('crash before replacing an existing file with the same size leaves it untouched and the job interrupted', async () => {
  const sb = setup({ boundary: p => { if (p === 'prepublish') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), bytes(1000, 9))
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000, 9))
  sb.cleanup()
})

test('recovery leaves finished jobs alone and the store survives many relaunches', async () => {
  const sb = setup()
  await sb.runner.start(pullSpec(sb), opts())
  for (let i = 0; i < 3; i++) { sb.relaunch({}); assert.equal(sb.runner.recover(), 0) }
  assert.equal(sb.runner.store.get('dl-1')!.state, 'completed')
  sb.cleanup()
})

test('a crash during a zip download is interrupted and restartable', async () => {
  const sb = setup({ boundary: p => { if (p === 'running') throw new SimulatedCrash(p) } })
  const spec = { id: 'dl-z', kind: 'zip-pull' as const, ctx: A, sourcePath: '/sdcard/Folder', destPath: path.join(sb.downloads, 'Folder.zip') }
  await assert.rejects(sb.runner.start(spec, opts()), SimulatedCrash)
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-z')!.state, 'interrupted')
  assert.equal((await sb.runner.restart('dl-z', {}, opts())).state, 'completed')
  sb.cleanup()
})

// --- disk full -------------------------------------------------------------------------------

test('Mac disk full: refused before copying, nothing left behind, restart works once space exists', async () => {
  let free = 10
  const sb = setup({ freeBytes: () => free })
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'no-space')
  assert.equal(fs.existsSync(dest(sb)), false)
  assert.deepEqual(leftovers(sb), [])
  assert.equal(sb.transport.log.length, 0, 'no bytes were pulled')
  free = 1e12
  assert.equal((await sb.runner.restart('dl-1', {}, opts())).state, 'completed')
  sb.cleanup()
})

test('ENOSPC in the middle of a copy: failed no-space, partial file removed, existing destination untouched', async () => {
  const sb = setup()
  fs.writeFileSync(dest(sb), 'old contents')
  sb.transport.hooks.fault = Object.assign(new Error('write failed'), { code: 'ENOSPC' })
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'no-space')
  assert.deepEqual(leftovers(sb), [])
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'old contents')
  sb.cleanup()
})

test('phone storage full during upload: failed no-space, remote temp removed, existing remote file kept', async () => {
  const sb = setup()
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  const remote = '/sdcard/Download/up.bin'
  const files = sb.transport.phones.get('USB-A')!.files
  files.set(remote, { data: Buffer.from('keep'), mtime: 5 })
  sb.transport.hooks.fault = new Error('adb: error: failed to copy: No space left on device')
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts())
  assert.equal(job.failureCode, 'no-space')
  assert.equal(files.get(remote)!.data.toString(), 'keep')
  assert.deepEqual([...files.keys()].filter(k => k.includes('.droidwire-')), [])
  sb.cleanup()
})

// --- source changes --------------------------------------------------------------------------

test('source changes while copying: nothing is published', async () => {
  const sb = setup()
  const phone = sb.transport.phones.get('USB-A')!
  sb.transport.hooks.mid = () => { phone.files.set(REMOTE, { data: bytes(1000, 5), mtime: 200 }) }
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'source-changed')
  assert.equal(fs.existsSync(dest(sb)), false)
  assert.deepEqual(leftovers(sb), [])
  sb.cleanup()
})

test('source changes between attempts: restart is refused until the user accepts, then uses the new file', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('error: device offline')
  const first = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(first.state, 'interrupted')
  sb.transport.hooks.fault = null
  sb.transport.phones.get('USB-A')!.files.set(REMOTE, { data: bytes(1200, 3), mtime: 300 })

  const second = await sb.runner.restart('dl-1', {}, opts())
  assert.equal(second.failureCode, 'source-changed')
  assert.equal(fs.existsSync(dest(sb)), false)
  const summary = (await sb.runner.list())[0]
  assert.equal(summary.needsConfirm, 'source')

  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), ConfirmationRequired)
  assert.equal(fs.existsSync(dest(sb)), false, 'refusal does not transfer anything')

  const third = await sb.runner.restart('dl-1', { acceptSourceChange: true }, opts())
  assert.equal(third.state, 'completed')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1200, 3))
  sb.cleanup()
})

test('source deleted: failed source-missing, not completed', async () => {
  const sb = setup()
  sb.transport.phones.get('USB-A')!.files.clear()
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.failureCode, 'source-missing')
  sb.cleanup()
})

test('local file edited during an upload: remote temp discarded, nothing published', async () => {
  const sb = setup()
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  fs.utimesSync(local, 1000, 1000)
  sb.transport.hooks.mid = () => { fs.writeFileSync(local, bytes(401)) }
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: '/sdcard/Download/up.bin' }, opts())
  assert.equal(job.failureCode, 'source-changed')
  const keys = [...sb.transport.phones.get('USB-A')!.files.keys()]
  assert.equal(keys.some(k => k.includes('up.bin')), false)
  sb.cleanup()
})

// --- destination collisions ------------------------------------------------------------------

test('a file appears at the destination during the copy: not overwritten, job failed', async () => {
  const sb = setup()
  sb.transport.hooks.mid = () => { fs.writeFileSync(dest(sb), 'someone else') }
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.failureCode, 'dest-appeared')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'someone else')
  assert.deepEqual(leftovers(sb), [])
  sb.cleanup()
})

test('a file appears in the instant before publishing: the no-clobber publish still refuses', async () => {
  const sb = setup({ boundary: p => { if (p === 'prepublish') fs.writeFileSync(dest(sb), 'raced in') } })
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.failureCode, 'dest-appeared')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'raced in')
  assert.deepEqual(leftovers(sb), [])
  sb.cleanup()
})

test('replace decision applies only while the destination is unchanged', async () => {
  const sb = setup()
  fs.writeFileSync(dest(sb), 'the file the user agreed to replace')
  fs.utimesSync(dest(sb), 1000, 1000)
  sb.transport.hooks.fault = new Error('error: device offline')
  const first = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(first.conflict, 'replace')
  assert.equal(first.state, 'interrupted')
  sb.transport.hooks.fault = null

  fs.writeFileSync(dest(sb), 'edited meanwhile') // the user touches it
  const second = await sb.runner.restart('dl-1', {}, opts())
  assert.equal(second.failureCode, 'dest-changed')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'edited meanwhile')
  assert.equal((await sb.runner.list())[0].needsConfirm, 'dest')
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), ConfirmationRequired)
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'edited meanwhile')

  const third = await sb.runner.restart('dl-1', { acceptDestChange: true }, opts())
  assert.equal(third.state, 'completed')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  sb.cleanup()
})

test('replace of an untouched destination succeeds', async () => {
  const sb = setup()
  fs.writeFileSync(dest(sb), 'old')
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'completed')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  sb.cleanup()
})

test('upload: a remote file that appears mid-transfer is not overwritten', async () => {
  const sb = setup()
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  const remote = '/sdcard/Download/up.bin'
  const files = sb.transport.phones.get('USB-A')!.files
  sb.transport.hooks.mid = () => { files.set(remote, { data: Buffer.from('theirs'), mtime: 9 }) }
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts())
  assert.equal(job.failureCode, 'dest-appeared')
  assert.equal(files.get(remote)!.data.toString(), 'theirs')
  assert.deepEqual([...files.keys()].filter(k => k.includes('.droidwire-')), [])
  sb.cleanup()
})

// --- cancellation, disconnect, quit ----------------------------------------------------------

async function untilLogged(sb: Sandbox): Promise<void> {
  for (let i = 0; i < 200 && sb.transport.log.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  assert.ok(sb.transport.log.length > 0, 'transfer never started')
}

test('cancel: cancelled, partial data removed, nothing published, restart is explicit and works', async () => {
  const sb = setup()
  let release!: () => void
  sb.transport.hooks.gate = new Promise<void>(r => { release = r })
  const ac = new AbortController()
  const running = sb.runner.start(pullSpec(sb), opts(ac.signal))
  await untilLogged(sb)
  ac.abort()
  release()
  const job = await running
  assert.equal(job.state, 'cancelled')
  assert.equal(job.failureCode, 'cancelled')
  assert.equal(fs.existsSync(dest(sb)), false)
  assert.deepEqual(leftovers(sb), [])

  sb.transport.hooks.gate = null
  assert.equal((await sb.runner.restart('dl-1', {}, opts())).state, 'completed')
  sb.cleanup()
})

test('disconnect mid-transfer: interrupted (not failed, not completed); partial data removed', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('adb: error: device offline')
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'interrupted')
  assert.equal(job.failureCode, 'device-disconnected')
  assert.deepEqual(leftovers(sb), [])
  assert.equal(fs.existsSync(dest(sb)), false)
  sb.cleanup()
})

test('normal quit marks running jobs interrupted by quit, before the transfer has even stopped', async () => {
  const sb = setup()
  let release!: () => void
  sb.transport.hooks.gate = new Promise<void>(r => { release = r })
  const ac = new AbortController()
  const running = sb.runner.start(pullSpec(sb), opts(ac.signal))
  await untilLogged(sb)
  sb.runner.shutdown()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  assert.equal(sb.runner.store.get('dl-1')!.failureCode, 'app-quit')
  ac.abort()
  release()
  const job = await running
  assert.equal(job.state, 'interrupted')
  assert.equal(job.failureCode, 'app-quit')
  assert.deepEqual(leftovers(sb), [])

  sb.relaunch({})
  assert.equal(sb.runner.recover(), 0, 'nothing left for crash recovery')
  sb.cleanup()
})

// --- device identity and switching ------------------------------------------------------------

test('a recovered job never goes to another phone', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('error: device offline')
  await sb.runner.start(pullSpec(sb), opts())
  sb.transport.hooks.fault = null
  // The original phone is gone; a different phone with the same file is connected
  sb.transport.online.delete('USB-A')
  sb.transport.addPhone('USB-B', { id: 'adb:hw:OTHER', label: 'Galaxy', files: new Map([[REMOTE, { data: bytes(1000), mtime: 100 }]]) })

  assert.equal((await sb.runner.list())[0].deviceConnected, false)
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  assert.equal(sb.transport.log.filter(l => l.includes('USB-B')).length, 0)
  assert.equal(fs.existsSync(dest(sb)), false)
  sb.cleanup()
})

test('the same phone on a new connection (USB to Wi-Fi) is found again by identity', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('error: device offline')
  await sb.runner.start(pullSpec(sb), opts())
  sb.transport.hooks.fault = null
  sb.transport.online.delete('USB-A')
  sb.transport.addPhone('192.168.1.20:41555', sb.transport.phones.get('USB-A')!)

  assert.equal((await sb.runner.list())[0].deviceConnected, true)
  const job = await sb.runner.restart('dl-1', {}, opts())
  assert.equal(job.state, 'completed')
  assert.equal(job.deviceConn, '192.168.1.20:41555')
  assert.ok(sb.transport.log.some(l => l.startsWith('pull 192.168.1.20:41555')))
  sb.cleanup()
})

test('a connection that now belongs to a different phone is rejected before any file is touched', async () => {
  const sb = setup()
  await sb.runner.create(pullSpec(sb))
  sb.transport.addPhone('USB-B', { id: 'adb:hw:OTHER', label: 'Galaxy', files: new Map([[REMOTE, { data: bytes(1000), mtime: 100 }]]) })
  const job = await sb.runner.run('dl-1', { transport: 'adb', serial: 'USB-B' }, opts())
  assert.equal(job.failureCode, 'device-mismatch')
  assert.equal(sb.transport.log.length, 0)
  sb.cleanup()
})

test('switching the active phone while queued work exists does not redirect it (job keeps its own context)', async () => {
  const sb = setup()
  sb.transport.addPhone('USB-B', { id: 'adb:hw:OTHER', label: 'Galaxy', files: new Map([[REMOTE, { data: bytes(1000, 2), mtime: 100 }]]) })
  const jobA = await sb.runner.start(pullSpec(sb, 'dl-a', A), opts())
  assert.equal(jobA.deviceId, 'adb:hw:PIXEL1')
  assert.ok(sb.transport.log.every(l => l.includes('USB-A')))
  sb.cleanup()
})

test('a phone that cannot be identified can transfer but is never restarted automatically', async () => {
  const sb = sandbox()
  sb.transport.addPhone('USB-A', { id: null, label: 'Mystery', files: new Map([[REMOTE, { data: bytes(100), mtime: 1 }]]) })
  sb.transport.hooks.fault = new Error('error: device offline')
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'interrupted')
  assert.equal((await sb.runner.list())[0].deviceIdentified, false)
  sb.transport.hooks.fault = null
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  sb.cleanup()
})

// --- housekeeping ----------------------------------------------------------------------------

test('restart is refused for completed and unknown jobs; dismiss removes the row', async () => {
  const sb = setup()
  await sb.runner.start(pullSpec(sb), opts())
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  await assert.rejects(sb.runner.restart('nope', {}, opts()), RestartRefused)
  await sb.runner.dismiss('dl-1')
  assert.equal(sb.runner.store.get('dl-1'), null)
  assert.ok(fs.existsSync(dest(sb)), 'dismissing a record never deletes the user file')
  sb.cleanup()
})

test('job ids are unique', async () => {
  const sb = setup()
  await sb.runner.create(pullSpec(sb))
  await assert.rejects(sb.runner.create(pullSpec(sb)), /already exists/)
  sb.cleanup()
})

// =====================================================================================================================
// Crash recovery needs proof, not a plausible-looking file
// =====================================================================================================================

test('crash after the hard link but before the temp file is removed: the shared inode proves the file is ours', async () => {
  const sb = setup({ boundary: p => { if (p === 'linked') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  assert.equal(leftovers(sb).length, 1, 'both names exist at the crash')
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'completed')
  assert.deepEqual(leftovers(sb), [])
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  sb.cleanup()
})

for (const point of ['finalizing', 'prepublish'] as const) {
  test(`a same-size file at the destination is NOT proof of completion (crash at "${point}")`, async () => {
    const sb = setup({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
    await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
    // The temp file vanishes and something else with exactly the expected size appears, as after a cleanup tool or a sync client
    for (const f of leftovers(sb)) fs.rmSync(path.join(sb.downloads, f))
    fs.writeFileSync(dest(sb), bytes(1000, 77))
    sb.relaunch({})
    sb.runner.recover()
    const job = sb.runner.store.get('dl-1')!
    assert.equal(job.state, 'interrupted')
    assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000, 77), 'the other file is left exactly as it was')
    sb.cleanup()
  })
}

test('the identical bytes written by someone else still do not count: only the file this job wrote does', async () => {
  const sb = setup({ boundary: p => { if (p === 'prepublish') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  for (const f of leftovers(sb)) fs.rmSync(path.join(sb.downloads, f))
  fs.writeFileSync(dest(sb), bytes(1000)) // same size AND same content, different file
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  sb.cleanup()
})

test('crash while the approved original is parked aside: recovery puts it back and the job is interrupted', async () => {
  const sb = setup({ boundary: p => { if (p === 'aside') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), 'approved original')
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  assert.equal(fs.existsSync(dest(sb)), false, 'the original is parked at the crash')
  sb.relaunch({})
  sb.runner.recover()
  const job = sb.runner.store.get('dl-1')!
  assert.equal(job.state, 'interrupted')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'approved original')
  assert.deepEqual(fs.readdirSync(sb.downloads).filter(n => n.includes('replaced') || n.includes('.droidwire-')), [])
  sb.cleanup()
})

test('crash after a replace linked the new file: complete by proof, the parked original is discarded', async () => {
  const sb = setup({ boundary: p => { if (p === 'linked') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), 'approved original')
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'completed')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  assert.deepEqual(fs.readdirSync(sb.downloads), ['photo ✓.jpg'])
  sb.cleanup()
})

test('crash while parked, and something new took the destination meanwhile: both files are kept and the user is told', async () => {
  const sb = setup({ boundary: p => { if (p === 'aside') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), 'approved original')
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  fs.writeFileSync(dest(sb), 'a newer file')
  sb.relaunch({})
  sb.runner.recover()
  const job = sb.runner.store.get('dl-1')!
  assert.equal(job.state, 'interrupted')
  assert.match(job.failureMessage ?? '', /Your original is kept as .*replaced/)
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'a newer file')
  assert.ok(fs.existsSync(job.backupPath!))
  assert.equal(fs.readFileSync(job.backupPath!, 'utf8'), 'approved original')
  sb.cleanup()
})

// =====================================================================================================================
// Concurrent destination changes
// =====================================================================================================================

test('replace: the file is edited after the last check but before it is moved - it is put back untouched, not overwritten', async () => {
  const sb = setup({ boundary: p => { if (p === 'prepublish') fs.writeFileSync(dest(sb), 'edited in the race window, longer than before') } })
  fs.writeFileSync(dest(sb), 'approved original')
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.failureCode, 'dest-changed')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'edited in the race window, longer than before')
  assert.deepEqual(fs.readdirSync(sb.downloads), ['photo ✓.jpg'], 'no parked copy and no temp file left')
  assert.equal(sb.runner.store.get('dl-1')!.backupPath, null)
  sb.cleanup()
})

test('replace: a new file takes the destination while the original is parked - nothing is lost, both are kept', async () => {
  const sb = setup({ boundary: p => { if (p === 'aside') fs.writeFileSync(dest(sb), 'racer') } })
  fs.writeFileSync(dest(sb), 'approved original')
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.failureCode, 'dest-appeared')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'racer')
  const parked = sb.runner.store.get('dl-1')!.backupPath!
  assert.equal(fs.readFileSync(parked, 'utf8'), 'approved original')
  assert.match(job.failureMessage ?? '', /The original is kept as/)
  sb.cleanup()
})

test('replace of the approved, unchanged file leaves no parked copy behind', async () => {
  const sb = setup()
  fs.writeFileSync(dest(sb), 'approved original')
  const job = await sb.runner.start(pullSpec(sb), opts())
  assert.equal(job.state, 'completed')
  assert.deepEqual(fs.readdirSync(sb.downloads), ['photo ✓.jpg'])
  assert.equal(job.backupPath, null)
  sb.cleanup()
})

test('upload replace: the remote file changes between the check and the move - restored, not overwritten', async () => {
  const sb = setup()
  const phone = sb.transport.phones.get('USB-A')!
  const remote = '/sdcard/Download/up.bin'
  phone.files.set(remote, { data: Buffer.from('approved'), mtime: 5 })
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  sb.transport.hooks.beforeMove = (from, to) => {
    if (from === remote) { phone.files.set(remote, { data: Buffer.from('changed meanwhile'), mtime: 99 }); sb.transport.hooks.beforeMove = undefined }
    void to
  }
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts())
  assert.equal(job.failureCode, 'dest-changed')
  assert.equal(phone.files.get(remote)!.data.toString(), 'changed meanwhile')
  assert.deepEqual([...phone.files.keys()].filter(k => k.includes('.droidwire-')), [])
  sb.cleanup()
})

test('upload: a file takes the destination in the instant of the final move - not overwritten', async () => {
  const sb = setup()
  const phone = sb.transport.phones.get('USB-A')!
  const remote = '/sdcard/Download/new.bin'
  const local = path.join(sb.root, 'new.bin')
  fs.writeFileSync(local, bytes(400))
  sb.transport.hooks.beforeMove = (_from, to) => { phone.files.set(to, { data: Buffer.from('theirs'), mtime: 3 }) }
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts())
  assert.equal(job.failureCode, 'dest-appeared')
  assert.equal(phone.files.get(remote)!.data.toString(), 'theirs')
  assert.deepEqual([...phone.files.keys()].filter(k => k.includes('.droidwire-')), [])
  sb.cleanup()
})

test('a connection that cannot enforce no-overwrite stops before sending anything, with no way to override it', async () => {
  const sb = setup()
  sb.transport.hooks.noNoClobber = true
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  const job = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: '/sdcard/Download/up.bin' }, opts())
  assert.equal(job.state, 'failed')
  assert.equal(job.failureCode, 'conflict-unenforceable')
  assert.equal(sb.transport.log.length, 0, 'no bytes were sent')
  assert.equal(sb.transport.phones.get('USB-A')!.files.size, 1, 'the phone is untouched')
  const summary = (await sb.runner.list())[0]
  assert.equal(summary.needsConfirm, null, 'there is no confirm that makes an unenforceable overwrite safe')
  await assert.rejects(sb.runner.restart('ul-1', { acceptDestChange: true }, opts()).then(j => { if (j.state !== 'completed') throw new Error('still stopped') }))
  assert.equal(sb.transport.phones.get('USB-A')!.files.size, 1)
  sb.cleanup()
})

test('a replace that is interrupted while the original is parked on the phone restores it on restart', async () => {
  const sb = setup()
  const phone = sb.transport.phones.get('USB-A')!
  const remote = '/sdcard/Download/up.bin'
  phone.files.set(remote, { data: Buffer.from('approved'), mtime: 5 })
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  sb.relaunch({ boundary: p => { if (p === 'aside') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts()), SimulatedCrash)
  assert.equal(phone.files.has(remote), false, 'parked at the crash')
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('ul-1')!.state, 'interrupted')
  // Restart first puts the original back, then re-runs the replace against it
  const again = await sb.runner.restart('ul-1', {}, opts())
  assert.equal(again.state, 'completed')
  assert.deepEqual(phone.files.get(remote)!.data, bytes(400))
  assert.deepEqual([...phone.files.keys()].filter(k => k.includes('.droidwire-')), [])
  sb.cleanup()
})

// =====================================================================================================================
// ZIP jobs: the same conflict, temp-file and recovery guarantees
// =====================================================================================================================

const zipSpec = (sb: Sandbox, id = 'dl-z') => ({ id, kind: 'zip-pull' as const, ctx: A, sourcePath: '/sdcard/Folder', destPath: path.join(sb.downloads, 'Folder.zip') })

test('zip: the archive is built at the temp name and published by the runner, never straight to the destination', async () => {
  const sb = setup()
  let sawTemp = false
  sb.transport.hooks.mid = () => { sawTemp = true; assert.equal(fs.existsSync(path.join(sb.downloads, 'Folder.zip')), false) }
  const job = await sb.runner.start(zipSpec(sb), opts())
  assert.equal(job.state, 'completed')
  assert.ok(sawTemp)
  assert.equal(job.tempPath, path.join(sb.downloads, '.droidwire-dl-z-a1.part'))
  assert.deepEqual(fs.readdirSync(sb.downloads), ['Folder.zip'])
  sb.cleanup()
})

test('zip: an existing archive is replaced only as approved and only while unchanged', async () => {
  const sb = setup()
  const zip = path.join(sb.downloads, 'Folder.zip')
  fs.writeFileSync(zip, 'old archive')
  fs.utimesSync(zip, 1000, 1000)
  sb.transport.hooks.fault = new Error('error: device offline')
  const first = await sb.runner.start(zipSpec(sb), opts())
  assert.equal(first.conflict, 'replace')
  sb.transport.hooks.fault = null
  fs.writeFileSync(zip, 'the user edited it')
  const second = await sb.runner.restart('dl-z', {}, opts())
  assert.equal(second.failureCode, 'dest-changed')
  assert.equal(fs.readFileSync(zip, 'utf8'), 'the user edited it')
  const third = await sb.runner.restart('dl-z', { acceptDestChange: true }, opts())
  assert.equal(third.state, 'completed')
  assert.equal(fs.readFileSync(zip, 'utf8'), 'PK-fake-zip')
  sb.cleanup()
})

test('zip: a file that appears at the destination during the download is not overwritten', async () => {
  const sb = setup()
  const zip = path.join(sb.downloads, 'Folder.zip')
  sb.transport.hooks.mid = () => { fs.writeFileSync(zip, 'racer') }
  const job = await sb.runner.start(zipSpec(sb), opts())
  assert.equal(job.failureCode, 'dest-appeared')
  assert.equal(fs.readFileSync(zip, 'utf8'), 'racer')
  assert.deepEqual(fs.readdirSync(sb.downloads), ['Folder.zip'])
  sb.cleanup()
})

test('zip: an empty archive is a failure, not a completion', async () => {
  const sb = setup()
  sb.transport.zipPull = async (_c, job) => { fs.writeFileSync(job.tempPath, '') }
  const job = await sb.runner.start(zipSpec(sb), opts())
  assert.equal(job.failureCode, 'verify-failed')
  assert.deepEqual(fs.readdirSync(sb.downloads), [])
  sb.cleanup()
})

for (const point of ['running', 'transferred', 'finalizing', 'prepublish'] as const) {
  test(`zip: crash at "${point}" leaves nothing published, removes the temp file, and restart rebuilds it`, async () => {
    const sb = setup({ boundary: p => { if (p === point) throw new SimulatedCrash(p) } })
    await assert.rejects(sb.runner.start(zipSpec(sb), opts()), SimulatedCrash)
    sb.relaunch({})
    sb.runner.recover()
    assert.equal(sb.runner.store.get('dl-z')!.state, 'interrupted')
    assert.deepEqual(fs.readdirSync(sb.downloads), [])
    assert.equal((await sb.runner.restart('dl-z', {}, opts())).state, 'completed')
    sb.cleanup()
  })
}

test('zip: crash right after publishing is completed by proof, and labelled as not content-verified', async () => {
  const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start(zipSpec(sb), opts()), SimulatedCrash)
  sb.relaunch({})
  sb.runner.recover()
  const job = sb.runner.store.get('dl-z')!
  assert.equal(job.state, 'completed')
  assert.equal(job.verify, 'none')
  sb.cleanup()
})

// =====================================================================================================================
// Device identity ambiguity
// =====================================================================================================================

test('two connected phones that claim the same identity: restart is refused rather than guessing one', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('error: device offline')
  await sb.runner.start(pullSpec(sb), opts())
  sb.transport.hooks.fault = null
  const twin = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: bytes(1000, 4), mtime: 100 }]]) }
  sb.transport.addPhone('192.168.1.9:5555', twin) // a second connection reporting the same hardware serial
  const summary = (await sb.runner.list())[0]
  assert.equal(summary.deviceConnected, false, 'not offered while it is ambiguous')
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), /cannot be told apart/)
  assert.equal(sb.transport.log.filter(l => l.startsWith('pull')).length, 1, 'only the original attempt ever pulled')
  sb.cleanup()
})

test('if the phones cannot even be listed, restart is refused', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('error: device offline')
  await sb.runner.start(pullSpec(sb), opts())
  sb.transport.connected = async () => { throw new Error('adb server failed to start') }
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), RestartRefused)
  sb.cleanup()
})

test('a connected phone with no usable identity never matches a job that has one', async () => {
  const sb = setup()
  sb.transport.hooks.fault = new Error('error: device offline')
  await sb.runner.start(pullSpec(sb), opts())
  sb.transport.online.delete('USB-A')
  sb.transport.addPhone('USB-X', { id: null, label: 'Pixel 4a', files: new Map([[REMOTE, { data: bytes(1000), mtime: 100 }]]) })
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), /not connected/)
  sb.cleanup()
})

test('a restart of an unidentified job is refused even when exactly one phone is connected', async () => {
  const sb = sandbox()
  sb.transport.addPhone('USB-A', { id: null, label: 'Mystery', files: new Map([[REMOTE, { data: bytes(100), mtime: 1 }]]) })
  sb.transport.hooks.fault = new Error('error: device offline')
  await sb.runner.start(pullSpec(sb), opts())
  sb.transport.hooks.fault = null
  await assert.rejects(sb.runner.restart('dl-1', {}, opts()), /cannot be identified/)
  sb.cleanup()
})

test('every attempt uses its own temp name, and the previous attempt\'s leftover is removed (an orphaned adb child may still delete its old path)', async () => {
  const sb = setup()
  const phone = sb.transport.phones.get('USB-A')!
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(400))
  const remote = '/sdcard/Download/up.bin'
  sb.transport.hooks.fault = new Error('error: device offline')
  const first = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: remote }, opts())
  const temp1 = first.tempPath!
  phone.files.set(temp1, { data: Buffer.from('orphan leftover'), mtime: 1 }) // what a crashed attempt leaves behind
  sb.transport.hooks.fault = null
  const second = await sb.runner.restart('ul-1', {}, opts())
  assert.equal(second.state, 'completed')
  assert.notEqual(second.tempPath, temp1)
  assert.match(temp1, /-a1\.part$/)
  assert.match(second.tempPath!, /-a2\.part$/)
  assert.equal(phone.files.has(temp1), false, 'the old attempt\'s temp file was removed')
  const pull = await sb.runner.start(pullSpec(sb), opts())
  assert.match(pull.tempPath!, /\.droidwire-dl-1-a1\.part$/)
  sb.cleanup()
})

test('a file name at the 255-byte limit transfers both ways: temp names do not depend on the real name', async () => {
  const sb = setup()
  const long = `${'n'.repeat(251)}.bin` // 255 bytes
  assert.equal(Buffer.byteLength(long), 255)
  const phone = sb.transport.phones.get('USB-A')!
  phone.files.set(`/sdcard/${long}`, { data: bytes(300), mtime: 5 })
  const pulled = await sb.runner.start({ id: 'dl-long', kind: 'pull', ctx: A, sourcePath: `/sdcard/${long}`, destPath: path.join(sb.downloads, long) }, opts())
  assert.equal(pulled.state, 'completed', pulled.failureMessage ?? '')
  assert.deepEqual(fs.readFileSync(path.join(sb.downloads, long)), bytes(300))
  const local = path.join(sb.root, long)
  fs.writeFileSync(local, bytes(200))
  const pushed = await sb.runner.start({ id: 'ul-long', kind: 'push', ctx: A, sourcePath: local, destPath: `/sdcard/Download/${long}` }, opts())
  assert.equal(pushed.state, 'completed', pushed.failureMessage ?? '')
  // a replace of such a name parks the original under a short name too
  const again = await sb.runner.start({ id: 'ul-long2', kind: 'push', ctx: A, sourcePath: local, destPath: `/sdcard/Download/${long}` }, opts())
  assert.equal(again.state, 'completed', again.failureMessage ?? '')
  sb.cleanup()
})

// --- F01 groundwork: verification policy is captured, never executed, never silently downgraded ----------

import { CHECKSUM_NOT_IMPLEMENTED } from '../src/main/jobs/runner.ts'
import { checksumSpy, forcePolicy } from './jobs-harness.ts'
import type { VerifyPolicy } from '../src/main/jobs/model.ts'

const NON_OFF: VerifyPolicy[] = ['best-effort', 'required']

test('policy defaults to off: no policy field on the row, and the job still completes with size verification', async () => {
  const sb = setup()
  const created = await sb.runner.create(pullSpec(sb))
  assert.equal(created.verifyPolicy, undefined)
  assert.equal(sb.runner.store.get('dl-1')!.verifyPolicy, undefined)
  const done = await sb.runner.run('dl-1', A, opts())
  assert.equal(done.state, 'completed')
  assert.equal(done.verify, 'size')
  sb.cleanup()
})

test('an explicit off policy behaves exactly like the default', async () => {
  const sb = setup()
  const job = await sb.runner.start({ ...pullSpec(sb), verifyPolicy: 'off' }, opts())
  assert.equal(job.state, 'completed')
  assert.equal(job.verifyPolicy, undefined)
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  sb.cleanup()
})

for (const policy of NON_OFF) {
  test(`create persists the captured ${policy} policy across a relaunch`, async () => {
    const sb = setup()
    await sb.runner.create({ ...pullSpec(sb), verifyPolicy: policy })
    assert.equal(sb.runner.store.get('dl-1')!.verifyPolicy, policy)
    sb.relaunch({})
    assert.equal(sb.runner.store.get('dl-1')!.verifyPolicy, policy)
    sb.cleanup()
  })
}

test('an unknown policy value is rejected before anything is stored', async () => {
  const sb = setup()
  for (const bad of ['sha256', '', 'REQUIRED', null, 1]) {
    await assert.rejects(sb.runner.create({ ...pullSpec(sb), verifyPolicy: bad as unknown as VerifyPolicy }), /Unknown verification policy/)
  }
  assert.equal(sb.runner.store.get('dl-1'), null)
  sb.cleanup()
})

for (const policy of NON_OFF) {
  for (const kind of ['zip-pull'] as const) {
    test(`${policy} ${kind} is refused as not implemented: no transfer, no hashing, no size-only completion`, async () => {
      const sb = setup()
      const spy = checksumSpy()
      sb.transport.checksum = spy.seam
      const spec = { id: 'j-1', kind, ctx: A, sourcePath: '/sdcard/DCIM', destPath: path.join(sb.downloads, 'DCIM.zip') }
      const job = await sb.runner.start({ ...spec, verifyPolicy: policy }, opts())
      assert.notEqual(job.state, 'completed')
      assert.equal(job.state, 'failed')
      assert.equal(job.verify, 'none')
      assert.equal(job.failureMessage, CHECKSUM_NOT_IMPLEMENTED)
      assert.equal(job.verifyPolicy, policy, 'the captured policy is kept, not downgraded')
      assert.deepEqual(sb.transport.log.filter(l => /^(pull|push|mv)/.test(l)), [], 'no data moved')
      assert.deepEqual(spy.calls, [], 'hashing seam untouched')
      assert.deepEqual(leftovers(sb), [])
      assert.equal(sb.runner.store.attempts('j-1')[0].outcome, 'failed')
      sb.cleanup()
    })
  }
}

test('restarting a refused policy job stays refused and keeps the policy', async () => {
  const sb = setup()
  const zip = { id: 'z-1', kind: 'zip-pull' as const, ctx: A, sourcePath: '/sdcard/DCIM', destPath: path.join(sb.downloads, 'DCIM.zip') }
  await sb.runner.start({ ...zip, verifyPolicy: 'required' }, opts())
  const again = await sb.runner.restart('z-1', {}, opts())
  assert.equal(again.state, 'failed')
  assert.equal(again.verifyPolicy, 'required')
  assert.equal(again.failureMessage, CHECKSUM_NOT_IMPLEMENTED)
  assert.equal(fs.existsSync(zip.destPath), false)
  sb.cleanup()
})

test('a policy changed away from off after creation is still honoured at run time (no stale default)', async () => {
  const sb = setup()
  const zipDest = path.join(sb.downloads, 'DCIM.zip')
  await sb.runner.create({ id: 'z-1', kind: 'zip-pull', ctx: A, sourcePath: '/sdcard/DCIM', destPath: zipDest })
  forcePolicy(sb, 'z-1', 'best-effort')
  const job = await sb.runner.run('z-1', A, opts())
  assert.equal(job.state, 'failed')
  assert.equal(fs.existsSync(zipDest), false)
  sb.cleanup()
})

// Recovery must never complete from publishProof / staging-only evidence under a checksum policy

for (const policy of NON_OFF) {
  test(`${policy}: crash right after publish is interrupted, never completed, and the published file is kept`, async () => {
    const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
    await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
    forcePolicy(sb, 'dl-1', policy)
    sb.relaunch({})
    assert.equal(sb.runner.recover(), 1)
    const job = sb.runner.store.get('dl-1')!
    assert.equal(job.state, 'interrupted')
    assert.equal(job.failureCode, 'crash')
    assert.equal(job.verify, 'none')
    assert.match(job.failureMessage ?? '', /Checksum verification had not finished/)
    assert.ok((job.failureMessage ?? '').includes(dest(sb)))
    assert.equal(sb.runner.store.attempts('dl-1')[0].outcome, 'interrupted')
    assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000), 'published file retained')
    assert.equal(job.verifyPolicy, policy)
    sb.cleanup()
  })
}

test('required: crash after a replace linked the new file keeps both the new file and the replaced original', async () => {
  const sb = setup({ boundary: p => { if (p === 'linked') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), 'approved original')
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  forcePolicy(sb, 'dl-1', 'required')
  sb.relaunch({})
  sb.runner.recover()
  const job = sb.runner.store.get('dl-1')!
  assert.equal(job.state, 'interrupted')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  assert.ok(job.backupPath, 'backup path stays recorded')
  assert.equal(fs.readFileSync(job.backupPath!, 'utf8'), 'approved original')
  assert.match(job.failureMessage ?? '', /Your original is kept as .*replaced/)
  sb.cleanup()
})

test('best-effort: crash before the destination was touched falls through to the shared interrupted path', async () => {
  const sb = setup({ boundary: p => { if (p === 'prepublish') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), bytes(1000, 9))
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  forcePolicy(sb, 'dl-1', 'best-effort')
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000, 9))
  sb.cleanup()
})

test('required: a parked original is still put back by recovery', async () => {
  const sb = setup({ boundary: p => { if (p === 'aside') throw new SimulatedCrash(p) } })
  fs.writeFileSync(dest(sb), 'approved original')
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  forcePolicy(sb, 'dl-1', 'required')
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'approved original')
  sb.cleanup()
})

test('required push crash and queued policy jobs are interrupted by recovery', async () => {
  const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  const local = path.join(sb.root, 'up.bin')
  fs.writeFileSync(local, bytes(500, 7))
  await assert.rejects(sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: '/sdcard/Download/up.bin' }, opts()), SimulatedCrash)
  forcePolicy(sb, 'ul-1', 'required')
  await sb.runner.create({ ...pullSpec(sb, 'q-1'), verifyPolicy: 'required' })
  sb.relaunch({})
  assert.equal(sb.runner.recover(), 2)
  assert.equal(sb.runner.store.get('ul-1')!.state, 'interrupted')
  assert.equal(sb.runner.store.get('q-1')!.state, 'interrupted')
  sb.cleanup()
})

test('source-driven: no direct hashing in the runner, refusal guard precedes identify, crash completion only behind the off path', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/main/jobs/runner.ts'), 'utf8')
  const code = src.split('\n').filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n')
  for (const forbidden of [/hashFileSha256\s*\(/, /'sha256'/, /verify: 'sha256'/]) assert.doesNotMatch(code, forbidden)
  const guard = code.indexOf("policyOf(job) !== 'off' && job.state === 'finalizing'")
  const completion = code.indexOf("'completed-after-crash'")
  assert.ok(guard > 0 && completion > guard, 'non-off guard precedes the only crash-completion path')
  assert.equal(code.split("'completed-after-crash'").length - 1, 1)
  assert.ok(code.indexOf('CHECKSUM_NOT_IMPLEMENTED)') < code.indexOf('const ident = await this.transport.identify(ctx)'), 'refusal precedes identify')
  assert.doesNotMatch(code.slice(code.indexOf('recover(): number'), code.indexOf('private unverifiedNote')), /commitComplete|commitStaging|verifyTransfer|verifyPublished/)
})

// QA follow-ups: refusal precedes the phone checks; recovery side effects and the remaining states

test('a refused policy job reports not-implemented even when the phone is offline or a different one', async () => {
  const sb = setup()
  const zipSpec = (id: string) => ({ id, kind: 'zip-pull' as const, ctx: A, sourcePath: '/sdcard/DCIM', destPath: path.join(sb.downloads, `${id}.zip`) })
  await sb.runner.create({ ...zipSpec('off-1'), verifyPolicy: 'required' })
  sb.transport.online.delete('USB-A')
  assert.equal((await sb.runner.run('off-1', A, opts())).failureMessage, CHECKSUM_NOT_IMPLEMENTED)
  sb.transport.online.add('USB-A')
  await sb.runner.create({ ...zipSpec('off-2'), verifyPolicy: 'best-effort' })
  sb.transport.phones.get('USB-A')!.id = 'adb:hw:OTHER'
  const j = await sb.runner.run('off-2', A, opts())
  assert.equal(j.failureMessage, CHECKSUM_NOT_IMPLEMENTED)
  assert.notEqual(j.failureCode, 'device-mismatch')
  sb.cleanup()
})

test('required: recovery drops the leftover temp link but keeps the published inode', async () => {
  const sb = setup({ boundary: p => { if (p === 'linked') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  const temp = sb.runner.store.get('dl-1')!.tempPath!
  assert.ok(fs.existsSync(temp), 'second hard link exists at the crash')
  forcePolicy(sb, 'dl-1', 'required')
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(fs.existsSync(temp), false)
  assert.deepEqual(fs.readFileSync(dest(sb)), bytes(1000))
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  sb.cleanup()
})

test('required: published file changed after the crash is not completed and is left untouched', async () => {
  const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  await assert.rejects(sb.runner.start(pullSpec(sb), opts()), SimulatedCrash)
  fs.writeFileSync(dest(sb), 'someone else')
  forcePolicy(sb, 'dl-1', 'required')
  sb.relaunch({})
  sb.runner.recover()
  assert.equal(sb.runner.store.get('dl-1')!.state, 'interrupted')
  assert.equal(fs.readFileSync(dest(sb), 'utf8'), 'someone else')
  sb.cleanup()
})

for (const policy of NON_OFF) {
  test(`${policy}: zip-pull crash after publish is interrupted, archive kept`, async () => {
    const sb = setup({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
    const zip = path.join(sb.downloads, 'DCIM.zip')
    await assert.rejects(sb.runner.start({ id: 'z-1', kind: 'zip-pull', ctx: A, sourcePath: '/sdcard/DCIM', destPath: zip }, opts()), SimulatedCrash)
    forcePolicy(sb, 'z-1', policy)
    sb.relaunch({})
    sb.runner.recover()
    assert.equal(sb.runner.store.get('z-1')!.state, 'interrupted')
    assert.ok(fs.existsSync(zip))
    sb.cleanup()
  })
}
