import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { JobSummary } from '@droidwire/shared'
import { cleanMessage, handleRecheck, type RecheckIpcDeps } from '../src/main/jobs/recheck-ipc.ts'
import { shutdownJobsOrdered } from '../src/main/jobs/service-shutdown.ts'
import { JobQueue } from '../src/main/jobs/queue.ts'
import { RecheckRefused, RestartRefused, SimulatedCrash, type RecheckResult } from '../src/main/jobs/runner.ts'
import type { VerifyPolicy } from '../src/main/jobs/model.ts'
import { A, bytes, FakeChecksum, opts, sandbox, type FakePhone, type Sandbox } from './jobs-harness.ts'

// Wave 44: the typed jobs:recheck channel (handler logic with injected dependencies, real registration checked as text),
// the ordered quit step, and the queue's respect for a rechecking id. Never a real phone or adb.

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, '..', 'src')
const read = (...p: string[]): string => fs.readFileSync(path.join(SRC, ...p), 'utf8')
const SHARED = fs.readFileSync(path.join(HERE, '..', '..', 'shared', 'api.ts'), 'utf8')
const HEX64 = 'ab'.repeat(32)

function summary(id: string, over: Partial<JobSummary> = {}): JobSummary {
  return { id, kind: 'pull', state: 'interrupted', deviceTransport: 'adb', deviceLabel: 'P', deviceIdentified: true, deviceConnected: true, sourcePath: '/s', destPath: '/d/x.bin', fileName: 'x.bin',
    bytesTotal: 1, bytesDone: 1, attempts: 1, failureCode: null, failureMessage: null, verify: 'none', createdAt: 0, updatedAt: 0, needsConfirm: null, tracked: false, ...over }
}

function deps(over: Partial<RecheckIpcDeps> = {}): RecheckIpcDeps & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    queueHas: () => false,
    recheck: async id => { calls.push(`recheck ${id}`); return { status: 'completed', job: {} as never } },
    list: async () => [summary('job-1', { state: 'completed' })],
    changed: () => { calls.push('changed') },
    ...over,
  }
}

// --- handler: ids, queue, shape ----------------------------------------------------------------------------

test('invalid ids are rejected before anything runs', async () => {
  for (const bad of [undefined, null, 5, {}, [], '', 'a'.repeat(65), 'a b', '../x', 'a/b', 'a\0b', "x'y", 'id;rm']) {
    const d = deps()
    await assert.rejects(handleRecheck(bad, d), /Invalid operation id/, String(bad))
    assert.deepEqual(d.calls, [], 'nothing was called')
  }
  const ok = deps()
  await handleRecheck('a'.repeat(64), ok)
  assert.equal(ok.calls[0], `recheck ${'a'.repeat(64)}`)
})

test('an id the queue holds is not rechecked', async () => {
  const d = deps({ queueHas: () => true })
  await assert.rejects(handleRecheck('job-1', d), /in the transfers queue/)
  assert.deepEqual(d.calls, [])
})

test('the result is exactly status, message, summary; a message appears only where nothing was written', async () => {
  const done = await handleRecheck('job-1', deps())
  assert.deepEqual(Object.keys(done).sort(), ['message', 'status', 'summary'])
  assert.equal(done.status, 'completed'); assert.equal(done.message, null); assert.equal(done.summary?.id, 'job-1')
  const mm = await handleRecheck('job-1', deps({ recheck: async () => ({ status: 'mismatch', job: { destPath: '/secret/raw' } as never }) }))
  assert.equal(mm.status, 'mismatch'); assert.equal(mm.message, null)
  const stray = await handleRecheck('job-1', deps({ recheck: async () => ({ status: 'completed', message: '/secret/raw detail', job: {} as never }) as unknown as RecheckResult }))
  assert.equal(stray.message, null, 'a completed result never carries free text')
  for (const status of ['unavailable', 'failed', 'cancelled'] as const) {
    const r = await handleRecheck('job-1', deps({ recheck: async () => ({ status, message: 'The check was stopped.', job: { destPath: '/secret/raw' } as never }) }))
    assert.equal(r.status, status); assert.equal(r.message, 'The check was stopped.')
    assert.ok(!JSON.stringify(r).includes('/secret/raw'), 'the raw record never travels')
  }
})

