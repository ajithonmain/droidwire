import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, opts, sandbox, type FakePhone } from './jobs-harness.ts'

const REMOTE = '/sdcard/DCIM/photo.jpg'
const DATA = bytes(4096)
const ORIG = 'approved original'
function rig(env: Parameters<typeof sandbox>[0] = {}) {
  const sb = sandbox(env)
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: DATA, mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  sb.transport.checksum = new FakeChecksum(sb.transport)
  const dest = path.join(sb.downloads, 'photo.jpg')
  return { sb, dest, aside: path.join(sb.downloads, '.droidwire-replaced-dl-1-1') }
}
const pull = (r: ReturnType<typeof rig>, policy: VerifyPolicy | undefined, id = 'dl-1') => ({ id, kind: 'pull' as const, ctx: A, sourcePath: REMOTE, destPath: r.dest, verifyPolicy: policy })
const withOrig = (r: ReturnType<typeof rig>) => { fs.writeFileSync(r.dest, ORIG); fs.utimesSync(r.dest, 1000, 1000) }

function takeover(r: ReturnType<typeof rig>, to: string) {
  const st = r.sb.runner.store
  st.endAttempt('dl-1', 1, 'interrupted', 'app-quit', 1)
  st.update('dl-1', { state: 'interrupted' })
  st.update('dl-1', { state: 'queued' })
  st.update('dl-1', { state: 'running', attempts: 2, deviceConn: 'USB-A', tempPath: to })
  st.beginAttempt({ jobId: 'dl-1', n: 2, startedAt: 2, deviceConn: 'USB-A', tempPath: to })
}

