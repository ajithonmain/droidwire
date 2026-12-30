import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canTransition, TRANSITIONS } from '../src/main/jobs/model.ts'
import type { JobRecord, RecheckCommit, StagingCommit, VerificationInput, VerificationOutcome, VerifyPolicy } from '../src/main/jobs/model.ts'
import { openJobStore } from '../src/main/jobs/store.ts'
import type { OpenedStore } from '../src/main/jobs/store.ts'

const roots: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-recheck-'))
  roots.push(d)
  return d
}
after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex')
const D1 = sha('one')
const D2 = sha('two')
const PROOF = '1:2:5:3'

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

function baseJob(extra: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'j', kind: 'pull', origin: 'ui', batchId: null, state: 'queued', deviceTransport: 'adb', deviceConn: 'CONN1', deviceId: 'adb:hw:X', deviceLabel: 'Pixel',
    sourcePath: '/sdcard/a', sourceFp: { size: 5, mtime: 6 }, destPath: '/d/a', destExisted: true, destFp: { size: 9, mtime: 9 }, conflict: 'replace', tempPath: null,
    publishProof: null, backupPath: '/d/a.orig', bytesTotal: 0, bytesDone: 0, attempts: 0, failureCode: null, failureMessage: null, verify: 'none',
    verifyPolicy: 'required', createdAt: 1, updatedAt: 1, finishedAt: null, ...extra,
  }
}

function ev(phase: 'staging' | 'published', outcome: VerificationOutcome = 'verified', digest: string = D1, extra: Partial<VerificationInput> = {}): VerificationInput {
  const verified = outcome === 'verified'
  return {
    jobId: 'j', attempt: 1, phase, outcome, reason: verified ? null : 'r', digest: verified ? digest : null,
    source: { size: 5, mtimeMs: 6000 }, destination: { size: 5, mtimeMs: 7000 }, deviceConn: 'CONN1', deviceId: 'adb:hw:X', checkedAt: 100, ...extra,
  }
}
const bind = { jobId: 'j', attempt: 1, deviceConn: 'CONN1', deviceId: 'adb:hw:X', policy: 'required' as VerifyPolicy }
const stagingCommit = (evidence: VerificationInput | null, extra: Partial<StagingCommit> = {}): StagingCommit => ({ ...bind, evidence, publishProof: PROOF, bytes: 5, ...extra })
const recheck = (evidence: VerificationInput = ev('published'), extra: Partial<RecheckCommit> = {}): RecheckCommit =>
  ({ ...bind, publishProof: PROOF, evidence, bytes: 5, finishedAt: 900, ...extra })
const snap = (o: OpenedStore): string => JSON.stringify([o.store.get('j'), o.store.attempts('j'), o.store.verificationHistory('j')])
const db = (o: OpenedStore): DatabaseSync => (o.store as unknown as { db: DatabaseSync }).db

/** The state wave 40 refuses to restart: interrupted after verified staging and publish, attempt closed. */
function recheckable(o: OpenedStore, extra: Partial<JobRecord> = {}, stagingEv: VerificationInput = ev('staging')): void {
  o.store.insert(baseJob(extra))
  o.store.update('j', { state: 'running', attempts: 1, tempPath: '/t' })
  o.store.beginAttempt({ jobId: 'j', n: 1, startedAt: 10, deviceConn: 'CONN1', tempPath: '/t' })
  const policy = extra.verifyPolicy ?? 'required'
  const staged = o.store.commitStaging(stagingCommit(policy === 'off' ? null : stagingEv, { policy, deviceId: 'deviceId' in extra ? (extra.deviceId as string | null) : 'adb:hw:X' }))
  assert.equal(staged.ok, true, JSON.stringify(staged))
  o.store.endAttempt('j', 1, 'interrupted', 'crash', 200)
  o.store.update('j', { state: 'interrupted', failureCode: 'crash', failureMessage: 'stopped', finishedAt: 200 })
}
const reason = (o: OpenedStore, c: unknown): string => {
  const before = snap(o)
  const r = o.store.commitRecheck(c as RecheckCommit)
  assert.equal(r.ok, false, `expected a rejection, got ${JSON.stringify(r)}`)
  assert.equal(snap(o), before, 'a rejection changes nothing')
  return (r as { reason: string }).reason
}

