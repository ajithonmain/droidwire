import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { JobState } from '@droidwire/shared'
import { normalizeVerificationInput, policyOf } from '../src/main/jobs/model.ts'
import type { JobRecord, VerificationInput, VerifyPolicy } from '../src/main/jobs/model.ts'
import { IntegrityFailure, MIGRATIONS, SCHEMA_VERSION, isCorruptionEvidence, openJobStore } from '../src/main/jobs/store.ts'
import type { OpenedStore } from '../src/main/jobs/store.ts'

const roots: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-store-v3-'))
  roots.push(d)
  return d
}
after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex')
const fileSha = (p: string): string => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

function job(id: string, state: JobState, extra: Partial<JobRecord> = {}): JobRecord {
  return {
    id, kind: 'pull', origin: 'ui', batchId: null, state, deviceTransport: 'adb', deviceConn: 'CONN1', deviceId: 'adb:hw:X', deviceLabel: 'Pixel',
    sourcePath: '/sdcard/a', sourceFp: { size: 5, mtime: 6 }, destPath: '/d/a', destExisted: false, destFp: null, conflict: 'none', tempPath: null,
    publishProof: null, backupPath: null, bytesTotal: 5, bytesDone: 0, attempts: 1, failureCode: null, failureMessage: null, verify: 'none',
    createdAt: 1000, updatedAt: 1000, finishedAt: null, ...extra,
  }
}

/** A job mid-attempt the way the runner leaves it: state set, attempts=n, an open attempt row. */
function startAttempt(o: OpenedStore, id: string, n: number, extra: Partial<JobRecord> = {}): void {
  o.store.update(id, { state: 'running', attempts: n, deviceConn: 'CONN1', ...extra })
  o.store.beginAttempt({ jobId: id, n, startedAt: 10 * n, deviceConn: 'CONN1', tempPath: `/t/${n}` })
}

function input(id: string, extra: Partial<VerificationInput> = {}): VerificationInput {
  return {
    jobId: id, attempt: 1, phase: 'staging', outcome: 'verified', reason: null, digest: sha('data'),
    source: { size: 4, mtimeMs: 1_700_000_000_000 }, destination: { size: 4, mtimeMs: 1_700_000_001_000 },
    deviceConn: 'CONN1', deviceId: 'adb:hw:X', checkedAt: 5000, ...extra,
  }
}

/** The same scenario runs against the file-backed store and the in-memory fallback. */
function bothStores(): Array<[string, () => OpenedStore]> {
  return [
    ['sqlite', () => openJobStore(tmp())],
    ['memory', () => {
      const dir = tmp()
      const db = new DatabaseSync(path.join(dir, 'jobs.sqlite'))
      db.exec('PRAGMA user_version = 99')
      db.close()
      return openJobStore(dir)
    }],
  ]
}

// ---------------------------------------------------------------- schema and migration

