import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { JobState } from '@droidwire/shared'
import { assertTransition, canTransition, classifyError, stateForFailure, TRANSITIONS, type JobRecord } from '../src/main/jobs/model.ts'
import { COMPLETED_MAX, openJobStore, SCHEMA_VERSION } from '../src/main/jobs/store.ts'
import { sweepOrphans } from '../src/main/jobs/orphans.ts'

const DAY = 24 * 60 * 60 * 1000
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'droidwire-store-'))

function rec(id: string, state: JobState, updatedAt: number): JobRecord {
  return {
    id, kind: 'pull', origin: 'ui', batchId: null, state, deviceTransport: 'adb', deviceConn: 'S', deviceId: 'adb:hw:X', deviceLabel: 'Pixel',
    sourcePath: '/sdcard/a', sourceFp: { size: 5, mtime: 6 }, destPath: '/d/a', destExisted: false, destFp: null, conflict: 'none', tempPath: null, publishProof: null, backupPath: null,
    bytesTotal: 5, bytesDone: 0, attempts: 1, failureCode: null, failureMessage: null, verify: 'none', createdAt: updatedAt, updatedAt, finishedAt: updatedAt,
  }
}

// --- state machine ---------------------------------------------------------------------

test('only the documented transitions are valid', () => {
  const all = Object.keys(TRANSITIONS) as JobState[]
  const valid = new Set(Object.entries(TRANSITIONS).flatMap(([from, tos]) => tos.map(to => `${from}>${to}`)))
  for (const a of all) for (const b of all) assert.equal(canTransition(a, b), valid.has(`${a}>${b}`), `${a} -> ${b}`)
  assert.throws(() => assertTransition('completed', 'queued'), /Invalid job transition/)
  assert.throws(() => assertTransition('running', 'completed'), /Invalid job transition/, 'completion must pass through finalizing')
  assert.throws(() => assertTransition('failed', 'completed'), /Invalid job transition/)
  assert.deepEqual(TRANSITIONS.completed, [])
})

test('error classification', () => {
  assert.equal(classifyError(new Error('Transfer cancelled')).code, 'cancelled')
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ENOSPC' })).code, 'no-space')
  assert.equal(classifyError(new Error('adb: error: failed to copy: No space left on device')).code, 'no-space')
  assert.equal(classifyError(new Error("error: device 'R58M' not found")).code, 'device-disconnected')
  assert.equal(classifyError(new Error('error: device offline')).code, 'device-disconnected')
  assert.equal(classifyError(new Error('remote object does not exist')).code, 'source-missing')
  // Seen on the real phone: a transfer cut off by the transport ends like this, and must stay recoverable
  assert.equal(classifyError(new Error("adb: error: failed to read copy response: EOF\n/p/f.bin: 1 file pushed, 0 skipped. 194.0 MB/s (314572800 bytes in 1.546s)\nadb: error: failed to read copy response: EOF")).code, 'device-disconnected')
  assert.equal(classifyError(new Error('adb: error: 65544-byte write failed: Undefined error: 0')).code, 'device-disconnected')
  assert.equal(stateForFailure('device-disconnected'), 'interrupted')
  // ...and a missing phone is never reported as a missing file
  assert.equal(classifyError(new Error("error: device '11171JEC202967' not found")).code, 'device-disconnected')
  assert.equal(classifyError(new Error("stat: '/sdcard/x': No such file or directory")).code, 'source-missing')
  assert.equal(classifyError(Object.assign(new Error('perm'), { code: 'EACCES' })).code, 'io-error')
  assert.equal(classifyError(new Error('something odd')).code, 'unknown')
})

// --- store ------------------------------------------------------------------------------