test('redaction: hashes and long text in a message are removed; unknown statuses read as failed', async () => {
  const r = await handleRecheck('job-1', deps({ recheck: async () => ({ status: 'failed', message: `bad ${HEX64} ${'x'.repeat(500)}`, job: {} as never }) }))
  assert.ok(!/[0-9a-f]{32}/i.test(r.message ?? ''), r.message ?? '')
  assert.ok((r.message ?? '').length <= 300)
  assert.equal(cleanMessage(`a   b\n${'f'.repeat(40)}`), 'a b [hash]')
  const leaky = await handleRecheck('job-1', deps({ recheck: async () => ({ status: 'failed', message: 'The result could not be recorded (SQLITE_IOERR /Users/x/jobs.sqlite). Nothing was changed.', job: {} as never }) }))
  assert.equal(leaky.message, 'The result could not be recorded. Nothing was changed.')
  assert.equal(cleanMessage('see /Users/x/y and C:/z/w ok'), 'see [path] and [path] ok')
  const odd = await handleRecheck('job-1', deps({ recheck: async () => ({ status: 'verified-ish', message: 'm', job: {} as never }) as unknown as RecheckResult }))
  assert.equal(odd.status, 'failed')
})

test('refusal propagates as its own safe message; any other error is replaced by a generic one', async () => {
  const d = deps({ recheck: async () => { throw new RecheckRefused('Only an interrupted transfer can be rechecked') } })
  await assert.rejects(handleRecheck('job-1', d), (e: Error) => e.message === 'Only an interrupted transfer can be rechecked')
  const hostile = deps({ recheck: async () => { throw new RecheckRefused(`odd ${HEX64}`) } })
  await assert.rejects(handleRecheck('job-1', hostile), (e: Error) => !e.message.includes(HEX64))
  const leaky = deps({ recheck: async () => { throw new Error('SQLITE_IOERR /Users/x/secret/jobs.sqlite') } })
  await assert.rejects(handleRecheck('job-1', leaky), (e: Error) => e.message === 'The check could not be started.')
  const sync = deps({ recheck: () => { throw new Error('boom /private/path') } })
  await assert.rejects(handleRecheck('job-1', sync), (e: Error) => e.message === 'The check could not be started.')
  assert.deepEqual(d.calls, ['changed', 'changed'], 'the renderer is told even when the check was refused')
})

test('the renderer is told when the check starts and again when it ends, and the summary is read after the end', async () => {
  const order: string[] = []
  const d = deps({
    recheck: async () => { order.push('recheck'); await Promise.resolve(); order.push('recheck-done'); return { status: 'completed', job: {} as never } },
    changed: () => { order.push('changed') },
    list: async () => { order.push('list'); return [summary('job-1')] },
  })
  await handleRecheck('job-1', d)
  assert.deepEqual(order, ['recheck', 'changed', 'recheck-done', 'changed', 'list'])
})

test('a throwing notification neither aborts the handler nor masks the result', async () => {
  const r = await handleRecheck('job-1', deps({ changed: () => { throw new Error('window destroyed') } }))
  assert.equal(r.status, 'completed')
})

test('a failing list gives a null summary, not a failed check', async () => {
  const r = await handleRecheck('job-1', deps({ list: async () => { throw new Error('x') } }))
  assert.equal(r.status, 'completed'); assert.equal(r.summary, null)
})

// --- real runner behind the handler -----------------------------------------------------------------------

const REMOTE = '/sdcard/DCIM/photo.jpg'
interface Rig { sb: Sandbox; dest: string }
async function interrupted(policy: VerifyPolicy = 'required'): Promise<Rig> {
  const sb = sandbox({ boundary: p => { if (p === 'published') throw new SimulatedCrash(p) } })
  const phone: FakePhone = { id: 'adb:hw:PIXEL1', label: 'Pixel 4a', files: new Map([[REMOTE, { data: bytes(4096), mtime: 100 }]]) }
  sb.transport.addPhone('USB-A', phone)
  sb.transport.checksum = new FakeChecksum(sb.transport)
  const dest = path.join(sb.downloads, 'photo.jpg')
  await assert.rejects(sb.runner.start({ id: 'dl-1', kind: 'pull', ctx: A, sourcePath: REMOTE, destPath: dest, verifyPolicy: policy }, opts()), SimulatedCrash)
  sb.relaunch({}); sb.runner.recover(); sb.transport.log.length = 0
  return { sb, dest }
}
const realDeps = (r: Rig, changed: () => void = () => {}): RecheckIpcDeps => ({
  queueHas: () => false, recheck: id => r.sb.runner.recheck(id), list: () => r.sb.runner.list(), changed,
})

