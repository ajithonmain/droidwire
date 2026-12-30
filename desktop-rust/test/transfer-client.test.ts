import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { DeviceContext, TransferProgress } from '@droidwire/shared'
import { TransferClient, type BatchSummary, type TransferClientApi } from '../src/renderer/lib/transferClient.ts'

const A: DeviceContext = { transport: 'adb', serial: 'A' }
const flush = (): Promise<void> => new Promise(r => setImmediate(r))

function entry(id: string, status: TransferProgress['status'], extra: Partial<TransferProgress> = {}): TransferProgress {
  return { id, fileName: id, filePath: `/sdcard/${id}`, direction: 'download', totalBytes: 10, transferredBytes: 0, speedBps: 0, status, device: A, ...extra }
}

function harness() {
  const calls: string[] = []
  let current: TransferProgress[] = []
  let onChange: (e: TransferProgress[]) => void = () => {}
  const changed = (e: TransferProgress[]): void => { current = e; onChange(e) }
  let progress: (p: unknown) => void = () => {}
  let refuse: string | null = null
  const api: TransferClientApi = {
    queueSnapshot: async () => [],
    // Like the main process: the new entry is published before the call returns
    queueDownload: async (remote, name, id, ctx, kind) => {
      calls.push(`download ${id} ${remote} ${name} ${ctx.serial} ${kind}`)
      await Promise.resolve()
      if (refuse) throw new Error(`Error invoking remote method 'queue:download': Error: ${refuse}`)
      changed([entry(id, 'pending', { fileName: name }), ...current])
    },
    queueUpload: async (local, dir, name, id) => {
      calls.push(`upload ${id} ${local} ${dir} ${name}`)
      await Promise.resolve()
      if (refuse) throw new Error(refuse)
      changed([entry(id, 'pending', { direction: 'upload' }), ...current])
    },
    queueCancel: async id => { calls.push(`cancel ${id}`) },
    queuePause: async id => { calls.push(`pause ${id}`) },
    queueResume: async id => { calls.push(`resume ${id}`) },
    queueReorder: async (id, d) => { calls.push(`reorder ${id} ${d}`) },
    queueDismiss: async id => { calls.push(`dismiss ${id}`) },
    queueRetry: async id => { calls.push(`retry ${id}`) },
    onQueueChanged: cb => { onChange = cb; return () => {} },
    onTransferProgress: cb => { progress = cb; return () => {} },
  }
  const done: TransferProgress[] = []
  const batches: BatchSummary[] = []
  const client = new TransferClient(api, { onRecordDone: t => done.push(t), onBatchComplete: b => batches.push(b) })
  client.connect()
  return { client, calls, done, batches, push: (e: TransferProgress[]) => changed(e), progress: (p: unknown) => progress(p), refuse: (m: string | null) => { refuse = m } }
}

test('the client holds no queue state: entries exist only as the main process reports them', async () => {
  const h = harness()
  const id = h.client.download('/sdcard/a', 'a', A)
  assert.deepEqual(h.client.getSnapshot(), [])
  h.push([entry(id, 'pending')])
  assert.equal(h.client.getSnapshot()[0].status, 'pending')
  h.push([entry(id, 'active')])
  assert.equal(h.client.getSnapshot()[0].status, 'active')
  assert.match(h.calls[0], /^download dl-.* \/sdcard\/a a A file$/)
})

test('byte progress updates only running entries and never changes status', () => {
  const h = harness()
  h.push([entry('a', 'active'), entry('b', 'pending'), entry('c', 'done')])
  h.progress({ id: 'a', transferredBytes: 5, totalBytes: 10, speedBps: 7, status: 'done' }) // a stray status is ignored
  h.progress({ id: 'b', transferredBytes: 5 })
  h.progress({ id: 'c', transferredBytes: 5 })
  const by = Object.fromEntries(h.client.getSnapshot().map(t => [t.id, t]))
  assert.equal(by.a.transferredBytes, 5)
  assert.equal(by.a.status, 'active')
  assert.equal(by.b.transferredBytes, 0)
  assert.equal(by.c.transferredBytes, 0)
})