test('a fresh store is created at the current schema and survives reopening', () => {
  const dir = tmp()
  const a = openJobStore(dir)
  assert.equal(a.status.engine, 'sqlite')
  assert.equal(a.status.schemaVersion, SCHEMA_VERSION)
  assert.equal(a.status.warning, null)
  a.store.insert(rec('dl-1', 'interrupted', 1000))
  a.store.beginAttempt({ jobId: 'dl-1', n: 1, startedAt: 1, deviceConn: 'S', tempPath: '/t' })
  a.store.endAttempt('dl-1', 1, 'interrupted', 'crash', 2)
  a.store.close()

  const b = openJobStore(dir)
  assert.deepEqual(b.store.get('dl-1'), rec('dl-1', 'interrupted', 1000))
  assert.equal(b.store.attempts('dl-1')[0].failureCode, 'crash')
  b.store.delete('dl-1')
  assert.equal(b.store.attempts('dl-1').length, 0, 'attempts go with their job')
  b.store.close()
  fs.rmSync(dir, { recursive: true })
})

test('unusual names round-trip: spaces, unicode, emoji, quotes', () => {
  const dir = tmp()
  const o = openJobStore(dir)
  const r = { ...rec('dl-2', 'queued', 5), sourcePath: "/sdcard/DCIM/it's a 日本語 😀 \"dir\"/ünï.jpg", destPath: '/d/ünï 😀.jpg' }
  o.store.insert(r)
  assert.deepEqual(o.store.get('dl-2'), r)
  o.store.close()
  fs.rmSync(dir, { recursive: true })
})

test('an unreadable store is moved aside, a fresh one starts, and the user is told', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'jobs.sqlite'), Buffer.from('this is not a database, it is a corrupted file '.repeat(200)))
  const o = openJobStore(dir, 123)
  assert.equal(o.status.engine, 'sqlite')
  assert.match(o.status.warning ?? '', /reset/)
  assert.deepEqual(o.store.list(), [])
  assert.ok(fs.readdirSync(dir).includes('jobs.corrupt-123.sqlite'), 'old file is kept')
  o.store.insert(rec('dl-1', 'queued', 1))
  o.store.close()
  fs.rmSync(dir, { recursive: true })
})

test('a store from a newer version is left untouched and the session runs unpersisted', () => {
  const dir = tmp()
  const file = path.join(dir, 'jobs.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE jobs (x); PRAGMA user_version = 99')
  db.close()
  const before = fs.readFileSync(file)
  const o = openJobStore(dir)
  assert.equal(o.status.engine, 'memory')
  assert.match(o.status.warning ?? '', /newer version/)
  o.store.insert(rec('dl-1', 'queued', 1)) // works in memory
  o.store.close()
  assert.deepEqual(fs.readFileSync(file), before, 'newer data is not modified')
  assert.deepEqual(fs.readdirSync(dir), ['jobs.sqlite'], 'and not renamed')
  fs.rmSync(dir, { recursive: true })
})

test('an unwritable data folder degrades to memory instead of throwing', () => {
  const dir = tmp()
  const blocker = path.join(dir, 'file')
  fs.writeFileSync(blocker, 'x')
  const o = openJobStore(path.join(blocker, 'sub')) // parent is a file
  assert.equal(o.status.engine, 'memory')
  assert.ok(o.status.warning)
  o.store.close()
  fs.rmSync(dir, { recursive: true })
})

test('retention: old completed jobs go, the unfinished recovery record stays until very old', () => {
  const dir = tmp()
  const o = openJobStore(dir)
  const now = 200 * DAY
  o.store.insert(rec('c-new', 'completed', now - 1 * DAY))
  o.store.insert(rec('c-old', 'completed', now - 31 * DAY))
  o.store.insert(rec('f-mid', 'failed', now - 60 * DAY))
  o.store.insert(rec('i-mid', 'interrupted', now - 89 * DAY))
  o.store.insert(rec('x-old', 'cancelled', now - 91 * DAY))
  assert.equal(o.store.prune(now), 2)
  assert.deepEqual(o.store.list().map(j => j.id).sort(), ['c-new', 'f-mid', 'i-mid'])
  o.store.close()
  fs.rmSync(dir, { recursive: true })
})

