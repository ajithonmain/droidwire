import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { DeviceContext, TransferProgress } from '@droidwire/shared'
import { JobQueue, type EnqueueSpec, type QueueRunner } from '../src/main/jobs/queue.ts'
import { RestartRefused, type ProgressOpts } from '../src/main/jobs/runner.ts'
import type { JobRecord } from '../src/main/jobs/model.ts'
import { A, bytes, sandbox } from './jobs-harness.ts'

const B: DeviceContext = { transport: 'adb', serial: 'PHONE_B' }
const flush = (): Promise<void> => new Promise(r => setImmediate(r))

function rec(id: string, state: JobRecord['state'], code: JobRecord['failureCode'] = null, message: string | null = null): JobRecord {
  return { id, state, failureCode: code, failureMessage: message, bytesTotal: 10, destPath: `/dl/${id}`, kind: 'pull' } as unknown as JobRecord
}

/** A queue runner the test drives by hand, with the persisted state of each job. */
function fake() {
  const rows = new Map<string, JobRecord['state']>()
  const runs: Array<{ id: string; ctx: DeviceContext; opts: ProgressOpts; finish: (state: JobRecord['state'], code?: JobRecord['failureCode'], msg?: string) => void }> = []
  const log: string[] = []
  const events: TransferProgress[][] = []
  const progress: string[] = []
  let createFails: string | null = null
  let createGate: Promise<void> | null = null
  const runner: QueueRunner = {
    create: async spec => {
      log.push(`create ${spec.id}`)
      if (createGate) await createGate
      if (createFails) throw new Error(createFails)
      rows.set(spec.id, 'queued')
      return rec(spec.id, 'queued')
    },
    run: (id, ctx, opts) => new Promise(resolve => {
      rows.set(id, 'running')
      runs.push({ id, ctx, opts, finish: (state, code = null, msg = null as unknown as string) => { rows.set(id, state); resolve(rec(id, state, code, msg)) } })
    }),
    requeue: id => { log.push(`requeue ${id}`); rows.set(id, 'queued'); return rec(id, 'queued') },
    cancelQueued: id => { if (rows.get(id) === 'queued') { rows.set(id, 'cancelled'); log.push(`cancelQueued ${id}`) } },
    prepareRestart: async (id) => {
      if (id === 'refused') throw new RestartRefused('not connected')
      rows.set(id, 'queued')
      return { ctx: B, job: { ...rec(id, 'queued'), kind: 'pull', sourcePath: '/sdcard/x', destPath: '/dl/x', bytesTotal: 5 } as unknown as JobRecord }
    },
    dismiss: async id => { log.push(`dismiss ${id}`); rows.delete(id) },
    shutdown: () => { log.push('shutdown') },
    store: { get: id => (rows.has(id) ? rec(id, rows.get(id) as JobRecord['state']) : null) },
  }
  const q = new JobQueue(runner, { snapshot: e => events.push(e), progress: p => progress.push(`${p.id}:${p.transferredBytes}`) }, { maxActive: 2 })
  return { q, rows, runs, log, events, progress, setCreateFails: (m: string | null) => { createFails = m }, setGate: (g: Promise<void> | null) => { createGate = g } }
}

const dl = (id: string, ctx: DeviceContext = A): EnqueueSpec => ({ id, kind: 'pull', ctx, sourcePath: `/sdcard/${id}`, destPath: `/dl/${id}`, displayPath: `/sdcard/${id}`, fileName: id })
const ul = (id: string): EnqueueSpec => ({ id, kind: 'push', ctx: A, sourcePath: `/Users/me/${id}`, destPath: `/sdcard/${id}`, displayPath: `/sdcard/${id}`, fileName: id })
const status = (f: ReturnType<typeof fake>, id: string) => f.q.snapshot().find(t => t.id === id)?.status