describe('schema v3', () => {
  test('current schema is 3 and a fresh store has the policy column and evidence table', () => {
    assert.equal(SCHEMA_VERSION, 3)
    assert.equal(MIGRATIONS.length, 3)
    const dir = tmp()
    const o = openJobStore(dir)
    assert.equal(o.status.schemaVersion, 3)
    const db = (o.store as unknown as { db: DatabaseSync }).db
    const cols = (db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string; dflt_value: string }>).find(c => c.name === 'verify_policy')
    assert.ok(cols)
    assert.equal(cols.dflt_value, "'off'")
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'job_verifications'").get())
    o.store.close()
  })

  test('populated v2 history migrates in place: rows, attempts and meanings survive, everything reads as off', () => {
    const dir = tmp()
    const file = path.join(dir, 'jobs.sqlite')
    const raw = new DatabaseSync(file)
    raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    MIGRATIONS[0](raw)
    MIGRATIONS[1](raw)
    raw.exec('PRAGMA user_version = 2')
    const ins = raw.prepare(`INSERT INTO jobs (id, kind, state, device_transport, device_conn, device_id, source_path, dest_path, verify, attempts, bytes_total, bytes_done, publish_proof, backup_path, created_at, updated_at, finished_at)
      VALUES (?, 'pull', ?, 'adb', 'C', ?, '/sdcard/x', '/d/x', ?, ?, 10, 10, ?, ?, 100, 200, ?)`)
    ins.run('done', 'completed', 'adb:hw:X', 'size', 2, 'p:1', null, 150)
    ins.run('half', 'interrupted', null, 'none', 1, null, '/d/.bak', null)
    ins.run('wait', 'queued', 'adb:hw:Y', 'none', 0, null, null, null)
    raw.prepare('INSERT INTO job_attempts (job_id, n, started_at, ended_at, outcome, device_conn) VALUES (?, ?, ?, ?, ?, ?)').run('done', 2, 1, 2, 'completed', 'C')
    raw.close()

    const o = openJobStore(dir)
    assert.equal(o.status.engine, 'sqlite')
    assert.equal(o.status.schemaVersion, 3)
    assert.equal(o.status.warning, null)
    const done = o.store.get('done') as JobRecord
    assert.equal(done.verify, 'size', 'legacy verify meaning preserved')
    assert.equal(done.publishProof, 'p:1')
    assert.equal(done.state, 'completed')
    assert.equal((o.store.get('half') as JobRecord).backupPath, '/d/.bak')
    assert.equal(o.store.list().length, 3)
    for (const j of o.store.list()) {
      assert.equal(policyOf(j), 'off', j.id)
      assert.equal('verifyPolicy' in j, false)
      assert.deepEqual(o.store.verificationHistory(j.id), [], 'no synthesised evidence')
      assert.deepEqual(o.store.currentVerifications(j.id), [])
    }
    assert.equal(o.store.attempts('done').length, 1)
    o.store.close()
    const db = new DatabaseSync(file)
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 3)
    db.close()
  })

  function v2Fixture(wal: boolean): { dir: string; file: string } {
    const dir = tmp()
    const file = path.join(dir, 'jobs.sqlite')
    const raw = new DatabaseSync(file)
    if (wal) raw.exec('PRAGMA journal_mode = WAL')
    MIGRATIONS[0](raw)
    MIGRATIONS[1](raw)
    raw.exec('PRAGMA user_version = 2')
    raw.prepare(`INSERT INTO jobs (id, kind, state, device_transport, device_conn, source_path, dest_path, verify, attempts, created_at, updated_at)
      VALUES ('keep', 'pull', 'completed', 'adb', 'C', '/a', '/b', 'size', 1, 1, 2)`).run()
    raw.close()
    return { dir, file }
  }
  const listing = (dir: string): string[] => fs.readdirSync(dir).sort()

  for (const [label, sabotage] of [
    ['evidence table already exists (fails at CREATE after the ALTER ran)', (db: DatabaseSync) => db.exec('CREATE TABLE job_verifications (x INTEGER)')],
    ['policy column already exists (fails at the ALTER)', (db: DatabaseSync) => db.exec("ALTER TABLE jobs ADD COLUMN verify_policy TEXT")],
  ] as const) {
    test(`failed migration leaves valid v2 history untouched, byte for byte, and falls back to memory: ${label}`, () => {
      const { dir, file } = v2Fixture(true)
      const pre = new DatabaseSync(file)
      sabotage(pre)
      pre.close()
      const before = fileSha(file)
      const filesBefore = listing(dir)
      const o = openJobStore(dir, 777)
      assert.equal(o.status.engine, 'memory')
      assert.match(o.status.warning ?? '', /could not be upgraded/)
      assert.deepEqual(o.store.list(), [], 'memory store starts empty')
      o.store.close()
      assert.equal(fileSha(file), before, 'main database file is byte-identical')
      assert.deepEqual(listing(dir), filesBefore, 'nothing quarantined, no stray files')
      assert.equal(listing(dir).some(f => f.includes('corrupt')), false)
      const db = new DatabaseSync(file)
      assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2)
      assert.equal((db.prepare("SELECT id FROM jobs").all() as Array<{ id: string }>)[0].id, 'keep')
      assert.equal((db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).filter(c => c.name === 'verify_policy').length, label.startsWith('policy') ? 1 : 0)
      db.close()
    })
  }

  test('failed migration of a rollback-journal v2 file keeps every row, stays byte-identical and quarantines nothing', () => {
    const { dir, file } = v2Fixture(false)
    const pre = new DatabaseSync(file)
    pre.exec('CREATE TABLE job_verifications (x INTEGER)')
    pre.close()
    const before = fileSha(file)
    const filesBefore = listing(dir)
    const o = openJobStore(dir)
    assert.equal(o.status.engine, 'memory')
    o.store.close()
    assert.equal(listing(dir).some(f => f.includes('corrupt')), false)
    assert.equal(fileSha(file), before, 'the journal-mode switch did not run before the failed migration')
    assert.deepEqual(listing(dir), filesBefore)
    const db = new DatabaseSync(file)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n, 1)
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2)
    db.close()
  })

  test('real corruption is still quarantined, not mistaken for a migration failure', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'jobs.sqlite'), Buffer.from('this is not a sqlite database at all'.repeat(40)))
    const o = openJobStore(dir, 4242)
    assert.equal(o.status.engine, 'sqlite')
    assert.match(o.status.warning ?? '', /reset/)
    assert.ok(listing(dir).some(f => f.includes('corrupt-4242')))
    o.store.close()
  })

  test('a store from a newer version than v3 is left byte-identical and runs on memory', () => {
    const dir = tmp()
    const file = path.join(dir, 'jobs.sqlite')
    const raw = new DatabaseSync(file)
    MIGRATIONS[0](raw)
    raw.exec('PRAGMA user_version = 4')
    raw.close()
    const before = fileSha(file)
    const o = openJobStore(dir)
    assert.equal(o.status.engine, 'memory')
    assert.match(o.status.warning ?? '', /newer version/)
    o.store.close()
    assert.equal(fileSha(file), before)
    assert.equal(listing(dir).length, 1)
  })

  test('a v3 file opens cleanly again (migration is idempotent across restarts)', () => {
    const dir = tmp()
    const a = openJobStore(dir)
    a.store.insert(job('j', 'queued', { verifyPolicy: 'best-effort' }))
    a.store.close()
    const b = openJobStore(dir)
    assert.equal(b.status.engine, 'sqlite')
    assert.equal(b.status.warning, null)
    assert.equal(policyOf(b.store.get('j') as JobRecord), 'best-effort')
    b.store.close()
  })
})