for (const policy of ['best-effort', 'required'] as VerifyPolicy[]) {
  test(`X1 ${policy}: after failed corrupt publish, user accepts dest change: original stays named`, async () => {
    const holder: { r?: ReturnType<typeof rig> } = {}
    const r = rig({ boundary: p => { if (p === 'published') fs.writeFileSync(holder.r!.dest, bytes(4096, 9)) } })
    holder.r = r
    withOrig(r)
    const j1 = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(j1.state, 'failed')
    assert.equal(j1.backupPath, r.aside)
    await r.sb.runner.restart('dl-1', {}, opts()).catch(() => undefined)
    const j3 = await r.sb.runner.restart('dl-1', { acceptDestChange: true }, opts()).catch(() => r.sb.runner.store.get('dl-1')!)
    assert.equal(fs.readFileSync(r.aside, 'utf8'), ORIG, 'original on disk')
    assert.equal(j3.backupPath, r.aside, 'still named')
    assert.equal(j3.state, 'failed')
    r.sb.cleanup()
  })
  test(`X2 ${policy}: user deletes failed publish, retry restores then completes, no orphan`, async () => {
    const holder: { r?: ReturnType<typeof rig> } = {}
    let once = true
    const r = rig({ boundary: p => { if (p === 'published' && once) { once = false; fs.writeFileSync(holder.r!.dest, bytes(4096, 9)) } } })
    holder.r = r
    withOrig(r)
    const j1 = await r.sb.runner.start(pull(r, policy), opts())
    assert.equal(j1.state, 'failed')
    fs.rmSync(r.dest)
    const j2 = await r.sb.runner.restart('dl-1', {}, opts())
    assert.equal(j2.state, 'completed')
    assert.deepEqual(fs.readFileSync(r.dest), DATA)
    assert.deepEqual(fs.readdirSync(r.sb.downloads).sort(), ['photo.jpg'])
    assert.equal(j2.backupPath, null)
    r.sb.cleanup()
  })
  test(`X2b ${policy}: user deletes failed publish AND first retry fails after restore: original is on dest`, async () => {
    // retained backup restored by 3b, then the transfer is cancelled by a fault; original must be at dest not lost
    const holder: { r?: ReturnType<typeof rig> } = {}
    let once = true
    const r = rig({ boundary: p => { if (p === 'published' && once) { once = false; fs.writeFileSync(holder.r!.dest, bytes(4096, 9)) } } })
    holder.r = r
    withOrig(r)
    await r.sb.runner.start(pull(r, policy), opts())
    fs.rmSync(r.dest)
    r.sb.transport.hooks.fault = new Error('boom')
    const j2 = await r.sb.runner.restart('dl-1', {}, opts())
    assert.equal(j2.state, 'failed')
    assert.equal(fs.readFileSync(r.dest, 'utf8'), ORIG, 'restored original in place')
    assert.deepEqual(fs.readdirSync(r.sb.downloads).sort(), ['photo.jpg'])
    r.sb.cleanup()
  })
  test(`X3 ${policy}: retained-backup message is not duplicated`, async () => {
    const holder: { r?: ReturnType<typeof rig> } = {}
    const r = rig({ boundary: p => { if (p === 'published') fs.writeFileSync(holder.r!.dest, bytes(4096, 9)) } })
    holder.r = r
    withOrig(r)
    await r.sb.runner.start(pull(r, policy), opts())
    const j = await r.sb.runner.restart('dl-1', { acceptDestChange: true }, opts()).catch(() => r.sb.runner.store.get('dl-1')!)
    const m = j.failureMessage ?? ''
    assert.equal(m.split(r.aside).length - 1, 1, m)
    r.sb.cleanup()
  })
}
test('X4 off job: failure message never gets the original-kept note', async () => {
  const r = rig()
  withOrig(r)
  await r.sb.runner.create(pull(r, undefined))
  r.sb.runner.store.update('dl-1', { backupPath: r.aside })
  r.sb.transport.phones.get('USB-A')!.files.delete(REMOTE)
  const j = await r.sb.runner.run('dl-1', A, opts())
  assert.equal(j.state, 'failed')
  assert.ok(!(j.failureMessage ?? '').includes('original is kept'), j.failureMessage ?? '')
  r.sb.cleanup()
})
// ownership on direct fails inside attempt(): newer attempt must not be failed
for (const [name, point, mutate] of [
  ['finalizing->late dest', 'finalizing', (r: ReturnType<typeof rig>) => fs.writeFileSync(r.dest, 'someone')],
  ['prepublish->dest-appeared', 'prepublish', (r: ReturnType<typeof rig>) => fs.writeFileSync(r.dest, 'someone')],
  ['published->size', 'published', (r: ReturnType<typeof rig>) => fs.writeFileSync(r.dest, 'x')],
  ['running->checkDest', 'running', (r: ReturnType<typeof rig>) => fs.writeFileSync(r.dest, 'someone')],
] as const) {
  for (const policy of [undefined, 'best-effort'] as const) {
    test(`X5 ${policy ?? 'off'} newer attempt not failed by ${name}`, async () => {
      const holder: { r?: ReturnType<typeof rig> } = {}
      let done = false
      const r = rig({ boundary: p => { if (p === point && !done) { done = true; takeover(holder.r!, '/nonexistent/x.part'); mutate(holder.r!) } } })
      holder.r = r
      await r.sb.runner.create(pull(r, policy))
      await r.sb.runner.run('dl-1', A, opts()).catch(() => {})
      const j = r.sb.runner.store.get('dl-1')!
      assert.equal(j.state, 'running')
      assert.equal(j.attempts, 2)
      r.sb.cleanup()
    })
  }
}
for (const policy of ['best-effort', 'required'] as VerifyPolicy[]) {
  test(`X6 ${policy}: restored-by-retry original leaves no stale backupPath or message`, async () => {
    const holder: { r?: ReturnType<typeof rig> } = {}
    let once = true
    const r = rig({ boundary: p => { if (p === 'published' && once) { once = false; fs.writeFileSync(holder.r!.dest, bytes(4096, 9)) } } })
    holder.r = r
    withOrig(r)
    await r.sb.runner.start(pull(r, policy), opts())
    fs.rmSync(r.dest)
    r.sb.transport.hooks.fault = new Error('boom')
    const j2 = await r.sb.runner.restart('dl-1', {}, opts())
    assert.equal(j2.backupPath, null)
    assert.ok(!(j2.failureMessage ?? '').includes('original is kept'), j2.failureMessage ?? '')
    r.sb.cleanup()
  })
  test(`X7 ${policy}: push aside fingerprint mismatch puts original back and clears backupPath, no stale note`, async () => {
    const sb = sandbox()
    const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map() }
    sb.transport.addPhone('USB-A', phone)
    sb.transport.checksum = new FakeChecksum(sb.transport)
    const RD = '/sdcard/Download/up file.bin'
    phone.files.set(RD, { data: Buffer.from(ORIG), mtime: 5 })
    const local = path.join(sb.root, 'up.bin'); fs.writeFileSync(local, bytes(600, 7))
    sb.transport.hooks.beforeMove = (from, to) => { if (from === RD && to.includes('replaced')) phone.files.set(RD, { data: Buffer.from('changed!!'), mtime: 9 }) }
    const j = await sb.runner.start({ id: 'ul-1', kind: 'push', ctx: A, sourcePath: local, destPath: RD, verifyPolicy: policy }, opts())
    assert.equal(j.state, 'failed')
    assert.equal(j.failureCode, 'dest-changed')
    assert.equal(j.backupPath, null)
    assert.ok(!(j.failureMessage ?? '').includes('original is kept'), j.failureMessage ?? '')
    sb.cleanup()
  })
}
