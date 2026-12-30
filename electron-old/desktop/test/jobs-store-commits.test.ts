import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { completionGate, stagingGate, VERIFICATION_OUTCOMES, VERIFY_POLICIES } from '../src/main/jobs/model.ts'
import type { CompleteCommit, JobRecord, StagingCommit, VerificationInput, VerificationOutcome, VerifyPolicy } from '../src/main/jobs/model.ts'
import { openJobStore } from '../src/main/jobs/store.ts'
import type { OpenedStore } from '../src/main/jobs/store.ts'

const roots: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-commit-'))
  roots.push(d)
  return d
}
after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex')
const D1 = sha('one')
const D2 = sha('two')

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

function baseJob(id: string, extra: Partial<JobRecord> = {}): JobRecord {
  return {
    id, kind: 'pull', origin: 'ui', batchId: null, state: 'queued', deviceTransport: 'adb', deviceConn: 'CONN1', deviceId: 'adb:hw:X', deviceLabel: 'Pixel',
    sourcePath: '/sdcard/a', sourceFp: { size: 5, mtime: 6 }, destPath: '/d/a', destExisted: false, destFp: null, conflict: 'none', tempPath: null,
    publishProof: null, backupPath: 'old', bytesTotal: 0, bytesDone: 0, attempts: 0, failureCode: 'verify-failed', failureMessage: 'x', verify: 'none',
    createdAt: 1, updatedAt: 1, finishedAt: null, ...extra,
  }
}

/** Running attempt 1 the way the runner leaves it. */
function running(o: OpenedStore, policy: VerifyPolicy, extra: Partial<JobRecord> = {}): void {
  o.store.insert(baseJob('j', { verifyPolicy: policy, ...extra }))
  o.store.update('j', { state: 'running', attempts: 1, deviceConn: 'CONN1', tempPath: '/t' })
  o.store.beginAttempt({ jobId: 'j', n: 1, startedAt: 10, deviceConn: 'CONN1', tempPath: '/t' })
}

function ev(phase: 'staging' | 'published', outcome: VerificationOutcome = 'verified', digest: string = D1, extra: Partial<VerificationInput> = {}): VerificationInput {
  const verified = outcome === 'verified'
  return {
    jobId: 'j', attempt: 1, phase, outcome, reason: verified ? null : 'r', digest: verified ? digest : null,
    source: { size: 5, mtimeMs: 6000 }, destination: { size: 5, mtimeMs: 7000 }, deviceConn: 'CONN1', deviceId: 'adb:hw:X', checkedAt: 100, ...extra,
  }
}
const bind = (policy: VerifyPolicy, extra: object = {}) => ({ jobId: 'j', attempt: 1, deviceConn: 'CONN1', deviceId: 'adb:hw:X', policy, ...extra })
function staging(policy: VerifyPolicy, evidence: VerificationInput | null, extra: Partial<StagingCommit> = {}): StagingCommit {
  return { ...bind(policy), evidence, publishProof: '1:2:5:3', bytes: 5, ...extra }
}
function complete(policy: VerifyPolicy, evidence: VerificationInput | null, extra: Partial<CompleteCommit> = {}): CompleteCommit {
  return { ...bind(policy), evidence, verify: 'size', bytes: 5, finishedAt: 500, ...extra }
}
const snap = (o: OpenedStore): string => JSON.stringify([o.store.get('j'), o.store.attempts('j'), o.store.verificationHistory('j')])
function finalizing(o: OpenedStore, policy: VerifyPolicy, stagingEv: VerificationInput | null): void {
  running(o, policy)
  const r = o.store.commitStaging(staging(policy, stagingEv))
  assert.equal(r.ok, true, JSON.stringify(r))
}

// ---------------------------------------------------------------- pure gates