// ---------------------------------------------------------------- policy persistence

describe('verify policy on the job row', () => {
  for (const [name, open] of bothStores()) {
    test(`${name}: policy round-trips, absent means off, verify keeps its own meaning`, () => {
      const o = open()
      o.store.insert(job('a', 'queued'))
      o.store.insert(job('b', 'queued', { verifyPolicy: 'best-effort', verify: 'size' }))
      o.store.insert(job('c', 'queued', { verifyPolicy: 'required' }))
      o.store.insert(job('d', 'queued', { verifyPolicy: 'off' }))
      assert.equal(policyOf(o.store.get('a') as JobRecord), 'off')
      assert.equal(policyOf(o.store.get('d') as JobRecord), 'off')
      assert.equal((o.store.get('b') as JobRecord).verifyPolicy, 'best-effort')
      assert.equal((o.store.get('b') as JobRecord).verify, 'size')
      assert.equal((o.store.get('c') as JobRecord).verifyPolicy, 'required')
      o.store.update('b', { state: 'running' })
      assert.equal((o.store.get('b') as JobRecord).verifyPolicy, 'best-effort', 'unrelated update keeps the policy')
      assert.deepEqual(o.store.get('a'), job('a', 'queued'), 'policy-less literals still round-trip unchanged')
      o.store.close()
    })

    test(`${name}: an explicit undefined policy in an update keeps the stored policy; explicit off clears it`, () => {
      const o = open()
      o.store.insert(job('r', 'queued', { verifyPolicy: 'required' }))
      o.store.update('r', { verifyPolicy: undefined, state: 'running' })
      assert.equal((o.store.get('r') as JobRecord).verifyPolicy, 'required')
      o.store.update('r', { verifyPolicy: 'off' })
      assert.equal(policyOf(o.store.get('r') as JobRecord), 'off')
      o.store.close()
    })

    test(`${name}: the database refuses an unknown policy value`, () => {
      const o = open()
      const db = (o.store as unknown as { db: DatabaseSync }).db
      assert.throws(() => o.store.insert(job('x', 'queued', { verifyPolicy: 'always' as VerifyPolicy })), /CHECK|constraint/i)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n, 0)
      o.store.close()
    })
  }
})

// ---------------------------------------------------------------- evidence guard and reads