test('retention caps completed jobs but never counts unfinished ones against the cap', () => {
  const dir = tmp()
  const o = openJobStore(dir)
  const now = 100 * DAY
  for (let i = 0; i < COMPLETED_MAX + 5; i++) o.store.insert(rec(`c-${i}`, 'completed', now - i * 1000))
  o.store.insert(rec('keep', 'interrupted', now - 5 * DAY))
  assert.equal(o.store.prune(now), 5)
  assert.ok(o.store.get('keep'))
  assert.equal(o.store.list().filter(j => j.state === 'completed').length, COMPLETED_MAX)
  o.store.close()
  fs.rmSync(dir, { recursive: true })
})

// --- orphan temp files -------------------------------------------------------------------

test('orphan sweep removes only old, unreferenced files that look exactly like ours', () => {
  const dir = tmp()
  const mk = (name: string, ageDays: number): string => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, 'x')
    const t = (Date.now() - ageDays * DAY) / 1000
    fs.utimesSync(p, t, t)
    return p
  }
  const referenced = mk('a.jpg.part-dl-1', 30)
  mk('b.jpg.part-dl-2', 30)       // orphan, old: removed
  mk('.droidwire-dl-9-a1.part', 30) // current naming, orphan, old: removed
  mk('c.jpg.part-ul-3', 1)        // orphan but recent: kept
  mk('d.jpg.part', 30)            // not our pattern
  mk('e.part-notmine', 30)        // not our pattern
  mk('real photo.jpg', 30)        // user file
  assert.equal(sweepOrphans(dir, new Set([referenced]), 7 * DAY), 2)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a.jpg.part-dl-1', 'c.jpg.part-ul-3', 'd.jpg.part', 'e.part-notmine', 'real photo.jpg'])
  fs.rmSync(dir, { recursive: true })
})

// --- schema migration ------------------------------------------------------------------------

test('a version 1 database is migrated in place to the current schema without losing rows', async () => {
  const { MIGRATIONS } = await import('../src/main/jobs/store.ts')
  const dir = tmp()
  const file = path.join(dir, 'jobs.sqlite')
  const db = new DatabaseSync(file)
  MIGRATIONS[0](db)
  db.exec('PRAGMA user_version = 1')
  db.prepare(`INSERT INTO jobs (id, kind, state, device_transport, device_conn, source_path, dest_path, created_at, updated_at) VALUES ('old', 'pull', 'interrupted', 'adb', 'S', '/a', '/b', 1, 2)`).run()
  db.close()
  const o = openJobStore(dir)
  assert.equal(o.status.schemaVersion, SCHEMA_VERSION)
  assert.equal(o.status.warning, null)
  const job = o.store.get('old')!
  assert.equal(job.state, 'interrupted')
  assert.equal(job.publishProof, null)
  assert.equal(job.backupPath, null)
  o.store.update('old', { publishProof: '1:2:3:4', backupPath: '/b.replaced' })
  assert.equal(o.store.get('old')!.backupPath, '/b.replaced')
  o.store.close()
  fs.rmSync(dir, { recursive: true })
})

test('serials that cannot identify a phone are not trusted', async () => {
  const { trustedSerial } = await import('../src/main/jobs/model.ts')
  for (const bad of [null, undefined, '', 'unknown', 'UNKNOWN', '0123456789ABCDEF', '1234567890abcdef', '00000000', 'aaaaaaaa', 'abc', '  ', 'null']) assert.equal(trustedSerial(bad), null, String(bad))
  assert.equal(trustedSerial('11171JEC202967'), '11171JEC202967')
  assert.equal(trustedSerial(' R58M123ABCD \n'), 'R58M123ABCD')
})

test('a missing phone and a missing file are told apart', async () => {
  const { isNoSuchFile } = await import('../src/main/lib/adb-errors.ts')
  assert.equal(isNoSuchFile("stat: '/sdcard/x y': No such file or directory"), true)
  assert.equal(isNoSuchFile('remote object /sdcard/x does not exist'), true)
  assert.equal(isNoSuchFile("error: device '11171JEC202967' not found"), false)
  assert.equal(isNoSuchFile('error: no devices/emulators found'), false)
  assert.equal(isNoSuchFile('error: device offline'), false)
  assert.equal(isNoSuchFile('error: device unauthorized.'), false)
})