test('real runner: completed result carries a digest-free summary, no raw record, no phone traffic', async () => {
  const r = await interrupted()
  const res = await handleRecheck('dl-1', realDeps(r))
  assert.equal(res.status, 'completed')
  assert.equal(res.summary?.state, 'completed'); assert.equal(res.summary?.checksum?.outcome, 'verified'); assert.equal(res.summary?.checksum?.needsRecheck, false)
  const text = JSON.stringify(res)
  assert.ok(!/[0-9a-f]{64}/i.test(text), 'no digest anywhere')
  for (const key of ['publishProof', 'tempPath', 'deviceConn', 'deviceId', 'backupPath']) assert.ok(!text.includes(`"${key}"`), key)
  assert.deepEqual(r.sb.transport.log, [])
  r.sb.cleanup()
})

test('real runner: the first notification already sees the job as in progress (tracked)', async () => {
  const r = await interrupted()
  const seen: Array<Promise<boolean | undefined>> = []
  let n = 0
  const res = await handleRecheck('dl-1', realDeps(r, () => { if (n++ === 0) seen.push(r.sb.runner.list().then(l => l.find(j => j.id === 'dl-1')?.tracked)) }))
  assert.equal(res.status, 'completed')
  assert.deepEqual(await Promise.all(seen), [true])
  assert.equal(res.summary?.tracked, false)
  r.sb.cleanup()
})

test('real runner: refusals reach the caller with the current job untouched', async () => {
  const r = await interrupted('best-effort')
  await assert.rejects(handleRecheck('dl-1', realDeps(r)), (e: Error) => /required checksum/.test(e.message) && !e.message.includes(r.dest))
  assert.equal(r.sb.runner.store.get('dl-1')?.state, 'interrupted')
  await assert.rejects(handleRecheck('nope-1', realDeps(r)), /Unknown job/)
  r.sb.cleanup()
})

test('real runner: a mismatch is reported as such with the failed summary', async () => {
  const r = await interrupted()
  fs.utimesSync(r.dest, 2_000_000_000, 2_000_000_000)
  const { fileProof } = await import('../src/main/jobs/runner.ts')
  r.sb.runner.store.update('dl-1', { publishProof: fileProof(r.dest) as string })
  const fd = fs.openSync(r.dest, 'r+'); fs.writeSync(fd, Buffer.from([1, 2, 3]), 0, 3, 50); fs.closeSync(fd)
  fs.utimesSync(r.dest, 2_000_000_000, 2_000_000_000)
  const res = await handleRecheck('dl-1', realDeps(r))
  assert.equal(res.status, 'mismatch'); assert.equal(res.message, null)
  assert.equal(res.summary?.state, 'failed'); assert.equal(res.summary?.failureCode, 'checksum-mismatch'); assert.equal(res.summary?.checksum?.outcome, 'mismatch')
  r.sb.cleanup()
})