test('every transfer has a persisted row before it starts, and at most maxActive run', async () => {
  const f = fake()
  await Promise.all(['a', 'b', 'c', 'd'].map(id => f.q.enqueue(dl(id))))
  assert.deepEqual([...f.rows.keys()].sort(), ['a', 'b', 'c', 'd'], 'rows exist for transfers that have not started')
  assert.equal(f.runs.length, 2)
  assert.deepEqual(['a', 'b', 'c', 'd'].map(id => status(f, id)), ['active', 'active', 'pending', 'pending'])
  assert.deepEqual(f.runs.map(r => r.id), ['a', 'b'], 'oldest first')
  f.runs[0].finish('completed')
  await flush()
  assert.equal(f.runs.length, 3)
  assert.equal(f.runs[2].id, 'c')
  assert.equal(status(f, 'a'), 'done')
})

test('an entry is visible immediately, but is not started until its record has been written', async () => {
  const f = fake()
  let open!: () => void
  f.setGate(new Promise<void>(r => { open = r }))
  const queued = f.q.enqueue(dl('a'))
  assert.equal(status(f, 'a'), 'pending')
  await flush()
  assert.equal(f.runs.length, 0, 'not started: the row is not durable yet')
  open()
  await queued
  assert.equal(f.runs.length, 1)
})

test('a transfer keeps the phone it was queued for, including after pause and resume', async () => {
  const f = fake()
  await f.q.enqueue(dl('a', A))
  assert.deepEqual(f.runs[0].ctx, A)
  f.q.pause('a')
  assert.equal(status(f, 'a'), 'paused')
  assert.equal(f.runs[0].opts.signal.aborted, true)
  f.runs[0].finish('cancelled', 'cancelled')
  await flush()
  assert.equal(status(f, 'a'), 'paused', 'the late cancel does not override the user\'s pause')
  f.q.resume('a')
  assert.deepEqual(f.log.filter(l => l.startsWith('requeue')), ['requeue a'])
  assert.equal(f.runs.length, 2)
  assert.deepEqual(f.runs[1].ctx, A)
})

test('resume while the native work is still stopping waits for it, then runs again', async () => {
  const f = fake()
  await f.q.enqueue(dl('a'))
  f.q.pause('a')
  f.q.resume('a')
  assert.equal(f.runs.length, 1, 'not restarted while the first run is still winding down')
  f.runs[0].finish('cancelled', 'cancelled')
  await flush()
  assert.equal(f.runs.length, 2)
  assert.equal(status(f, 'a'), 'active')
})

test('only queued transfers and active downloads can pause', async () => {
  const f = fake()
  await f.q.enqueue(ul('u'))
  await f.q.enqueue(dl('d1'))
  await f.q.enqueue(dl('d2'))
  assert.equal(f.q.canPause('u'), false)
  assert.equal(f.q.canPause('d1'), true)
  assert.equal(f.q.canPause('d2'), true)
  f.q.pause('u')
  assert.equal(status(f, 'u'), 'active', 'pausing an active upload is refused')
})

test('cancel of a running transfer is "cancelling" until the native work has stopped, and holds its slot', async () => {
  const f = fake()
  await Promise.all(['a', 'b', 'c'].map(id => f.q.enqueue(dl(id))))
  f.q.cancel('a')
  assert.equal(status(f, 'a'), 'cancelling')
  assert.ok(f.q.snapshot().find(t => t.id === 'a')!.cancelRequestedAt)
  assert.equal(f.runs[0].opts.signal.aborted, true)
  f.runs[1].finish('completed') // b ends; c wants a slot, but a still holds one
  await flush()
  assert.equal(f.runs.length, 3, 'c started in the slot b freed')
  f.runs[0].finish('cancelled', 'cancelled')
  await flush()
  assert.equal(status(f, 'a'), 'cancelled')
})