describe('policy gates (pure)', () => {
  const sev = (outcome: VerificationOutcome, digest: string | null = D1) => ({ outcome, digest: outcome === 'verified' ? digest : null })

  test('stagingGate: exhaustive over policy and outcome', () => {
    for (const policy of VERIFY_POLICIES) {
      assert.equal(stagingGate(policy, null), policy === 'off' ? 'ok' : 'policy-gate', `${policy} null`)
      for (const outcome of VERIFICATION_OUTCOMES) {
        const got = stagingGate(policy, ev('staging', outcome))
        const want = policy === 'off' ? 'policy-gate'
          : outcome === 'mismatch' || outcome === 'changed' ? 'blocked-outcome'
          : policy === 'required' && outcome !== 'verified' ? 'policy-gate' : 'ok'
        assert.equal(got, want, `${policy}/${outcome}`)
      }
    }
  })

  test('completionGate: exhaustive over policy and both outcomes', () => {
    for (const policy of VERIFY_POLICIES) {
      for (const a of VERIFICATION_OUTCOMES) {
        for (const b of VERIFICATION_OUTCOMES) {
          const got = completionGate(policy, sev(a), sev(b))
          let want: string
          if (policy === 'off') want = 'policy-gate'
          else if (a === 'mismatch' || a === 'changed' || b === 'mismatch' || b === 'changed') want = 'blocked-outcome'
          else if (policy === 'required' && !(a === 'verified' && b === 'verified')) want = 'policy-gate'
          else want = 'ok'
          assert.equal(got, want, `${policy} ${a}/${b}`)
        }
      }
      assert.equal(completionGate(policy, null, null), policy === 'off' ? 'ok' : 'policy-gate')
      assert.equal(completionGate(policy, sev('verified'), null), policy === 'off' ? 'policy-gate' : 'policy-gate')
      assert.equal(completionGate(policy, null, sev('verified')), 'policy-gate')
    }
    assert.equal(completionGate('best-effort', sev('verified', D1), sev('verified', D2)), 'digest-conflict')
    assert.equal(completionGate('required', sev('verified', D1), sev('verified', D2)), 'digest-conflict')
    assert.equal(completionGate('required', sev('verified', D1), sev('verified', D1)), 'ok')
  })
})