describe('legacy state machine preserved (pure)', () => {
  test('the generic table still has no interrupted -> completed or failed edge', () => {
    assert.deepEqual([...TRANSITIONS.interrupted], ['queued', 'cancelled'])
    assert.equal(canTransition('interrupted', 'completed'), false)
    assert.equal(canTransition('interrupted', 'failed'), false)
    assert.equal(canTransition('finalizing', 'completed'), true)
  })
})

for (const [name, open] of bothStores()) {
  describe(`commitRecheck (${name})`, () => {
    test('verified: published evidence, attempt completed-after-recheck, job completed size, backup and history kept', () => {
      const o = open(); recheckable(o)
      const r = o.store.commitRecheck(recheck())
      assert.equal(r.ok, true, JSON.stringify(r))
      const j = o.store.get('j') as JobRecord
      assert.equal(j.state, 'completed'); assert.equal(j.verify, 'size'); assert.equal(j.publishProof, null)
      assert.equal(j.failureCode, null); assert.equal(j.failureMessage, null); assert.equal(j.finishedAt, 900)
      assert.equal(j.backupPath, '/d/a.orig', 'original is released separately, never here')
      assert.equal(j.bytesDone, 5); assert.equal(j.bytesTotal, 5); assert.equal(j.attempts, 1)
      const a = o.store.attempts('j')[0]
      assert.equal(a.outcome, 'completed-after-recheck'); assert.equal(a.failureCode, null); assert.equal(a.endedAt, 200, 'interruption time kept')
      assert.deepEqual(o.store.currentVerifications('j').map(x => [x.phase, x.outcome, x.digest]), [['staging', 'verified', D1], ['published', 'verified', D1]])
      o.store.close()
    })

    for (const outcome of ['mismatch', 'changed'] as const) {
      test(`${outcome}: published evidence stored, job failed checksum-mismatch, proof and backup preserved`, () => {
        const o = open(); recheckable(o)
        const r = o.store.commitRecheck(recheck(ev('published', outcome)))
        assert.equal(r.ok, true, JSON.stringify(r))
        const j = o.store.get('j') as JobRecord
        assert.equal(j.state, 'failed'); assert.equal(j.failureCode, 'checksum-mismatch'); assert.match(j.failureMessage ?? '', /did not match/)
        assert.equal(j.publishProof, PROOF); assert.equal(j.backupPath, '/d/a.orig'); assert.equal(j.verify, 'none')
        assert.equal(o.store.attempts('j')[0].endedAt, 200); assert.equal(o.store.attempts('j')[0].outcome, 'failed-after-recheck'); assert.equal(o.store.attempts('j')[0].failureCode, 'checksum-mismatch')
        const pub = o.store.verificationHistory('j').find(x => x.phase === 'published')
        assert.equal(pub?.outcome, outcome); assert.equal(pub?.digest, null)
        o.store.close()
      })
    }

    test('a mismatch is final: no second recheck and no completion afterwards', () => {
      const o = open(); recheckable(o)
      assert.equal(o.store.commitRecheck(recheck(ev('published', 'mismatch'))).ok, true)
      assert.equal(reason(o, recheck()), 'bad-state')
      o.store.close()
    })

    test('unavailable, failed and skipped results change nothing', () => {
      const o = open(); recheckable(o)
      for (const outcome of ['unavailable', 'failed', 'skipped'] as const) assert.equal(reason(o, recheck(ev('published', outcome))), 'policy-gate', outcome)
      assert.equal((o.store.get('j') as JobRecord).state, 'interrupted')
      assert.equal(o.store.commitRecheck(recheck()).ok, true, 'still rechecked afterwards')
      o.store.close()
    })

    test('the caller digest is never trusted: a verified result with another digest conflicts with stored staging', () => {
      const o = open(); recheckable(o)
      assert.equal(reason(o, recheck(ev('published', 'verified', D2))), 'digest-conflict')
      o.store.close()
    })

    test('size and fingerprint consistency', () => {
      const o = open(); recheckable(o)
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { destination: { size: 6, mtimeMs: 7000 } }))), 'invalid', 'published size differs')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { source: { size: 5, mtimeMs: 6001 } }))), 'invalid', 'source mtime differs')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { source: { size: 4, mtimeMs: 6000 } }))), 'invalid', 'source size differs')
      assert.equal(reason(o, recheck(ev('published'), { bytes: 6 })), 'invalid', 'bytes differ from stored')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { source: null }))), 'invalid')
      o.store.close()
    })

    test('malformed commits and evidence are rejected without throwing', () => {
      const o = open(); recheckable(o)
      for (const bad of [null, undefined, 5, {}, { ...recheck(), policy: 'best-effort' }, { ...recheck(), policy: 'off' }, recheck(ev('published'), { publishProof: '' }),
        { ...recheck(), publishProof: 7 }, recheck(ev('published'), { finishedAt: -1 }), recheck(ev('published'), { finishedAt: 1.5 }), recheck(ev('published'), { attempt: 0 }),
        recheck(ev('staging')), recheck(ev('published', 'verified', 'ABCD')), recheck(ev('published', 'verified', D1.toUpperCase())),
        recheck(ev('published', 'verified', D1, { jobId: 'other' })), recheck(ev('published', 'verified', D1, { attempt: 2 })),
        recheck(ev('published', 'verified', D1, { deviceConn: 'CONN9' })), recheck(ev('published', 'verified', D1, { deviceId: null })),
        { ...recheck(), evidence: null }, { ...recheck(), evidence: { ...ev('published'), outcome: 'weird' } }]) {
        assert.equal(reason(o, bad), 'invalid', JSON.stringify(bad)?.slice(0, 80))
      }
      o.store.close()
    })

    test('stale binding: unknown job, other attempt, other connection, other identity (null-safe)', () => {
      const o = open(); recheckable(o)
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { jobId: 'zz' }), { jobId: 'zz' })), 'stale')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { attempt: 2 }), { attempt: 2 })), 'stale')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { deviceConn: 'CONN9' }), { deviceConn: 'CONN9' })), 'stale')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { deviceId: 'adb:hw:Y' }), { deviceId: 'adb:hw:Y' })), 'stale')
      assert.equal(reason(o, recheck(ev('published', 'verified', D1, { deviceId: null }), { deviceId: null })), 'stale', 'null is not a wildcard')
      o.store.close()
    })

    test('null stored identity matches only a null captured identity', () => {
      const o = open(); recheckable(o, { deviceId: null }, ev('staging', 'verified', D1, { deviceId: null }))
      assert.equal(reason(o, recheck(ev('published'))), 'stale')
      assert.equal(o.store.commitRecheck(recheck(ev('published', 'verified', D1, { deviceId: null }), { deviceId: null })).ok, true)
      o.store.close()
    })

    test('policy: only a stored required policy is accepted', () => {
      for (const p of ['best-effort', 'off'] as const) {
        const o = open(); recheckable(o, { verifyPolicy: p })
        // best-effort/off jobs have (or lack) staging evidence; either way the stored policy decides
        assert.equal(reason(o, recheck()), 'policy-changed', p)
        o.store.close()
      }
    })

    test('state, kind and transport: only an interrupted individual ADB pull', () => {
      for (const state of ['queued', 'running', 'finalizing', 'completed', 'failed', 'cancelled'] as const) {
        const o = open(); recheckable(o); o.store.update('j', { state })
        assert.equal(reason(o, recheck()), 'bad-state', state)
        o.store.close()
      }
      for (const extra of [{ kind: 'push' }, { kind: 'zip-pull' }, { deviceTransport: 'mtp' }] as Array<Partial<JobRecord>>) {
        const o = open(); recheckable(o, extra)
        assert.equal(reason(o, recheck()), 'bad-state', JSON.stringify(extra))
        o.store.close()
      }
    })

    test('an open current attempt is rejected', () => {
      const o = open(); recheckable(o)
      db(o).exec('UPDATE job_attempts SET ended_at = NULL, outcome = NULL')
      assert.equal(reason(o, recheck()), 'bad-state')
      db(o).exec('DELETE FROM job_attempts')
      assert.equal(reason(o, recheck()), 'stale', 'no attempt row')
      o.store.close()
    })

    test('an attempt already closed as completed or rechecked is rejected', () => {
      for (const outcome of ['completed', 'completed-after-recheck', 'failed-after-recheck']) {
        const o = open(); recheckable(o)
        db(o).exec(`UPDATE job_attempts SET outcome = '${outcome}'`)
        assert.equal(reason(o, recheck()), 'bad-state', outcome)
        o.store.close()
      }
    })

    test('mismatch and changed results pass the same binding, state, proof, staging and bytes guards', () => {
      for (const outcome of ['mismatch', 'changed'] as const) {
        const o = open(); recheckable(o)
        assert.equal(reason(o, recheck(ev('published', outcome), { bytes: 6 })), 'invalid', 'bytes')
        assert.equal(reason(o, recheck(ev('published', outcome), { publishProof: '0:0:0:0' })), 'proof-changed', 'proof')
        assert.equal(reason(o, recheck(ev('published', outcome, D1, { deviceConn: 'CONN9' }), { deviceConn: 'CONN9' })), 'stale', 'binding')
        o.store.update('j', { state: 'failed' })
        assert.equal(reason(o, recheck(ev('published', outcome))), 'bad-state', 'state')
        o.store.close()
        const p = open(); recheckable(p)
        db(p).exec("DELETE FROM job_verifications WHERE phase = 'staging'")
        assert.equal(reason(p, recheck(ev('published', outcome))), 'policy-gate', 'no staging')
        p.store.close()
      }
    })

    test('publish proof compare-and-set: absent, different or changed token', () => {
      const o = open(); recheckable(o)
      assert.equal(reason(o, recheck(ev('published'), { publishProof: '1:2:5:4' })), 'proof-changed')
      o.store.update('j', { publishProof: '9:9:5:9' })
      assert.equal(reason(o, recheck()), 'proof-changed', 'stored proof moved after the runner checked')
      o.store.update('j', { publishProof: null })
      assert.equal(reason(o, recheck()), 'proof-changed', 'no stored proof')
      o.store.close()
    })

    test('duplicate published evidence is rejected, also after success', () => {
      const o = open(); recheckable(o)
      db(o).exec(`INSERT INTO job_verifications (job_id, attempt, phase, algorithm, outcome, reason, digest, src_size, src_mtime_ms, dst_size, dst_mtime_ms, device_id, device_conn, checked_at)
        VALUES ('j',1,'published','sha256','unavailable','r',NULL,NULL,NULL,NULL,NULL,'adb:hw:X','CONN1',1)`)
      assert.equal(reason(o, recheck()), 'duplicate', 'an existing published row is never replaced')
      o.store.close()
      const p = open(); recheckable(p)
      assert.equal(p.store.commitRecheck(recheck()).ok, true)
      assert.equal(reason(p, recheck()), 'bad-state')
      p.store.close()
    })

    test('staging evidence: missing, unverified, other attempt or forged rows never complete a recheck', () => {
      const a = open(); recheckable(a)
      db(a).exec("DELETE FROM job_verifications WHERE phase = 'staging'")
      assert.equal(reason(a, recheck()), 'policy-gate', 'missing staging')
      a.store.close()

      const b = open(); recheckable(b)
      db(b).exec("UPDATE job_verifications SET attempt = 2 WHERE phase = 'staging'")
      assert.equal(reason(b, recheck()), 'policy-gate', 'staging belongs to another attempt')
      b.store.close()

      const c = open(); recheckable(c)
      db(c).exec("PRAGMA ignore_check_constraints = ON; UPDATE job_verifications SET outcome = 'unavailable', digest = NULL WHERE phase = 'staging'; PRAGMA ignore_check_constraints = OFF")
      assert.equal(reason(c, recheck()), 'policy-gate', 'unverified staging')
      c.store.close()

      const d = open(); recheckable(d)
      db(d).exec(`PRAGMA ignore_check_constraints = ON; UPDATE job_verifications SET digest = '${D1.toUpperCase()}' WHERE phase = 'staging'; PRAGMA ignore_check_constraints = OFF`)
      assert.equal(reason(d, recheck(ev('published', 'verified', D1.toUpperCase()))), 'invalid', 'forged non-canonical digest')
      d.store.close()

      const e = open(); recheckable(e)
      db(e).exec("UPDATE job_verifications SET device_conn = 'CONN9' WHERE phase = 'staging'")
      assert.equal(reason(e, recheck()), 'invalid', 'staging bound to another connection')
      e.store.close()

      const f = open(); recheckable(f)
      db(f).exec("PRAGMA ignore_check_constraints = ON; UPDATE job_verifications SET src_size = NULL, src_mtime_ms = NULL WHERE phase = 'staging'; PRAGMA ignore_check_constraints = OFF")
      assert.equal(reason(f, recheck()), 'invalid', 'verified staging without a source fingerprint')
      f.store.close()

      const g = open(); recheckable(g)
      db(g).exec("UPDATE job_verifications SET dst_size = 7 WHERE phase = 'staging'")
      assert.equal(reason(g, recheck()), 'invalid', 'staging size disagrees with the stored byte count')
      g.store.close()
    })

    test('a stored mismatch in staging can never be turned into a completion', () => {
      const o = open(); recheckable(o)
      db(o).exec("PRAGMA ignore_check_constraints = ON; UPDATE job_verifications SET outcome = 'mismatch', digest = NULL WHERE phase = 'staging'; PRAGMA ignore_check_constraints = OFF")
      assert.equal(reason(o, recheck()), 'policy-gate')
      o.store.close()
    })

    test('the backup path and publish proof are untouched by every rejection and by success keeps the backup', () => {
      const o = open(); recheckable(o)
      const before = o.store.get('j') as JobRecord
      reason(o, recheck(ev('published', 'verified', D2)))
      assert.equal((o.store.get('j') as JobRecord).backupPath, before.backupPath)
      assert.equal((o.store.get('j') as JobRecord).publishProof, PROOF)
      o.store.close()
    })

    test('generic update still cannot be bypassed: policy-less legacy jobs keep their behaviour', () => {
      const o = open()
      o.store.insert(baseJob({ id: 'l', verifyPolicy: undefined, state: 'interrupted', attempts: 1, publishProof: PROOF }))
      assert.equal(o.store.commitRecheck({ ...recheck(ev('published', 'verified', D1, { jobId: 'l' })), jobId: 'l' }).ok, false)
      assert.equal((o.store.get('l') as JobRecord).state, 'interrupted')
      o.store.close()
    })
  })

  describe(`commitRecheck atomicity under injected faults (${name})`, () => {
    const faults: Array<[string, string, OutcomeKind]> = [
      ['evidence insert', 'CREATE TRIGGER boom BEFORE INSERT ON job_verifications BEGIN SELECT RAISE(ABORT, \'injected\'); END', 'verified'],
      ['attempt close', 'CREATE TRIGGER boom BEFORE UPDATE ON job_attempts BEGIN SELECT RAISE(ABORT, \'injected\'); END', 'verified'],
      ['completion update', 'CREATE TRIGGER boom BEFORE UPDATE OF state ON jobs WHEN NEW.state = \'completed\' BEGIN SELECT RAISE(ABORT, \'injected\'); END', 'verified'],
      ['attempt close (mismatch)', 'CREATE TRIGGER boom BEFORE UPDATE ON job_attempts BEGIN SELECT RAISE(ABORT, \'injected\'); END', 'mismatch'],
      ['failure update', 'CREATE TRIGGER boom BEFORE UPDATE OF state ON jobs WHEN NEW.state = \'failed\' BEGIN SELECT RAISE(ABORT, \'injected\'); END', 'mismatch'],
    ]
    type OutcomeKind = 'verified' | 'mismatch'
    for (const [label, trigger, kind] of faults) {
      test(`a failure at the ${label} rolls back every write, and the store works afterwards`, () => {
        const o = open(); recheckable(o)
        const before = snap(o)
        db(o).exec(trigger)
        assert.throws(() => o.store.commitRecheck(recheck(ev('published', kind))), /injected/)
        assert.equal(snap(o), before, 'no published row, attempt unchanged, job still interrupted with proof and backup')
        db(o).exec('DROP TRIGGER boom')
        assert.equal(o.store.commitRecheck(recheck(ev('published', kind))).ok, true)
        o.store.close()
      })
    }

    test('a lock held by another writer makes the commit throw and changes nothing', { skip: name === 'memory' }, () => {
      const o = open(); recheckable(o)
      const before = snap(o)
      const file = (db(o) as unknown as { location(): string }).location()
      const other = new DatabaseSync(file)
      other.exec('PRAGMA busy_timeout = 0'); db(o).exec('PRAGMA busy_timeout = 0')
      other.exec('BEGIN IMMEDIATE')
      assert.throws(() => o.store.commitRecheck(recheck()), /locked|busy/i)
      other.exec('ROLLBACK'); other.close()
      assert.equal(snap(o), before)
      assert.equal(o.store.commitRecheck(recheck()).ok, true)
      o.store.close()
    })
  })
}

describe('commitRecheck persists across a restart (sqlite)', () => {
  test('completed state, outcome, both evidence rows and the kept backup survive reopen', () => {
    const dir = tmp()
    const a = openJobStore(dir)
    recheckable(a)
    assert.equal(a.store.commitRecheck(recheck()).ok, true)
    a.store.close()
    const b = openJobStore(dir)
    const j = b.store.get('j') as JobRecord
    assert.equal(j.state, 'completed'); assert.equal(j.backupPath, '/d/a.orig')
    assert.equal(b.store.attempts('j')[0].outcome, 'completed-after-recheck')
    assert.deepEqual(b.store.currentVerifications('j').map(x => x.phase), ['staging', 'published'])
    b.store.close()
  })
})