test('an upload promise settles true on done and false on error, cancel or vanishing from the queue', async () => {
  const h = harness()
  const ok = h.client.upload('/Users/me/a', '/sdcard/', 'a', A)
  const bad = h.client.upload('/Users/me/b', '/sdcard', undefined, A)
  const gone = h.client.upload('/Users/me/c', '/sdcard', 'c', A)
  const cancelled = h.client.upload('/Users/me/d', '/sdcard', 'd', A)
  await flush()
  const ids = h.calls.map(c => c.split(' ')[1])
  h.push([entry(ids[0], 'active', { direction: 'upload' }), entry(ids[1], 'active'), entry(ids[2], 'pending'), entry(ids[3], 'active')])
  h.push([entry(ids[0], 'done'), entry(ids[1], 'error', { error: 'x' }), entry(ids[2], 'pending'), entry(ids[3], 'cancelled')])
  h.push([entry(ids[0], 'done'), entry(ids[1], 'error')]) // c was dismissed
  assert.deepEqual(await Promise.race([Promise.all([ok, bad, gone, cancelled]), new Promise(r => setTimeout(() => r('hung'), 300))]), [true, false, false, false])
})

test('a running upload does not settle until the main process says it has stopped', async () => {
  const h = harness()
  const p = h.client.upload('/Users/me/a', '/sdcard', 'a', A)
  await flush()
  const id = h.calls[0].split(' ')[1]
  h.push([entry(id, 'active')])
  await h.client.cancel(id)
  h.push([entry(id, 'cancelling')])
  assert.equal(await Promise.race([p, new Promise(r => setTimeout(() => r('pending'), 50))]), 'pending')
  h.push([entry(id, 'cancelled')])
  assert.equal(await p, false)
})

test('an enqueue the main process refuses is shown as an error and settles an upload as false', async () => {
  const h = harness()
  h.refuse('Invalid remote path')
  const p = h.client.upload('/Users/me/a', '/sdcard', 'a', A)
  assert.equal(await p, false)
  const snap = h.client.getSnapshot()
  assert.equal(snap.length, 1)
  assert.equal(snap[0].status, 'error')
  assert.equal(snap[0].error, 'Invalid remote path')
  h.client.dismiss(snap[0].id)
  assert.equal(h.client.getSnapshot().length, 0)
  assert.ok(!h.calls.some(c => c.startsWith('dismiss')), 'a local-only entry never reaches the main process')
})

test('completed transfers are recorded once and the batch summary fires when the queue drains', async () => {
  const h = harness()
  const a = h.client.download('/sdcard/a', 'a', A)
  const b = h.client.download('/sdcard/b', 'b', A)
  await flush()
  h.push([entry(a, 'done'), entry(b, 'active')])
  h.push([entry(a, 'done'), entry(b, 'active')])
  assert.equal(h.done.length, 1)
  assert.equal(h.batches.length, 0)
  h.push([entry(a, 'done'), entry(b, 'error')])
  assert.deepEqual(h.batches, [{ total: 2, done: 1, failed: 1 }])
})

test('the batch is not complete while an enqueue is still in flight or a cancel is still stopping', async () => {
  const h = harness()
  const id = h.client.download('/sdcard/a', 'a', A)
  assert.equal(h.batches.length, 0)
  await flush()
  h.push([entry(id, 'cancelling')])
  assert.equal(h.batches.length, 0)
  h.push([entry(id, 'cancelled')])
  assert.equal(h.batches.length, 1)
})

test('retry restarts the same job in the main process; only a refused enqueue (no record) is queued afresh', async () => {
  const h = harness()
  const B: DeviceContext = { transport: 'adb', serial: 'B' }
  h.client.retry(entry('x', 'error', { device: B, direction: 'upload' }))
  await flush()
  assert.deepEqual(h.calls, ['retry x'], 'same id: the job keeps its identity, fingerprints and conflict decision')

  h.refuse('Invalid remote path')
  h.client.download('/sdcard/My Folder', 'My Folder.zip', B, 'folder')
  await flush()
  h.refuse(null)
  const refused = h.client.getSnapshot().find(t => t.status === 'error')!
  h.client.retry(refused)
  await flush()
  assert.match(h.calls[h.calls.length - 1], /^download dl-.* \/sdcard\/My Folder My Folder\.zip B folder$/)
})

test('pause is offered for queued transfers and active downloads only', () => {
  const h = harness()
  assert.equal(h.client.canPause(entry('a', 'pending')), true)
  assert.equal(h.client.canPause(entry('a', 'active')), true)
  assert.equal(h.client.canPause(entry('a', 'active', { direction: 'upload' })), false)
  assert.equal(h.client.canPause(entry('a', 'done')), false)
})