for (const [name, open] of bothStores()) {
  describe(`evidence API (${name})`, () => {
    function live(extra: Partial<JobRecord> = {}, id = 'j'): OpenedStore {
      const o = open()
      o.store.insert(job(id, 'queued', { attempts: 0, verifyPolicy: 'best-effort', verify: 'size', ...extra }))
      startAttempt(o, id, 1)
      return o
    }
    const countRows = (o: OpenedStore): number =>
      Number((o.store as unknown as { db: DatabaseSync }).db.prepare('SELECT COUNT(*) AS n FROM job_verifications').get()!.n)

    test('records for the live current attempt and reads it back with exact values', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      assert.deepEqual(o.store.currentVerifications('j'), [{ ...input('j'), algorithm: 'sha256' }])
      assert.equal((o.store.get('j') as JobRecord).verify, 'size', 'recording never changes verify')
      o.store.close()
    })

    test('finalizing is live; staging and published coexist; current rows list staging first', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j', { phase: 'published', checkedAt: 6000 })), 'recorded')
      o.store.update('j', { state: 'finalizing' })
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      assert.deepEqual(o.store.currentVerifications('j').map(r => r.phase), ['staging', 'published'])
      o.store.close()
    })

    test('non-verified outcomes carry no digest; fingerprints may be absent', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j', { outcome: 'unavailable', digest: null, reason: 'remote-tool-missing', source: null, destination: null })), 'recorded')
      const row = o.store.currentVerifications('j')[0]
      assert.equal(row.digest, null)
      assert.equal(row.source, null)
      assert.equal(row.reason, 'remote-tool-missing')
      o.store.close()
    })

    test('a duplicate (job, attempt, phase) is rejected and never replaces the first result', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      assert.equal(o.store.recordVerification(input('j', { outcome: 'mismatch', digest: null, reason: 'content-mismatch' })), 'duplicate')
      assert.equal(o.store.recordVerification(input('j')), 'duplicate')
      const rows = o.store.currentVerifications('j')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].outcome, 'verified')
      o.store.close()
    })

    test('stale attempt numbers are rejected', () => {
      const o = live()
      for (const attempt of [2, 3, 1000]) assert.equal(o.store.recordVerification(input('j', { attempt })), 'stale')
      assert.equal(o.store.recordVerification(input('j', { attempt: 0 })), 'invalid')
      assert.equal(countRows(o), 0)
      o.store.close()
    })

    test('a result for an attempt that has since moved on is rejected after requeue and restart', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      o.store.endAttempt('j', 1, 'interrupted', 'device-disconnected', 20)
      o.store.update('j', { state: 'interrupted' })
      assert.equal(o.store.recordVerification(input('j', { phase: 'published' })), 'stale', 'interrupted is not live')
      o.store.update('j', { state: 'queued' })
      assert.equal(o.store.recordVerification(input('j', { phase: 'published' })), 'stale', 'queued is not live')
      startAttempt(o, 'j', 2)
      assert.equal(o.store.recordVerification(input('j', { phase: 'published', attempt: 1 })), 'stale', 'late callback of attempt 1 during attempt 2')
      assert.equal(o.store.recordVerification(input('j', { phase: 'published', attempt: 2 })), 'recorded')
      assert.deepEqual(o.store.currentVerifications('j').map(r => [r.attempt, r.phase]), [[2, 'published']])
      assert.deepEqual(o.store.verificationHistory('j').map(r => [r.attempt, r.phase]), [[1, 'staging'], [2, 'published']])
      o.store.close()
    })

    test('the pre-increment gap: state running with an old attempts value but no open attempt row is rejected', () => {
      const o = live()
      o.store.endAttempt('j', 1, 'interrupted', null, 20)
      assert.equal(o.store.recordVerification(input('j')), 'stale', 'attempt row closed while the job row still says running')
      o.store.close()
    })

    for (const state of ['queued', 'interrupted', 'failed', 'cancelled', 'completed'] as const) {
      test(`state ${state} rejects new evidence`, () => {
        const o = live()
        o.store.update('j', { state })
        assert.equal(o.store.recordVerification(input('j')), 'stale')
        assert.equal(countRows(o), 0)
        o.store.close()
      })
    }

    test('an attempt-1 result is rejected while attempt 1 is still open but the job is at attempts 2', () => {
      const o = live()
      // Attempt 2 starts without attempt 1's row ever being closed (the runner would close it; the guard must not rely on that).
      o.store.update('j', { state: 'running', attempts: 2 })
      o.store.beginAttempt({ jobId: 'j', n: 2, startedAt: 30, deviceConn: 'CONN1', tempPath: '/t/2' })
      assert.equal(o.store.recordVerification(input('j', { attempt: 1 })), 'stale')
      assert.equal(countRows(o), 0)
      o.store.close()
    })

    test('the job row connection and the open attempt connection must both match', () => {
      const a = live()
      a.store.update('j', { deviceConn: 'CONN9' })
      assert.equal(a.store.recordVerification(input('j')), 'stale', 'job row moved to another connection, attempt row still CONN1')
      assert.equal(a.store.recordVerification(input('j', { deviceConn: 'CONN9' })), 'stale', 'attempt row still says CONN1')
      assert.equal(countRows(a), 0)
      a.store.close()
      const b = open()
      b.store.insert(job('j', 'queued', { attempts: 0, verifyPolicy: 'best-effort' }))
      b.store.update('j', { state: 'running', attempts: 1, deviceConn: 'CONN1' })
      b.store.beginAttempt({ jobId: 'j', n: 1, startedAt: 1, deviceConn: 'CONN9', tempPath: '/t/1' })
      assert.equal(b.store.recordVerification(input('j')), 'stale', 'attempt row has a different connection than the job')
      assert.equal(b.store.recordVerification(input('j', { deviceConn: 'CONN9' })), 'stale', 'job row has a different connection than the attempt')
      assert.equal(countRows(b), 0)
      b.store.close()
    })

    test('connection must match exactly', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j', { deviceConn: 'CONN2' })), 'stale')
      assert.equal(o.store.recordVerification(input('j', { deviceConn: 'conn1' })), 'stale')
      assert.equal(o.store.recordVerification(input('j', { deviceConn: 'CONN1 ' })), 'stale')
      assert.equal(countRows(o), 0)
      o.store.close()
    })

    test('identity uses null-safe equality: no wildcard in either direction', () => {
      const identified = live()
      assert.equal(identified.store.recordVerification(input('j', { deviceId: null })), 'stale', 'null captured vs identified job')
      assert.equal(identified.store.recordVerification(input('j', { deviceId: 'adb:hw:OTHER' })), 'stale')
      assert.equal(identified.store.recordVerification(input('j', { deviceId: 'ADB:HW:X' })), 'stale', 'case matters')
      assert.equal(countRows(identified), 0)
      identified.store.close()

      const unidentified = live({ deviceId: null })
      assert.equal(unidentified.store.recordVerification(input('j', { deviceId: 'adb:hw:X' })), 'stale', 'identified result vs unidentified job')
      assert.equal(countRows(unidentified), 0)
      assert.equal(unidentified.store.recordVerification(input('j', { deviceId: null })), 'recorded', 'null matches null: connection-bound only')
      assert.equal(unidentified.store.currentVerifications('j')[0].deviceId, null)
      unidentified.store.close()
    })

    test('policy off never stores evidence; unknown job is stale', () => {
      const o = live({ verifyPolicy: 'off' })
      assert.equal(o.store.recordVerification(input('j')), 'policy-off')
      assert.equal(o.store.recordVerification(input('ghost')), 'stale')
      assert.equal(countRows(o), 0)
      o.store.close()
      const legacy = live({ verifyPolicy: undefined })
      assert.equal(legacy.store.recordVerification(input('j')), 'policy-off')
      legacy.store.close()
    })

    test('required policy is storable (no public enablement here)', () => {
      const o = live({ verifyPolicy: 'required' })
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      o.store.close()
    })

    test('queued and requeued jobs expose nothing immediately, even before attempts increments', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      assert.equal(o.store.currentVerifications('j').length, 1)
      o.store.endAttempt('j', 1, 'failed', 'io-error', 20)
      o.store.update('j', { state: 'failed' })
      assert.equal(o.store.currentVerifications('j').length, 1, 'a failed attempt keeps its own evidence for audit')
      o.store.update('j', { state: 'queued' })
      assert.equal((o.store.get('j') as JobRecord).attempts, 1, 'attempts has not moved yet')
      assert.deepEqual(o.store.currentVerifications('j'), [], 'hidden the moment it is queued')
      assert.equal(o.store.verificationHistory('j').length, 1, 'history is retained internally')
      startAttempt(o, 'j', 2)
      assert.deepEqual(o.store.currentVerifications('j'), [], 'attempt 1 evidence never shows under attempt 2')
      o.store.close()
    })

    test('unknown job reads empty', () => {
      const o = open()
      assert.deepEqual(o.store.currentVerifications('nope'), [])
      assert.deepEqual(o.store.verificationHistory('nope'), [])
      o.store.close()
    })

    test('invalid inputs are rejected before storage and never throw', () => {
      const o = live()
      const bad: Array<[string, unknown]> = [
        ['uppercase digest', input('j', { digest: sha('data').toUpperCase() })],
        ['short digest', input('j', { digest: sha('data').slice(1) })],
        ['padded digest', input('j', { digest: sha('data') + '\n' })],
        ['verified without digest', input('j', { digest: null })],
        ['digest on mismatch', input('j', { outcome: 'mismatch' })],
        ['digest on skipped', input('j', { outcome: 'skipped' })],
        ['unknown outcome', input('j', { outcome: 'ok' as never, digest: null })],
        ['cancelled outcome', input('j', { outcome: 'cancelled' as never, digest: null })],
        ['unknown phase', input('j', { phase: 'later' as never })],
        ['fractional attempt', input('j', { attempt: 1.5 })],
        ['unsafe attempt', input('j', { attempt: 2 ** 53 })],
        ['negative checkedAt', input('j', { checkedAt: -1 })],
        ['NaN checkedAt', input('j', { checkedAt: NaN })],
        ['fractional checkedAt', input('j', { checkedAt: 1.5 })],
        ['string checkedAt', input('j', { checkedAt: '5' as never })],
        ['negative size', input('j', { source: { size: -1, mtimeMs: 1 } })],
        ['unsafe size', input('j', { destination: { size: 2 ** 53, mtimeMs: 1 } })],
        ['fractional size', input('j', { source: { size: 1.5, mtimeMs: 1 } })],
        ['NaN mtime', input('j', { source: { size: 1, mtimeMs: NaN } })],
        ['infinite mtime', input('j', { destination: { size: 1, mtimeMs: Infinity } })],
        ['huge mtime', input('j', { destination: { size: 1, mtimeMs: 1e300 } })],
        ['undefined source', { ...input('j'), source: undefined }],
        ['long reason', input('j', { reason: 'x'.repeat(201) })],
        ['non-string reason', input('j', { reason: 5 as never })],
        ['empty conn', input('j', { deviceConn: '' })],
        ['empty identity', input('j', { deviceId: '' })],
        ['undefined identity', { ...input('j'), deviceId: undefined }],
        ['empty job id', input('', {})],
        ['null input', null],
        ['array input', []],
        ['string input', 'x'],
      ]
      for (const [label, value] of bad) assert.equal(o.store.recordVerification(value as VerificationInput), 'invalid', label)
      assert.equal(countRows(o), 0)
      o.store.close()
    })

    test('verified evidence requires both fingerprints; other outcomes may lack them', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j', { source: null, destination: null })), 'invalid')
      assert.equal(o.store.recordVerification(input('j', { source: null })), 'invalid')
      assert.equal(o.store.recordVerification(input('j', { destination: null })), 'invalid')
      assert.equal(countRows(o), 0)
      assert.equal(o.store.recordVerification(input('j', { outcome: 'skipped', digest: null, source: null, destination: null })), 'recorded')
      assert.equal(o.store.recordVerification(input('j', { phase: 'published', outcome: 'changed', digest: null, source: { size: 1, mtimeMs: 1 }, destination: null })), 'recorded')
      o.store.close()
    })

    test('current evidence is hidden while the job no longer carries the recorded connection, identity or a non-off policy', () => {
      const o = live()
      assert.equal(o.store.recordVerification(input('j')), 'recorded')
      assert.equal(o.store.currentVerifications('j').length, 1)
      o.store.update('j', { deviceConn: 'CONN2' })
      assert.deepEqual(o.store.currentVerifications('j'), [], 'connection changed')
      o.store.update('j', { deviceConn: 'CONN1' })
      assert.equal(o.store.currentVerifications('j').length, 1, 'filter, not deletion')
      o.store.update('j', { deviceId: 'adb:hw:OTHER' })
      assert.deepEqual(o.store.currentVerifications('j'), [], 'identity changed')
      o.store.update('j', { deviceId: null })
      assert.deepEqual(o.store.currentVerifications('j'), [], 'identity nulled: null is not a wildcard')
      o.store.update('j', { deviceId: 'adb:hw:X' })
      assert.equal(o.store.currentVerifications('j').length, 1)
      o.store.update('j', { verifyPolicy: 'off' })
      assert.deepEqual(o.store.currentVerifications('j'), [], 'policy off')
      assert.equal(o.store.verificationHistory('j').length, 1, 'history still internal')
      o.store.update('j', { verifyPolicy: 'required' })
      assert.equal(o.store.currentVerifications('j').length, 1)
      o.store.close()
    })

    test('null-identity evidence is hidden when the job later gains an identity', () => {
      const o = live({ deviceId: null })
      assert.equal(o.store.recordVerification(input('j', { deviceId: null })), 'recorded')
      assert.equal(o.store.currentVerifications('j').length, 1)
      o.store.update('j', { deviceId: 'adb:hw:X' })
      assert.deepEqual(o.store.currentVerifications('j'), [])
      o.store.close()
    })

    test('millisecond times are persisted as truncated integers', () => {
      const o = live()
      o.store.recordVerification(input('j', { source: { size: 1, mtimeMs: 1_700_000_000_999.7 }, destination: { size: 1, mtimeMs: -1.5 } }))
      const row = o.store.currentVerifications('j')[0]
      assert.equal(row.source?.mtimeMs, 1_700_000_000_999)
      assert.equal(row.destination?.mtimeMs, -1)
      o.store.close()
    })

    test('sizes beyond 4 GiB survive the round trip', () => {
      const o = live()
      o.store.recordVerification(input('j', { source: { size: 2 ** 40 + 3, mtimeMs: 1 }, destination: { size: 2 ** 40 + 3, mtimeMs: 2 } }))
      assert.equal(o.store.currentVerifications('j')[0].source?.size, 2 ** 40 + 3)
      o.store.close()
    })

    test('deleting a job cascades to its evidence and attempts', () => {
      const o = live()
      o.store.recordVerification(input('j'))
      o.store.recordVerification(input('j', { phase: 'published' }))
      assert.equal(countRows(o), 2)
      o.store.delete('j')
      assert.equal(countRows(o), 0)
      assert.equal(o.store.attempts('j').length, 0)
      assert.deepEqual(o.store.verificationHistory('j'), [])
      o.store.close()
    })

    test('retention pruning removes evidence with its job', () => {
      const o = live()
      o.store.recordVerification(input('j'))
      o.store.endAttempt('j', 1, 'completed', null, 20)
      o.store.update('j', { state: 'completed', finishedAt: 1000, updatedAt: 1000 })
      assert.equal(o.store.prune(1000 + 40 * 24 * 60 * 60 * 1000), 1)
      assert.equal(countRows(o), 0)
      o.store.close()
    })

    test('table constraints refuse impossible rows even when the API is bypassed', () => {
      const o = live()
      const db = (o.store as unknown as { db: DatabaseSync }).db
      const ins = (over: Record<string, unknown>): void => {
        const row = { job_id: 'j', attempt: 1, phase: 'staging', algorithm: 'sha256', outcome: 'verified', reason: null, digest: sha('d'),
          src_size: 1, src_mtime_ms: 1, dst_size: 1, dst_mtime_ms: 1, device_id: 'x', device_conn: 'c', checked_at: 1, ...over }
        db.prepare(`INSERT INTO job_verifications (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(k => `:${k}`).join(',')})`).run(row as Record<string, string | number | null>)
      }
      const refused: Array<[string, Record<string, unknown>]> = [
        ['verified without digest', { digest: null }],
        ['digest without verified', { outcome: 'mismatch' }],
        ['uppercase digest', { digest: sha('d').toUpperCase() }],
        ['non-hex digest', { digest: 'g'.repeat(64) }],
        ['short digest', { digest: 'a'.repeat(63) }],
        ['bad phase', { phase: 'x' }],
        ['bad algorithm', { algorithm: 'md5' }],
        ['bad outcome', { outcome: 'cancelled', digest: null }],
        ['attempt 0', { attempt: 0 }],
        ['verified without any fingerprint', { src_size: null, src_mtime_ms: null, dst_size: null, dst_mtime_ms: null }],
        ['verified without source fingerprint', { src_size: null, src_mtime_ms: null }],
        ['verified without destination fingerprint', { dst_size: null, dst_mtime_ms: null }],
        ['half source fingerprint', { src_mtime_ms: null }],
        ['half destination fingerprint', { dst_size: null }],
        ['negative size', { src_size: -1 }],
        ['negative checked_at', { checked_at: -1 }],
        ['empty conn', { device_conn: '' }],
        ['empty identity', { device_id: '' }],
        ['long reason', { reason: 'x'.repeat(201) }],
        ['unknown job', { job_id: 'ghost' }],
      ]
      for (const [label, over] of refused) assert.throws(() => ins(over), /constraint|CHECK|FOREIGN/i, label)
      ins({})
      ins({ attempt: 2, outcome: 'unavailable', digest: null, src_size: null, src_mtime_ms: null, dst_size: null, dst_mtime_ms: null })
      assert.throws(() => ins({}), /constraint|UNIQUE|PRIMARY/i, 'primary key')
      o.store.close()
    })
  })
}