test('a transfer that finishes before the cancel took effect is reported done, not cancelled', async () => {
  const f = fake()
  await f.q.enqueue(dl('a'))
  f.q.cancel('a')
  f.runs[0].finish('completed')
  await flush()
  assert.equal(status(f, 'a'), 'done')
})

test('cancelling a queued transfer cancels its record and it never starts', async () => {
  const f = fake()
  await Promise.all(['a', 'b', 'c'].map(id => f.q.enqueue(dl(id))))
  f.q.cancel('c')
  assert.equal(status(f, 'c'), 'cancelled')
  assert.equal(f.rows.get('c'), 'cancelled')
  f.runs[0].finish('completed')
  f.runs[1].finish('completed')
  await flush()
  assert.deepEqual(f.runs.map(r => r.id), ['a', 'b'])
})

test('reorder moves only queued transfers', async () => {
  const f = fake()
  await Promise.all(['a', 'b', 'c', 'd'].map(id => f.q.enqueue(dl(id))))
  f.q.reorder('d', 'up')
  f.q.reorder('a', 'down') // running: ignored
  assert.deepEqual(f.q.snapshot().filter(t => t.status === 'pending').map(t => t.id).reverse(), ['d', 'c'])
  f.runs[0].finish('completed')
  await flush()
  assert.equal(f.runs[2].id, 'd')
})

test('failures and unknown errors surface on the entry; dismissing a failed one discards its record, a done one keeps it', async () => {
  const f = fake()
  await f.q.enqueue(dl('bad'))
  await f.q.enqueue(dl('good'))
  f.runs[0].finish('failed', 'no-space', 'Not enough free space')
  f.runs[1].finish('completed')
  await flush()
  assert.equal(status(f, 'bad'), 'error')
  assert.equal(f.q.snapshot().find(t => t.id === 'bad')!.error, 'Not enough free space')
  await f.q.dismiss('good')
  assert.equal(f.rows.get('good'), 'completed', 'history stays')
  await f.q.dismiss('bad')
  assert.equal(f.rows.has('bad'), false, 'an acknowledged failure does not come back after a relaunch')
  assert.equal(f.q.has('bad'), false)
})

test('a transfer whose record could not be written is an error, not a silent drop', async () => {
  const f = fake()
  f.setCreateFails('disk I/O error')
  await assert.rejects(f.q.enqueue(dl('a')), /disk I\/O error/)
  assert.equal(status(f, 'a'), 'error')
  assert.equal(f.runs.length, 0)
})

test('dismissing an entry while its record is still being written leaves no orphan row', async () => {
  const f = fake()
  let open!: () => void
  f.setGate(new Promise<void>(r => { open = r }))
  const queued = f.q.enqueue(dl('a'))
  await f.q.dismiss('a')
  open()
  await queued
  assert.equal(f.rows.has('a'), false)
  assert.equal(f.runs.length, 0)
})

test('waitFor settles with the final outcome', async () => {
  const f = fake()
  await f.q.enqueue(dl('a'))
  const waiting = f.q.waitFor('a')
  f.runs[0].finish('failed', 'io-error', 'boom')
  const final = await waiting
  assert.equal(final.status, 'error')
  assert.equal(final.error, 'boom')
})

test('a recovered job rejoins the queue on the phone it belongs to; a refused restart adds nothing', async () => {
  const f = fake()
  await assert.rejects(f.q.adopt('refused', {}), RestartRefused)
  assert.equal(f.q.snapshot().length, 0)
  await f.q.adopt('old', {})
  assert.equal(status(f, 'old'), 'active')
  assert.deepEqual(f.runs[0].ctx, B)
  await assert.rejects(f.q.adopt('old', {}), /already in the queue/)
})