for (const [name, open] of bothStores()) {
  describe(`commitStaging (${name})`, () => {
    test('best-effort verified: state, proof, bytes and evidence land together', () => {
      const o = open()
      running(o, 'best-effort')
      const r = o.store.commitStaging(staging('best-effort', ev('staging')))
      assert.equal(r.ok, true)
      const j = o.store.get('j') as JobRecord
      assert.equal(j.state, 'finalizing')
      assert.equal(j.publishProof, '1:2:5:3')
      assert.equal(j.bytesDone, 5)
      assert.equal(j.bytesTotal, 5)
      assert.equal(j.verify, 'none', 'verify keeps its legacy meaning')
      assert.deepEqual(o.store.currentVerifications('j').map(x => [x.phase, x.outcome, x.digest]), [['staging', 'verified', D1]])
      assert.equal(o.store.attempts('j')[0].endedAt, null, 'attempt stays open until completion')
      o.store.close()
    })

    for (const outcome of ['unavailable', 'failed', 'skipped'] as const) {
      test(`best-effort ${outcome} proceeds with explicit evidence; required refuses it before any change`, () => {
        const a = open()
        running(a, 'best-effort')
        assert.equal(a.store.commitStaging(staging('best-effort', ev('staging', outcome, D1, { source: null, destination: null }))).ok, true)
        assert.equal(a.store.currentVerifications('j')[0].outcome, outcome)
        a.store.close()
        const b = open()
        running(b, 'required')
        const before = snap(b)
        assert.deepEqual(b.store.commitStaging(staging('required', ev('staging', outcome))), { ok: false, reason: 'policy-gate' })
        assert.equal(snap(b), before)
        b.store.close()
      })
    }

    for (const outcome of ['mismatch', 'changed'] as const) {
      test(`${outcome} can never reach finalizing under any policy`, () => {
        for (const policy of ['best-effort', 'required'] as const) {
          const o = open()
          running(o, policy)
          const before = snap(o)
          assert.deepEqual(o.store.commitStaging(staging(policy, ev('staging', outcome))), { ok: false, reason: 'blocked-outcome' })
          assert.equal(snap(o), before)
          assert.equal((o.store.get('j') as JobRecord).state, 'running')
          o.store.close()
        }
      })
    }

    test('required verified proceeds; non-off policy needs evidence; off takes none', () => {
      const a = open()
      running(a, 'required')
      assert.equal(a.store.commitStaging(staging('required', ev('staging'))).ok, true)
      a.store.close()
      for (const policy of ['best-effort', 'required'] as const) {
        const b = open()
        running(b, policy)
        const before = snap(b)
        assert.deepEqual(b.store.commitStaging(staging(policy, null)), { ok: false, reason: 'policy-gate' }, 'no silent downgrade to unchecked')
        assert.equal(snap(b), before)
        b.store.close()
      }
      const c = open()
      running(c, 'off')
      assert.deepEqual(c.store.commitStaging(staging('off', ev('staging'))), { ok: false, reason: 'policy-gate' })
      assert.equal(c.store.commitStaging(staging('off', null)).ok, true)
      assert.equal((c.store.get('j') as JobRecord).state, 'finalizing')
      assert.deepEqual(c.store.verificationHistory('j'), [])
      c.store.close()
    })

    test('evidence that does not belong to this commit is invalid, with no change', () => {
      const o = open()
      running(o, 'best-effort')
      const before = snap(o)
      const bad: Array<[string, VerificationInput]> = [
        ['wrong phase', ev('published')],
        ['other job', ev('staging', 'verified', D1, { jobId: 'k' })],
        ['other attempt', ev('staging', 'verified', D1, { attempt: 2 })],
        ['other connection', ev('staging', 'verified', D1, { deviceConn: 'CONN2' })],
        ['other identity', ev('staging', 'verified', D1, { deviceId: 'adb:hw:Y' })],
        ['null identity', ev('staging', 'verified', D1, { deviceId: null })],
        ['malformed digest', ev('staging', 'verified', D1.toUpperCase())],
        ['verified without fingerprints', ev('staging', 'verified', D1, { source: null })],
      ]
      for (const [label, e] of bad) assert.deepEqual(o.store.commitStaging(staging('best-effort', e)), { ok: false, reason: 'invalid' }, label)
      assert.equal(snap(o), before)
      o.store.close()
    })

    test('malformed commits are invalid', () => {
      const o = open()
      running(o, 'best-effort')
      const before = snap(o)
      const e = ev('staging')
      const bad: unknown[] = [
        null, 'x', {}, staging('best-effort', e, { bytes: -1 }), staging('best-effort', e, { bytes: 1.5 }), staging('best-effort', e, { bytes: 2 ** 53 }),
        staging('best-effort', e, { publishProof: 5 as never }), staging('best-effort', e, { attempt: 0 }), staging('best-effort', e, { attempt: 1.5 }),
        staging('best-effort', e, { deviceConn: '' }), staging('best-effort', e, { deviceId: '' }), staging('best-effort', e, { deviceId: undefined as never }),
        staging('always' as never, e), { ...staging('best-effort', e), jobId: '' },
      ]
      for (const b of bad) assert.deepEqual(o.store.commitStaging(b as StagingCommit), { ok: false, reason: 'invalid' })
      assert.equal(snap(o), before)
      o.store.close()
    })

    test('stale bindings are rejected: attempt, connection, identity (null-safe both ways), closed attempt, unknown job', () => {
      const o = open()
      running(o, 'best-effort')
      const before = snap(o)
      const cases: Array<[string, Partial<StagingCommit>]> = [
        ['attempt 2', { attempt: 2, evidence: ev('staging', 'verified', D1, { attempt: 2 }) }],
        ['connection', { deviceConn: 'CONN2', evidence: ev('staging', 'verified', D1, { deviceConn: 'CONN2' }) }],
        ['identity', { deviceId: 'adb:hw:Y', evidence: ev('staging', 'verified', D1, { deviceId: 'adb:hw:Y' }) }],
        ['null identity vs identified job', { deviceId: null, evidence: ev('staging', 'verified', D1, { deviceId: null }) }],
        ['unknown job', { jobId: 'ghost', evidence: ev('staging', 'verified', D1, { jobId: 'ghost' }) }],
      ]
      for (const [label, extra] of cases) assert.deepEqual(o.store.commitStaging(staging('best-effort', ev('staging'), extra)), { ok: false, reason: 'stale' }, label)
      o.store.endAttempt('j', 1, 'failed', 'io-error', 20)
      assert.deepEqual(o.store.commitStaging(staging('best-effort', ev('staging'))), { ok: false, reason: 'stale' }, 'closed attempt row')
      assert.equal((o.store.get('j') as JobRecord).state, 'running')
      assert.equal(o.store.verificationHistory('j').length, 0)
      void before
      o.store.close()

      const u = open()
      running(u, 'best-effort', { deviceId: null })
      assert.deepEqual(u.store.commitStaging(staging('best-effort', ev('staging', 'verified', D1, { deviceId: 'adb:hw:X' }), { deviceId: 'adb:hw:X' })), { ok: false, reason: 'stale' }, 'identified commit vs unidentified job')
      assert.equal(u.store.commitStaging(staging('best-effort', ev('staging', 'verified', D1, { deviceId: null }), { deviceId: null })).ok, true, 'null matches null')
      u.store.close()
    })

    test('a policy different from the one captured is rejected, in either direction', () => {
      const down = open()
      running(down, 'off')
      assert.deepEqual(down.store.commitStaging(staging('required', ev('staging'))), { ok: false, reason: 'policy-changed' }, 'stored off, attempt captured required')
      assert.equal(down.store.verificationHistory('j').length, 0)
      down.store.close()
      const up = open()
      running(up, 'required')
      assert.deepEqual(up.store.commitStaging(staging('best-effort', ev('staging', 'unavailable'))), { ok: false, reason: 'policy-changed' }, 'stored required, caller claims best-effort')
      up.store.close()
      const mid = open()
      running(mid, 'required')
      mid.store.update('j', { verifyPolicy: 'best-effort' })
      assert.deepEqual(mid.store.commitStaging(staging('required', ev('staging'))), { ok: false, reason: 'policy-changed' }, 'changed mid-attempt')
      mid.store.close()
    })

    test('wrong state is rejected', () => {
      for (const state of ['finalizing', 'completed', 'failed', 'interrupted', 'cancelled', 'queued'] as const) {
        const o = open()
        running(o, 'best-effort')
        o.store.update('j', { state })
        const before = snap(o)
        const r = o.store.commitStaging(staging('best-effort', ev('staging')))
        assert.deepEqual(r, { ok: false, reason: 'bad-state' }, state)
        assert.equal(snap(o), before)
        o.store.close()
      }
    })

    test('an existing staging row makes the commit a duplicate with no change', () => {
      const o = open()
      running(o, 'best-effort')
      assert.equal(o.store.recordVerification(ev('staging', 'unavailable')), 'recorded')
      const before = snap(o)
      assert.deepEqual(o.store.commitStaging(staging('best-effort', ev('staging'))), { ok: false, reason: 'duplicate' })
      assert.equal(snap(o), before)
      o.store.close()
    })

    test('a second commit after success cannot run again', () => {
      const o = open()
      running(o, 'best-effort')
      assert.equal(o.store.commitStaging(staging('best-effort', ev('staging'))).ok, true)
      assert.deepEqual(o.store.commitStaging(staging('best-effort', ev('staging'))), { ok: false, reason: 'bad-state' })
      assert.equal(o.store.verificationHistory('j').length, 1)
      o.store.close()
    })
  })

  describe(`commitComplete (${name})`, () => {
    test('best-effort verified both phases: completes, closes the attempt, clears transient fields except a retained original', () => {
      const o = open()
      finalizing(o, 'best-effort', ev('staging'))
      const r = o.store.commitComplete(complete('best-effort', ev('published')))
      assert.equal(r.ok, true)
      const j = o.store.get('j') as JobRecord
      assert.equal(j.state, 'completed')
      assert.equal(j.verify, 'size', 'legacy meaning: size-matched; never sha256')
      assert.equal(j.finishedAt, 500)
      assert.equal(j.publishProof, null)
      assert.equal(j.backupPath, 'old', 'a policy job keeps its retained original named until the runner confirms the release')
      assert.equal(j.failureCode, null)
      assert.equal(j.failureMessage, null)
      assert.equal(j.bytesDone, 5)
      const a = o.store.attempts('j')[0]
      assert.equal(a.outcome, 'completed')
      assert.equal(a.endedAt, 500)
      assert.deepEqual(o.store.currentVerifications('j').map(x => x.phase), ['staging', 'published'])
      o.store.close()
    })

    test('required completes only with verified staging and verified published carrying one digest', () => {
      const o = open()
      finalizing(o, 'required', ev('staging'))
      assert.equal(o.store.commitComplete(complete('required', ev('published'))).ok, true)
      o.store.close()
    })

    test('required never completes from missing or staging-only proof', () => {
      const o = open()
      finalizing(o, 'required', ev('staging'))
      const before = snap(o)
      assert.deepEqual(o.store.commitComplete(complete('required', null)), { ok: false, reason: 'policy-gate' })
      assert.equal(snap(o), before)
      assert.equal((o.store.get('j') as JobRecord).state, 'finalizing')
      o.store.close()
    })

    test('required refuses unavailable/failed/skipped published evidence and staging that was not verified', () => {
      for (const outcome of ['unavailable', 'failed', 'skipped'] as const) {
        const o = open()
        finalizing(o, 'required', ev('staging'))
        const before = snap(o)
        assert.deepEqual(o.store.commitComplete(complete('required', ev('published', outcome))), { ok: false, reason: 'policy-gate' }, outcome)
        assert.equal(snap(o), before)
        o.store.close()
      }
      // A non-verified staging row can only exist if written outside commitStaging (recordVerification); completion still refuses.
      const p = open()
      running(p, 'required')
      assert.equal(p.store.recordVerification(ev('staging', 'unavailable')), 'recorded')
      p.store.update('j', { state: 'finalizing' })
      assert.deepEqual(p.store.commitComplete(complete('required', ev('published'))), { ok: false, reason: 'policy-gate' })
      assert.equal((p.store.get('j') as JobRecord).state, 'finalizing')
      p.store.close()
    })

    for (const outcome of ['unavailable', 'failed', 'skipped'] as const) {
      test(`best-effort may complete size-only on published ${outcome}, with the evidence stored`, () => {
        const o = open()
        finalizing(o, 'best-effort', ev('staging'))
        assert.equal(o.store.commitComplete(complete('best-effort', ev('published', outcome, D1, { source: null, destination: null }))).ok, true)
        const j = o.store.get('j') as JobRecord
        assert.equal(j.state, 'completed')
        assert.equal(j.verify, 'size')
        assert.equal(o.store.currentVerifications('j').find(x => x.phase === 'published')?.outcome, outcome)
        o.store.close()
      })
    }

    test('best-effort may complete size-only when staging was unavailable', () => {
      const o = open()
      finalizing(o, 'best-effort', ev('staging', 'unavailable'))
      assert.equal(o.store.commitComplete(complete('best-effort', ev('published', 'skipped'))).ok, true)
      o.store.close()
    })

    for (const policy of ['best-effort', 'required'] as const) {
      test(`${policy}: mismatch or changed (published or staging) cannot complete`, () => {
        for (const bad of ['mismatch', 'changed'] as const) {
          const o = open()
          finalizing(o, policy, ev('staging'))
          const before = snap(o)
          assert.deepEqual(o.store.commitComplete(complete(policy, ev('published', bad))), { ok: false, reason: 'blocked-outcome' }, `published ${bad}`)
          assert.equal(snap(o), before)
          o.store.close()
          const p = open()
          running(p, policy)
          assert.equal(p.store.recordVerification(ev('staging', bad)), 'recorded')
          p.store.update('j', { state: 'finalizing' })
          assert.deepEqual(p.store.commitComplete(complete(policy, ev('published'))), { ok: false, reason: 'blocked-outcome' }, `staging ${bad}`)
          p.store.close()
        }
      })

      test(`${policy}: two different verified digests conflict`, () => {
        const o = open()
        finalizing(o, policy, ev('staging', 'verified', D1))
        const before = snap(o)
        assert.deepEqual(o.store.commitComplete(complete(policy, ev('published', 'verified', D2))), { ok: false, reason: 'digest-conflict' })
        assert.equal(snap(o), before)
        o.store.close()
      })

      test(`${policy}: a missing staging row or missing published evidence is a policy gate`, () => {
        const a = open()
        running(a, policy)
        a.store.update('j', { state: 'finalizing' })
        assert.deepEqual(a.store.commitComplete(complete(policy, ev('published'))), { ok: false, reason: 'policy-gate' }, 'no staging row')
        a.store.close()
        const b = open()
        finalizing(b, policy, ev('staging'))
        assert.deepEqual(b.store.commitComplete(complete(policy, null)), { ok: false, reason: 'policy-gate' }, 'no published evidence')
        b.store.close()
      })
    }

    test('published evidence recorded earlier can be used with a null commit evidence; a second one is a duplicate', () => {
      const o = open()
      finalizing(o, 'best-effort', ev('staging'))
      assert.equal(o.store.recordVerification(ev('published')), 'recorded')
      const dup = snap(o)
      assert.deepEqual(o.store.commitComplete(complete('best-effort', ev('published'))), { ok: false, reason: 'duplicate' })
      assert.equal(snap(o), dup)
      assert.equal(o.store.commitComplete(complete('best-effort', null)).ok, true)
      o.store.close()
    })

    test('policy off completes with no evidence and refuses evidence', () => {
      const o = open()
      finalizing(o, 'off', null)
      assert.deepEqual(o.store.commitComplete(complete('off', ev('published'))), { ok: false, reason: 'policy-gate' })
      assert.equal(o.store.commitComplete(complete('off', null, { verify: 'none' })).ok, true)
      const j = o.store.get('j') as JobRecord
      assert.equal(j.state, 'completed')
      assert.equal(j.verify, 'none')
      assert.deepEqual(o.store.verificationHistory('j'), [])
      o.store.close()
    })

    test('stale, policy-changed, wrong-state and invalid commits change nothing', () => {
      const o = open()
      finalizing(o, 'required', ev('staging'))
      const before = snap(o)
      const cases: Array<[string, CompleteCommit, string]> = [
        ['attempt', complete('required', ev('published', 'verified', D1, { attempt: 2 }), { attempt: 2 }), 'stale'],
        ['connection', complete('required', ev('published', 'verified', D1, { deviceConn: 'C2' }), { deviceConn: 'C2' }), 'stale'],
        ['identity', complete('required', ev('published', 'verified', D1, { deviceId: null }), { deviceId: null }), 'stale'],
        ['unknown job', complete('required', ev('published', 'verified', D1, { jobId: 'k' }), { jobId: 'k' }), 'stale'],
        ['policy downgrade claim', complete('best-effort', ev('published', 'unavailable')), 'policy-changed'],
        ['policy off claim', complete('off', null), 'policy-changed'],
        ['wrong phase', complete('required', ev('staging')), 'invalid'],
        ['verify sha256', complete('required', ev('published'), { verify: 'sha256' as never }), 'invalid'],
        ['negative bytes', complete('required', ev('published'), { bytes: -1 }), 'invalid'],
        ['NaN finishedAt', complete('required', ev('published'), { finishedAt: NaN }), 'invalid'],
        ['unknown policy', complete('x' as never, ev('published')), 'invalid'],
      ]
      for (const [label, c, reason] of cases) assert.deepEqual(o.store.commitComplete(c), { ok: false, reason }, label)
      assert.equal(snap(o), before)
      o.store.close()
      for (const state of ['running', 'queued', 'failed', 'interrupted', 'cancelled', 'completed'] as const) {
        const p = open()
        finalizing(p, 'best-effort', ev('staging'))
        p.store.update('j', { state })
        const b = snap(p)
        assert.deepEqual(p.store.commitComplete(complete('best-effort', ev('published'))), { ok: false, reason: 'bad-state' }, state)
        assert.equal(snap(p), b)
        p.store.close()
      }
    })

    test('a closed attempt row is stale; a completed job cannot be completed twice', () => {
      const o = open()
      finalizing(o, 'best-effort', ev('staging'))
      o.store.endAttempt('j', 1, 'failed', 'io-error', 20)
      assert.deepEqual(o.store.commitComplete(complete('best-effort', ev('published'))), { ok: false, reason: 'stale' })
      o.store.close()
      const p = open()
      finalizing(p, 'best-effort', ev('staging'))
      assert.equal(p.store.commitComplete(complete('best-effort', ev('published'))).ok, true)
      assert.equal(p.store.commitComplete(complete('best-effort', ev('published'))).ok, false)
      assert.equal(p.store.recordVerification(ev('published', 'verified', D1, { phase: 'published' })), 'stale')
      p.store.close()
    })

    test('gates read only the current attempt: a prior attempt\'s published row never counts', () => {
      const o = open()
      running(o, 'required')
      assert.equal(o.store.commitStaging(staging('required', ev('staging', 'verified', D1))).ok, true)
      assert.equal(o.store.recordVerification(ev('published', 'verified', D1)), 'recorded')
      // Attempt 1 dies after publishing; the job restarts as attempt 2.
      o.store.endAttempt('j', 1, 'interrupted', 'device-disconnected', 20)
      o.store.update('j', { state: 'interrupted' })
      o.store.update('j', { state: 'queued' })
      o.store.update('j', { state: 'running', attempts: 2, deviceConn: 'CONN1' })
      o.store.beginAttempt({ jobId: 'j', n: 2, startedAt: 30, deviceConn: 'CONN1', tempPath: '/t2' })
      const two = (phase: 'staging' | 'published', digest: string) => ev(phase, 'verified', digest, { attempt: 2 })
      assert.equal(o.store.commitStaging(staging('required', two('staging', D2), { attempt: 2 })).ok, true)
      const before = snap(o)
      assert.deepEqual(o.store.commitComplete(complete('required', null, { attempt: 2 })), { ok: false, reason: 'policy-gate' }, 'attempt 1 published row is invisible')
      assert.equal(snap(o), before)
      assert.deepEqual(o.store.commitComplete(complete('required', two('published', D1), { attempt: 2 })), { ok: false, reason: 'digest-conflict' }, 'attempt 1 digest does not carry over')
      assert.equal(o.store.commitComplete(complete('required', two('published', D2), { attempt: 2 })).ok, true)
      o.store.close()
    })

    test('legacy defaults untouched: store.update still completes a policy-less job as before', () => {
      const o = open()
      o.store.insert(baseJob('j'))
      o.store.update('j', { state: 'running', attempts: 1 })
      o.store.update('j', { state: 'finalizing' })
      o.store.update('j', { state: 'completed', verify: 'size' })
      const j = o.store.get('j') as JobRecord
      assert.equal(j.state, 'completed')
      assert.equal('verifyPolicy' in j, false)
      o.store.close()
    })
  })

  describe(`atomicity under injected faults (${name})`, () => {
    const db = (o: OpenedStore): DatabaseSync => (o.store as unknown as { db: DatabaseSync }).db

    test('commitStaging: a failure while updating the job rolls back the evidence too', () => {
      const o = open()
      running(o, 'best-effort')
      const before = snap(o)
      db(o).exec(`CREATE TRIGGER boom BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'finalizing' BEGIN SELECT RAISE(ABORT, 'injected'); END`)
      assert.throws(() => o.store.commitStaging(staging('best-effort', ev('staging'))), /injected/)
      assert.equal(snap(o), before, 'no evidence row, state unchanged')
      db(o).exec('DROP TRIGGER boom')
      assert.equal(o.store.commitStaging(staging('best-effort', ev('staging'))).ok, true, 'store is usable afterwards')
      o.store.close()
    })

    test('a lock held by another writer makes the commit throw (not reject) and changes nothing', { skip: name === 'memory' }, () => {
      const o = open()
      running(o, 'best-effort')
      const before = snap(o)
      const file = (db(o) as unknown as { location(): string }).location()
      const other = new DatabaseSync(file)
      other.exec('PRAGMA busy_timeout = 0')
      db(o).exec('PRAGMA busy_timeout = 0')
      other.exec('BEGIN IMMEDIATE')
      assert.throws(() => o.store.commitStaging(staging('best-effort', ev('staging'))), /locked|busy/i)
      other.exec('ROLLBACK')
      other.close()
      assert.equal(snap(o), before)
      assert.equal(o.store.commitStaging(staging('best-effort', ev('staging'))).ok, true, 'usable after the lock is gone')
      o.store.close()
    })

    test('commitStaging: a failure while inserting the evidence leaves the job running', () => {
      const o = open()
      running(o, 'best-effort')
      const before = snap(o)
      db(o).exec(`CREATE TRIGGER boom BEFORE INSERT ON job_verifications BEGIN SELECT RAISE(ABORT, 'injected'); END`)
      assert.throws(() => o.store.commitStaging(staging('best-effort', ev('staging'))), /injected/)
      assert.equal(snap(o), before)
      o.store.close()
    })

    test('commitComplete: a failure at the attempt close rolls back the evidence insert', () => {
      const o = open()
      finalizing(o, 'required', ev('staging'))
      const before = snap(o)
      db(o).exec(`CREATE TRIGGER boom BEFORE UPDATE ON job_attempts BEGIN SELECT RAISE(ABORT, 'injected'); END`)
      assert.throws(() => o.store.commitComplete(complete('required', ev('published'))), /injected/)
      assert.equal(snap(o), before, 'published evidence not stored, attempt still open, job still finalizing')
      db(o).exec('DROP TRIGGER boom')
      assert.equal(o.store.commitComplete(complete('required', ev('published'))).ok, true)
      o.store.close()
    })

    test('commitComplete: a failure at the final job update rolls back evidence and the attempt close', () => {
      const o = open()
      finalizing(o, 'best-effort', ev('staging'))
      const before = snap(o)
      db(o).exec(`CREATE TRIGGER boom BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'injected'); END`)
      assert.throws(() => o.store.commitComplete(complete('best-effort', ev('published'))), /injected/)
      assert.equal(snap(o), before)
      assert.equal(o.store.attempts('j')[0].endedAt, null)
      o.store.close()
    })
  })
}

describe('commits persist across a restart (sqlite)', () => {
  test('completed state, closed attempt and both evidence rows survive reopen', () => {
    const dir = tmp()
    const a = openJobStore(dir)
    running(a, 'required')
    assert.equal(a.store.commitStaging(staging('required', ev('staging'))).ok, true)
    assert.equal(a.store.commitComplete(complete('required', ev('published'))).ok, true)
    a.store.close()
    const b = openJobStore(dir)
    assert.equal((b.store.get('j') as JobRecord).state, 'completed')
    assert.equal(b.store.attempts('j')[0].outcome, 'completed')
    assert.deepEqual(b.store.currentVerifications('j').map(x => x.phase), ['staging', 'published'])
    b.store.close()
  })
})