describe('opening: only evidenced corruption is quarantined', () => {
  const listing = (dir: string): string[] => fs.readdirSync(dir).sort()
  /** A healthy v3 history in rollback-journal mode (so a plain lock can block it), with one job. */
  function healthyV3(): { dir: string; file: string } {
    const dir = tmp()
    const a = openJobStore(dir)
    a.store.insert(job('keep', 'completed', { verifyPolicy: 'best-effort' }))
    a.store.close()
    const file = path.join(dir, 'jobs.sqlite')
    const raw = new DatabaseSync(file)
    raw.exec('PRAGMA journal_mode = DELETE')
    raw.close()
    return { dir, file }
  }
  const noCorruptFiles = (dir: string): boolean => !listing(dir).some(f => f.includes('corrupt'))
  const jobsIn = (file: string): string[] => {
    const db = new DatabaseSync(file)
    const ids = (db.prepare('SELECT id FROM jobs').all() as Array<{ id: string }>).map(r => r.id)
    db.close()
    return ids
  }

  test('isCorruptionEvidence: CORRUPT and NOTADB (incl. extended codes) and failed integrity only', () => {
    const err = (errcode: unknown): Error => Object.assign(new Error('x'), { errcode })
    for (const c of [11, 26, 11 | (1 << 8), 11 | (3 << 8), 26 | (2 << 8)]) assert.equal(isCorruptionEvidence(err(c)), true, String(c))
    for (const c of [1, 5, 6, 8, 10, 13, 14, 19, 5 | (1 << 8), 10 | (2 << 8), undefined, '11', null]) assert.equal(isCorruptionEvidence(err(c)), false, String(c))
    assert.equal(isCorruptionEvidence(new IntegrityFailure('bad page')), true)
    for (const v of [new Error('database disk image is malformed'), new Error('file is not a database'), null, undefined, 'x', {}]) assert.equal(isCorruptionEvidence(v), false)
  })

  test('a healthy database locked by another connection is left in place, history intact, no rename', () => {
    const { dir, file } = healthyV3()
    const before = fileSha(file)
    const holder = new DatabaseSync(file)
    holder.exec('BEGIN EXCLUSIVE')
    const filesBefore = listing(dir)
    const t0 = Date.now()
    const o = openJobStore(dir, 99)
    assert.ok(Date.now() - t0 >= 2500, 'the first read waited for the busy timeout instead of failing instantly')
    assert.equal(o.status.engine, 'memory')
    assert.match(o.status.warning ?? '', /could not be opened/)
    assert.match(o.status.warning ?? '', /left untouched/)
    assert.deepEqual(o.store.list(), [])
    o.store.close()
    holder.exec('ROLLBACK')
    holder.close()
    assert.equal(noCorruptFiles(dir), true)
    assert.deepEqual(listing(dir), filesBefore)
    assert.equal(fileSha(file), before)
    assert.deepEqual(jobsIn(file), ['keep'])
    const again = openJobStore(dir)
    assert.equal(again.status.engine, 'sqlite')
    assert.equal(again.store.get('keep')?.id, 'keep')
    again.store.close()
  })

  test('a configuration-stage failure (journal-mode switch blocked by a reader) leaves the healthy file in place', { timeout: 30_000 }, () => {
    const { dir, file } = healthyV3()
    const holder = new DatabaseSync(file)
    holder.exec('BEGIN')
    holder.prepare('SELECT COUNT(*) FROM jobs').get()
    const o = openJobStore(dir, 98)
    assert.equal(o.status.engine, 'memory', 'could not switch to WAL while a reader held the file')
    assert.match(o.status.warning ?? '', /left untouched/)
    o.store.close()
    holder.exec('ROLLBACK')
    holder.close()
    assert.equal(noCorruptFiles(dir), true)
    assert.deepEqual(jobsIn(file), ['keep'])
  })

  test('an unreadable (permission) healthy file is left in place', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, () => {
    const { dir, file } = healthyV3()
    fs.chmodSync(file, 0)
    try {
      const o = openJobStore(dir, 97)
      assert.equal(o.status.engine, 'memory')
      assert.match(o.status.warning ?? '', /left untouched/)
      o.store.close()
    } finally {
      fs.chmodSync(file, 0o600)
    }
    assert.equal(noCorruptFiles(dir), true)
    assert.deepEqual(jobsIn(file), ['keep'])
  })

  test('a migration step failing with a corruption result code is quarantined; with any other code it is left untouched', () => {
    const migrations = MIGRATIONS as unknown as Array<(db: DatabaseSync) => void>
    const real = migrations[2]
    try {
      for (const [errcode, quarantined] of [[11, true], [26, true], [5, false], [14, false]] as const) {
        const dir = tmp()
        const file = path.join(dir, 'jobs.sqlite')
        const raw = new DatabaseSync(file)
        raw.exec('PRAGMA journal_mode = WAL')
        migrations[0](raw)
        migrations[1](raw)
        raw.exec('PRAGMA user_version = 2')
        raw.prepare(`INSERT INTO jobs (id, kind, state, device_transport, device_conn, source_path, dest_path, created_at, updated_at) VALUES ('keep','pull','completed','adb','C','/a','/b',1,2)`).run()
        raw.close()
        // Fails once (the file-backed attempt); later runs, including the memory fallback, use the real step
        let failed = false
        migrations[2] = db => {
          if (!failed) { failed = true; throw Object.assign(new Error('injected'), { errcode }) }
          real(db)
        }
        const o = openJobStore(dir, 31337)
        o.store.close()
        assert.equal(listing(dir).some(f => f.includes('corrupt-31337')), quarantined, `errcode ${errcode}`)
        if (!quarantined) assert.deepEqual(jobsIn(file), ['keep'], `history kept for errcode ${errcode}`)
      }
    } finally {
      migrations[2] = real
    }
  })

  test('mid-file damage (failed integrity result) is still quarantined and a fresh store starts', () => {
    const dir = tmp()
    const a = openJobStore(dir)
    for (let i = 0; i < 400; i++) a.store.insert(job(`j${i}`, 'completed', { sourcePath: `/sdcard/${'x'.repeat(120)}${i}`, createdAt: i, updatedAt: i }))
    a.store.close()
    const file = path.join(dir, 'jobs.sqlite')
    const raw = new DatabaseSync(file)
    raw.exec('PRAGMA journal_mode = DELETE')
    raw.close()
    const buf = fs.readFileSync(file)
    assert.ok(buf.length > 16384)
    buf.fill(0xff, 4096, 12288)
    fs.writeFileSync(file, buf)
    const o = openJobStore(dir, 5151)
    assert.equal(o.status.engine, 'sqlite')
    assert.match(o.status.warning ?? '', /reset/)
    assert.ok(listing(dir).some(f => f.includes('corrupt-5151')))
    assert.deepEqual(o.store.list(), [])
    o.store.close()
  })

  test('a file that is not a database is still quarantined', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'jobs.sqlite'), Buffer.from('definitely not sqlite '.repeat(200)))
    const o = openJobStore(dir, 6161)
    assert.equal(o.status.engine, 'sqlite')
    assert.ok(listing(dir).some(f => f.includes('corrupt-6161')))
    o.store.close()
  })
})