test('retry puts the same job back in the queue; if the restart rules refuse, the entry leaves and the job stays recorded', async () => {
  const f = fake()
  await f.q.enqueue(dl('a'))
  f.runs[0].finish('failed', 'io-error', 'boom')
  await flush()
  assert.equal(status(f, 'a'), 'error')
  await f.q.retry('a')
  assert.equal(status(f, 'a'), 'active')
  assert.equal(f.runs.length, 2)
  assert.deepEqual(f.runs[1].ctx, B, 'the phone comes from the restart rules (identity), not from the old entry')
  f.runs[1].finish('failed', 'device-mismatch', 'x')
  await flush()
  // A refusal: the entry is removed, the row is not
  const f2 = fake()
  await f2.q.enqueue(dl('refused'))
  f2.runs[0].finish('failed', 'source-changed', 'changed')
  await flush()
  await assert.rejects(f2.q.retry('refused'), RestartRefused)
  assert.equal(f2.q.has('refused'), false)
  assert.equal(f2.rows.get('refused'), 'failed', 'the record remains, to be offered under unfinished transfers')
})

test('progress updates the entry in place and is published as counters', async () => {
  const f = fake()
  await f.q.enqueue(dl('a'))
  f.runs[0].opts.onProgress(5, 10)
  const t = f.q.snapshot()[0]
  assert.equal(t.transferredBytes, 5)
  assert.equal(t.totalBytes, 10)
  assert.deepEqual(f.progress, ['a:5'])
})

test('quit persists first, then stops the native work', async () => {
  const f = fake()
  await f.q.enqueue(dl('a'))
  f.q.shutdown()
  assert.deepEqual(f.log.filter(l => l === 'shutdown'), ['shutdown'])
  assert.equal(f.runs[0].opts.signal.aborted, true)
})

// =====================================================================================================================
// With the real runner and database: what survives a crash
// =====================================================================================================================

const REMOTE = (i: number): string => `/sdcard/DCIM/file ${i} ✓.bin`

function realSetup(maxActive = 1) {
  const sb = sandbox()
  const files = new Map<string, { data: Buffer; mtime: number }>()
  for (let i = 0; i < 5; i++) files.set(REMOTE(i), { data: bytes(100 + i, i), mtime: 10 })
  sb.transport.addPhone('USB-A', { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files })
  const events: TransferProgress[][] = []
  const mk = () => new JobQueue(sb.runner, { snapshot: e => events.push(e), progress: () => {} }, { maxActive })
  let q = mk()
  sb.runner.isTracked = id => q.has(id)
  const spec = (i: number): EnqueueSpec => ({ id: `dl-${i}`, kind: 'pull', ctx: A, sourcePath: REMOTE(i), destPath: path.join(sb.downloads, `file ${i}.bin`), displayPath: REMOTE(i), fileName: `file ${i}.bin` })
  return { sb, spec, get q() { return q }, relaunch() { sb.relaunch(); q = mk(); sb.runner.isTracked = id => q.has(id) }, events }
}

test('queued-but-not-started transfers survive a crash as recoverable jobs and can all be restarted', async () => {
  const r = realSetup(1)
  let release!: () => void
  r.sb.transport.hooks.gate = new Promise<void>(res => { release = res })
  await Promise.all([0, 1, 2, 3, 4].map(i => r.q.enqueue(r.spec(i))))
  for (let i = 0; i < 200 && r.sb.transport.log.length === 0; i++) await new Promise(res => setTimeout(res, 5))
  assert.deepEqual(r.sb.runner.store.list().map(j => j.state).sort(), ['queued', 'queued', 'queued', 'queued', 'running'])

  // Process dies here: nothing is shut down, the database is simply reopened by the next launch
  r.relaunch()
  release()
  r.sb.transport.hooks.gate = null
  assert.equal(r.sb.runner.recover(), 5)
  const jobs = r.sb.runner.store.list()
  assert.deepEqual(jobs.map(j => j.state), Array(5).fill('interrupted'))
  assert.equal(jobs.filter(j => j.failureCode === 'not-started').length, 4)
  assert.equal(jobs.filter(j => j.failureCode === 'crash').length, 1)
  assert.deepEqual(fs.readdirSync(r.sb.downloads), [], 'nothing was published and no partial file remains')
  assert.ok((await r.sb.runner.list()).every(j => !j.tracked && j.deviceConnected))

  for (let i = 0; i < 5; i++) await r.q.adopt(`dl-${i}`, {})
  for (let i = 0; i < 5; i++) assert.equal((await r.q.waitFor(`dl-${i}`)).status, 'done')
  for (let i = 0; i < 5; i++) assert.deepEqual(fs.readFileSync(path.join(r.sb.downloads, `file ${i}.bin`)), bytes(100 + i, i))
  r.sb.cleanup()
})