test('real runner: the summary offers a recheck exactly when the runner would accept it (published rows of every outcome)', async () => {
  const base = await interrupted()
  assert.equal((await base.sb.runner.list())[0].checksum?.needsRecheck, true)
  base.sb.cleanup()
  const rows: Array<[string, string]> = [['verified', `'${HEX64}',4096,1000,4096,2000`], ['mismatch', 'NULL,4096,1000,4096,2000'], ['changed', 'NULL,NULL,NULL,NULL,NULL'],
    ['unavailable', 'NULL,NULL,NULL,NULL,NULL'], ['failed', 'NULL,NULL,NULL,NULL,NULL'], ['skipped', 'NULL,NULL,NULL,NULL,NULL']]
  for (const [outcome, tail] of rows) {
    const r = await interrupted()
    const db = (r.sb.opened.store as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const [digest, ss, sm, ds, dm] = tail.split(',')
    db.exec(`INSERT INTO job_verifications (job_id, attempt, phase, algorithm, outcome, reason, digest, src_size, src_mtime_ms, dst_size, dst_mtime_ms, device_id, device_conn, checked_at)
      VALUES ('dl-1',1,'published','sha256','${outcome}',NULL,${digest},${ss},${sm},${ds},${dm},'adb:hw:PIXEL1','USB-A',1)`)
    assert.equal((await r.sb.runner.list())[0].checksum?.needsRecheck, false, `${outcome}: not offered`)
    await assert.rejects(r.sb.runner.recheck('dl-1'), RecheckRefused, `${outcome}: refused`)
    r.sb.cleanup()
  }
})

// --- queue and tracked ------------------------------------------------------------------------------------

test('queue: a rechecking id cannot be adopted or restarted, and a tracked id cannot be rechecked', async () => {
  const r = await interrupted()
  const q = new JobQueue(r.sb.runner as never, { snapshot: () => {}, progress: () => {} })
  r.sb.runner.isTracked = id => q.has(id)
  const checking = r.sb.runner.recheck('dl-1')
  await assert.rejects(q.adopt('dl-1', {}), (e: unknown) => e instanceof RestartRefused)
  assert.equal(q.has('dl-1'), false, 'no queue entry appeared for the rechecking id')
  assert.deepEqual(q.snapshot(), [])
  assert.equal((await checking).status, 'completed')

  const r2 = await interrupted()
  r2.sb.runner.isTracked = () => true
  await assert.rejects(r2.sb.runner.recheck('dl-1'), RecheckRefused)
  assert.equal(r2.sb.runner.store.get('dl-1')?.state, 'interrupted')
  r.sb.cleanup(); r2.sb.cleanup()
})

// --- ordered quit -----------------------------------------------------------------------------------------

test('shutdown: stop, then await rechecks, then (only if settled) close the store', async () => {
  const order: string[] = []
  await shutdownJobsOrdered({
    stop: () => { order.push('stop') },
    awaitRechecks: async ms => { order.push(`await:${ms}`); return true },
    closeStore: () => { order.push('close') },
    timeoutMs: 1234,
  })
  assert.deepEqual(order, ['stop', 'await:1234', 'close'])
})

test('shutdown: an unsettled recheck leaves the store open and is reported, never silent', async () => {
  const order: string[] = []
  await assert.rejects(shutdownJobsOrdered({
    stop: () => { order.push('stop') }, awaitRechecks: async () => false, closeStore: () => { order.push('close') },
  }), /did not stop in time; the job store was left open/)
  assert.deepEqual(order, ['stop'])
})

test('shutdown: failures in stop or the wait are reported, stop still waits, and neither closes the store', async () => {
  const order: string[] = []
  await assert.rejects(shutdownJobsOrdered({
    stop: () => { order.push('stop'); throw new Error('stop broke') },
    awaitRechecks: async () => { order.push('await'); return true },
    closeStore: () => { order.push('close') },
  }), /stop failed: stop broke/)
  assert.deepEqual(order, ['stop', 'await'], 'a stop failure does not skip the wait, and nothing is closed after it')
  const o2: string[] = []
  await assert.rejects(shutdownJobsOrdered({
    stop: () => {}, awaitRechecks: async () => { throw new Error('wait broke') }, closeStore: () => { o2.push('close') },
  }), /waiting for rechecks failed: wait broke/)
  assert.deepEqual(o2, [], 'an unconfirmed settlement never closes')
  await assert.rejects(shutdownJobsOrdered({ stop: () => {}, awaitRechecks: async () => true, closeStore: () => { throw new Error('close broke') } }), /closing the job store failed/)
})

test('shutdown without a store closer (the app today) just stops and waits', async () => {
  await shutdownJobsOrdered({ stop: () => {}, awaitRechecks: async () => true })
})

test('shutdown with the real runner: a running recheck is aborted and has settled before the store is closed', async () => {
  const r = await interrupted()
  let closedAfterSettle = false
  let settled = false
  const checking = r.sb.runner.recheck('dl-1').then(x => { settled = true; return x })
  await shutdownJobsOrdered({
    stop: () => r.sb.runner.shutdown(),
    awaitRechecks: ms => r.sb.runner.awaitRechecks(ms),
    closeStore: () => { closedAfterSettle = settled; r.sb.opened.store.close() },
  })
  assert.equal(closedAfterSettle, true)
  const out = await checking
  assert.equal(out.status, 'cancelled')
  fs.rmSync(r.sb.root, { recursive: true, force: true })
})

// --- registration (text; Electron cannot load here) -------------------------------------------------------

test('registration: handler, preload forwarder, shared API and quit step', () => {
  const ipc = read('main', 'ipc', 'queue.ts')
  assert.match(ipc, /handle\('jobs:recheck', \(_e, idRaw\) => handleRecheck\(idRaw, \{/)
  assert.match(ipc, /recheck: id => jobs\(\)\.recheck\(id\)/)
  assert.match(ipc, /broadcast\('jobs-changed'\)/)
  assert.equal((ipc.match(/jobs:recheck/g) ?? []).length, 1)
  const pre = read('preload', 'index.ts')
  assert.match(pre, /jobsRecheck: id => invoke\('jobs:recheck', id\)/)
  assert.ok(!/ipcRenderer\.invoke\('jobs:recheck'/.test(pre))
  assert.match(SHARED, /jobsRecheck\(id: string\): Promise<JobRecheckResult>/)
  const svc = read('main', 'jobs', 'service.ts')
  assert.match(svc, /export async function shutdownJobs\(\): Promise<void>/)
  assert.match(svc, /awaitRechecks: ms => r\?\.awaitRechecks\(ms\)/)
  assert.match(svc, /await shutdownJobsOrdered\(\{\s*stop: \(\) => \{ q\?\.shutdown\(\) \}/)
  assert.ok(!/\.close\(\)/.test(svc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'the app does not close the store in this wave')
  const main = read('main', 'index.ts')
  assert.ok(main.indexOf('shutdownJobs,') < main.indexOf('cancelAllOperations,'), 'the quit order is unchanged')
})

test('generic IPC stays safe: restart and dismiss still validate ids, recheck accepts only an id', () => {
  const ipc = read('main', 'ipc', 'queue.ts')
  assert.match(ipc, /handle\('jobs:restart', async \(_e, idRaw, optionsRaw\) => \{\s*const id = assertOperationId\(idRaw\)/)
  assert.match(ipc, /handle\('jobs:dismiss', async \(_e, idRaw\) => \{\s*const id = assertOperationId\(idRaw\)/)
  const line = ipc.split('\n').find(l => l.includes("handle('jobs:recheck'")) ?? ''
  assert.ok(!/optionsRaw|ctx/.test(line), 'no options or device context reach the recheck')
  const handler = read('main', 'jobs', 'recheck-ipc.ts')
  assert.match(handler, /assertOperationId\(idRaw\)/)
  assert.ok(!/from 'electron'/.test(handler) && !/from 'electron'/.test(read('main', 'jobs', 'service-shutdown.ts')))
})

test('queue: after shutdown a finishing entry no longer starts the next pending one', async () => {
  const sb = sandbox()
  const started: string[] = []
  const gate: { release: () => void } = { release: () => {} }
  const held = new Promise<void>(res => { gate.release = res })
  const runner = {
    create: async (spec: { id: string }) => ({ id: spec.id, state: 'queued' }),
    run: async (id: string) => { started.push(id); await held; return { id, state: 'completed', bytesTotal: 1, destPath: '/x', kind: 'pull' } },
    requeue: () => ({}), cancelQueued: () => {}, prepareRestart: async () => ({}), dismiss: async () => {}, shutdown: () => {}, store: { get: () => null },
  }
  const q = new JobQueue(runner as never, { snapshot: () => {}, progress: () => {} }, { maxActive: 1 })
  const spec = (id: string) => ({ id, kind: 'pull' as const, ctx: A, sourcePath: '/s', destPath: `/d/${id}`, displayPath: '/s', fileName: id })
  await q.enqueue(spec('first-1')); await q.enqueue(spec('second-1'))
  assert.deepEqual(started, ['first-1'])
  q.shutdown()
  gate.release()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(started, ['first-1'], 'the pending entry did not start after shutdown')
  sb.cleanup()
})