describe('evidence persists across a restart (sqlite)', () => {
  test('rows survive close and reopen; a requeue before the restart still hides them', () => {
    const dir = tmp()
    const a = openJobStore(dir)
    a.store.insert(job('j', 'queued', { attempts: 0, verifyPolicy: 'best-effort' }))
    startAttempt(a, 'j', 1)
    assert.equal(a.store.recordVerification(input('j')), 'recorded')
    a.store.update('j', { state: 'interrupted' })
    a.store.close()
    const b = openJobStore(dir)
    assert.equal(b.store.currentVerifications('j').length, 1)
    b.store.update('j', { state: 'queued' })
    assert.deepEqual(b.store.currentVerifications('j'), [])
    b.store.close()
  })
})

describe('normalizeVerificationInput (pure)', () => {
  test('accepts a valid input and truncates milliseconds', () => {
    const out = normalizeVerificationInput(input('j', { source: { size: 1, mtimeMs: 5.9 } }))
    assert.equal(out?.source?.mtimeMs, 5)
  })
  test('verified needs both fingerprints, others do not', () => {
    assert.equal(normalizeVerificationInput(input('j', { source: null, destination: null })), null)
    assert.equal(normalizeVerificationInput(input('j', { source: null })), null)
    assert.equal(normalizeVerificationInput(input('j', { destination: null })), null)
    assert.notEqual(normalizeVerificationInput(input('j', { outcome: 'mismatch', digest: null, source: null, destination: null })), null)
  })
  test('drops nothing silently: a non-verified outcome with a digest is invalid, not stripped', () => {
    assert.equal(normalizeVerificationInput(input('j', { outcome: 'failed' })), null)
  })
  test('null and primitives are invalid', () => {
    for (const v of [null, undefined, 1, 'a', []]) assert.equal(normalizeVerificationInput(v), null)
  })
})