test('a transfer cancelled before it started is not resurrected by the next launch', async () => {
  const r = realSetup(1)
  let release!: () => void
  r.sb.transport.hooks.gate = new Promise<void>(res => { release = res })
  await r.q.enqueue(r.spec(0))
  await r.q.enqueue(r.spec(1))
  r.q.cancel('dl-1')
  assert.equal(r.sb.runner.store.get('dl-1')!.state, 'cancelled')
  r.relaunch()
  release()
  r.sb.runner.recover()
  assert.equal(r.sb.runner.store.get('dl-1')!.state, 'cancelled')
  assert.equal(r.sb.runner.store.get('dl-0')!.state, 'interrupted')
  r.sb.cleanup()
})

test('normal quit records queued transfers as never started and the running one as interrupted by the quit', async () => {
  const r = realSetup(1)
  let release!: () => void
  r.sb.transport.hooks.gate = new Promise<void>(res => { release = res })
  await r.q.enqueue(r.spec(0))
  await r.q.enqueue(r.spec(1))
  for (let i = 0; i < 200 && r.sb.transport.log.length === 0; i++) await new Promise(res => setTimeout(res, 5))
  r.q.shutdown()
  release()
  await r.q.waitFor('dl-0')
  assert.equal(r.sb.runner.store.get('dl-0')!.failureCode, 'app-quit')
  assert.equal(r.sb.runner.store.get('dl-1')!.failureCode, 'not-started')
  r.relaunch()
  assert.equal(r.sb.runner.recover(), 0, 'nothing left for crash recovery to guess about')
  r.sb.cleanup()
})

test('a failure the user acknowledged is gone after the next launch; an unacknowledged one is still there', async () => {
  const r = realSetup(2)
  r.sb.transport.hooks.fault = new Error('error: device offline')
  await r.q.enqueue(r.spec(0))
  await r.q.enqueue(r.spec(1))
  await r.q.waitFor('dl-0')
  await r.q.waitFor('dl-1')
  await r.q.dismiss('dl-0')
  r.relaunch()
  r.sb.runner.recover()
  assert.deepEqual(r.sb.runner.store.list().map(j => j.id), ['dl-1'])
  r.sb.cleanup()
})

test('the persisted conflict decision is taken at queue time, not when the transfer finally starts', async () => {
  const r = realSetup(1)
  let release!: () => void
  r.sb.transport.hooks.gate = new Promise<void>(res => { release = res })
  await r.q.enqueue(r.spec(0))
  await r.q.enqueue(r.spec(1)) // waits behind 0
  assert.equal(r.sb.runner.store.get('dl-1')!.conflict, 'none')
  fs.writeFileSync(path.join(r.sb.downloads, 'file 1.bin'), 'appeared while queued')
  release()
  r.sb.transport.hooks.gate = null
  const final = await r.q.waitFor('dl-1')
  assert.equal(final.status, 'error', 'the file that appeared while queued was never overwritten')
  assert.equal(fs.readFileSync(path.join(r.sb.downloads, 'file 1.bin'), 'utf8'), 'appeared while queued')
  assert.equal(r.sb.runner.store.get('dl-1')!.failureCode, 'dest-appeared')
  r.sb.cleanup()
})
