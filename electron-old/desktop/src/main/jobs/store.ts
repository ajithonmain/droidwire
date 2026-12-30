import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { JobsStatus } from '@droidwire/shared'
import { canTransition, completionGate, failureText, normalizeVerificationInput, policyOf, stagingGate } from './model.ts'
import type { CommitResult, CompleteCommit, Fingerprint, JobRecord, RecheckCommit, RecordVerificationResult, StagingCommit, VerificationInput, VerificationRow, VerifyPolicy } from './model.ts'

// Durable job storage. SQLite through node:sqlite (built into Electron's Node,
// so there is no native addon to package). Everything outside this file talks
// to the JobStore interface; if node:sqlite ever changes incompatibly this is
// the only file to touch.

export interface AttemptRecord {
  jobId: string
  n: number
  startedAt: number
  endedAt: number | null
  outcome: string | null
  failureCode: string | null
  deviceConn: string
  tempPath: string | null
}

export interface JobStore {
  insert(rec: JobRecord): void
  get(id: string): JobRecord | null
  /** Shallow-merge `patch` into the row and bump updatedAt. */
  update(id: string, patch: Partial<JobRecord>): JobRecord
  list(): JobRecord[]
  /** Remove a job. A no-op for a row that holds a retained original (backupPath): that row is the only record of where it is. */
  delete(id: string): void
  beginAttempt(a: Omit<AttemptRecord, 'endedAt' | 'outcome' | 'failureCode'>): void
  endAttempt(jobId: string, n: number, outcome: string, failureCode: string | null, endedAt: number): void
  attempts(jobId: string): AttemptRecord[]
  /**
   * Internal F01 evidence writer. Accepts a result only for the job's current attempt while it is running or
   * finalizing, with the exact captured connection and (null-safe) device identity, an attempt that is still open, a
   * policy other than 'off', and no existing row for the same (job, attempt, phase). Never replaces, never throws on a
   * rejected result; the outcome says why nothing was written.
   */
  recordVerification(input: VerificationInput): RecordVerificationResult
  /**
   * Atomic running -> finalizing. In one transaction: validates the attempt binding (current attempt, open attempt row,
   * exact connection and null-safe identity, captured policy), applies the staging policy gate, stores the staging
   * evidence and writes state, publish proof and bytes. Any rejection or failure leaves the job and evidence untouched.
   * Not used by the runner yet.
   */
  commitStaging(commit: StagingCommit): CommitResult
  /**
   * Atomic finalizing -> completed. In one transaction: the same binding checks, the published evidence insert (when
   * given), the completion policy gate over the final staging and published rows (required needs both verified with
   * one digest; mismatch and changed never complete), the attempt close and the completed state. Not used by the
   * runner yet.
   */
  commitComplete(commit: CompleteCommit): CommitResult
  /**
   * Recheck v1: the one narrow path out of `interrupted` that does not go through the generic transition table. Applies
   * only to a required, interrupted, individual ADB pull whose current attempt is closed, with verified staging evidence,
   * no published row and a stored publish proof equal to the commit's token. The staging digest is re-read here; the
   * caller's digest is only compared with it. In one transaction: verified -> published evidence, attempt outcome
   * `completed-after-recheck` (the recorded interruption time stays), job completed (verify 'size', proof cleared, backupPath kept); mismatch or changed ->
   * published evidence, attempt outcome `failed-after-recheck`, job failed with checksum-mismatch, proof and backupPath
   * kept. Any other outcome, and every rejection, writes nothing. Disk verification stays the runner's job. Not used by
   * the runner yet.
   */
  commitRecheck(commit: RecheckCommit): CommitResult
  /**
   * Evidence for the job's current attempt only. Empty while the job is queued (a requeue hides it immediately, before
   * attempts is incremented), empty for an unknown job. Rows of earlier attempts are never returned here.
   */
  currentVerifications(jobId: string): VerificationRow[]
  /** Every stored row for a job, oldest attempt first. Internal audit use; never for the summary. */
  verificationHistory(jobId: string): VerificationRow[]
  /** Delete jobs past retention. Rows holding a retained original (backupPath) are never pruned. Returns how many rows went. */
  prune(now: number): number
  close(): void
}

export const SCHEMA_VERSION = 3
export const COMPLETED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const COMPLETED_MAX = 500
export const UNFINISHED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** Ordered migrations. Entry i upgrades user_version i to i+1; each runs in one transaction. */
export const MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [
  db => {
    db.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'ui',
        batch_id TEXT,
        state TEXT NOT NULL,
        device_transport TEXT NOT NULL,
        device_conn TEXT NOT NULL,
        device_id TEXT,
        device_label TEXT NOT NULL DEFAULT '',
        source_path TEXT NOT NULL,
        source_size INTEGER, source_mtime INTEGER,
        dest_path TEXT NOT NULL,
        dest_existed INTEGER NOT NULL DEFAULT 0,
        dest_size INTEGER, dest_mtime INTEGER,
        conflict TEXT NOT NULL DEFAULT 'none',
        temp_path TEXT,
        bytes_total INTEGER NOT NULL DEFAULT 0,
        bytes_done INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        failure_code TEXT,
        failure_message TEXT,
        verify TEXT NOT NULL DEFAULT 'none',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        meta TEXT
      );
      CREATE INDEX jobs_state ON jobs(state);
      CREATE TABLE job_attempts (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT,
        failure_code TEXT,
        device_conn TEXT NOT NULL,
        temp_path TEXT,
        PRIMARY KEY (job_id, n)
      );
    `)
  },
  // v2: proof that a published file is the one this job wrote, and where an approved original waits during a replace
  db => {
    db.exec('ALTER TABLE jobs ADD COLUMN publish_proof TEXT; ALTER TABLE jobs ADD COLUMN backup_path TEXT;')
  },
  // v3 (F01): per-job checksum policy and attempt-bound evidence. Additive: no row is rewritten, existing jobs read as
  // 'off' with no evidence, and `verify` keeps its none|size meaning.
  db => {
    db.exec(`
      ALTER TABLE jobs ADD COLUMN verify_policy TEXT NOT NULL DEFAULT 'off' CHECK (verify_policy IN ('off','best-effort','required'));
      CREATE TABLE job_verifications (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL CHECK (attempt >= 1),
        phase TEXT NOT NULL CHECK (phase IN ('staging','published')),
        algorithm TEXT NOT NULL CHECK (algorithm = 'sha256'),
        outcome TEXT NOT NULL CHECK (outcome IN ('verified','mismatch','changed','unavailable','failed','skipped')),
        reason TEXT CHECK (reason IS NULL OR length(reason) <= 200),
        digest TEXT CHECK (digest IS NULL OR (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*')),
        src_size INTEGER CHECK (src_size IS NULL OR src_size >= 0),
        src_mtime_ms INTEGER,
        dst_size INTEGER CHECK (dst_size IS NULL OR dst_size >= 0),
        dst_mtime_ms INTEGER,
        device_id TEXT CHECK (device_id IS NULL OR length(device_id) > 0),
        device_conn TEXT NOT NULL CHECK (length(device_conn) > 0),
        checked_at INTEGER NOT NULL CHECK (checked_at >= 0),
        PRIMARY KEY (job_id, attempt, phase),
        CHECK ((outcome = 'verified') = (digest IS NOT NULL)),
        CHECK ((src_size IS NULL) = (src_mtime_ms IS NULL)),
        CHECK ((dst_size IS NULL) = (dst_mtime_ms IS NULL)),
        CHECK (outcome <> 'verified' OR (src_size IS NOT NULL AND dst_size IS NOT NULL))
      );
    `)
  },
]

type Row = Record<string, string | number | bigint | null | Uint8Array>

const num = (v: unknown): number => Number(v)
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const fp = (size: unknown, mtime: unknown): Fingerprint | null =>
  size === null || size === undefined ? null : { size: Number(size), mtime: Number(mtime ?? 0) }

function fromRow(r: Row): JobRecord {
  return {
    id: String(r.id),
    kind: String(r.kind) as JobRecord['kind'],
    origin: String(r.origin),
    batchId: r.batch_id === null ? null : String(r.batch_id),
    state: String(r.state) as JobRecord['state'],
    deviceTransport: String(r.device_transport) as JobRecord['deviceTransport'],
    deviceConn: String(r.device_conn),
    deviceId: r.device_id === null ? null : String(r.device_id),
    deviceLabel: String(r.device_label),
    sourcePath: String(r.source_path),
    sourceFp: fp(r.source_size, r.source_mtime),
    destPath: String(r.dest_path),
    destExisted: num(r.dest_existed) === 1,
    destFp: fp(r.dest_size, r.dest_mtime),
    conflict: String(r.conflict) as JobRecord['conflict'],
    tempPath: r.temp_path === null ? null : String(r.temp_path),
    publishProof: r.publish_proof === null || r.publish_proof === undefined ? null : String(r.publish_proof),
    backupPath: r.backup_path === null || r.backup_path === undefined ? null : String(r.backup_path),
    bytesTotal: num(r.bytes_total),
    bytesDone: num(r.bytes_done),
    attempts: num(r.attempts),
    failureCode: r.failure_code === null ? null : (String(r.failure_code) as JobRecord['failureCode']),
    failureMessage: r.failure_message === null ? null : String(r.failure_message),
    verify: String(r.verify) as JobRecord['verify'],
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    finishedAt: numOrNull(r.finished_at),
    // Sparse on purpose: 'off' (every legacy row) reads back with the field absent so existing record literals and
    // comparisons keep their shape. Use policyOf() for the effective value.
    ...(r.verify_policy !== null && r.verify_policy !== undefined && r.verify_policy !== 'off'
      ? { verifyPolicy: String(r.verify_policy) as VerifyPolicy }
      : {}),
  }
}

function toParams(j: JobRecord): Record<string, string | number | null> {
  return {
    id: j.id, kind: j.kind, origin: j.origin, batch_id: j.batchId, state: j.state,
    device_transport: j.deviceTransport, device_conn: j.deviceConn, device_id: j.deviceId, device_label: j.deviceLabel,
    source_path: j.sourcePath, source_size: j.sourceFp?.size ?? null, source_mtime: j.sourceFp?.mtime ?? null,
    dest_path: j.destPath, dest_existed: j.destExisted ? 1 : 0, dest_size: j.destFp?.size ?? null, dest_mtime: j.destFp?.mtime ?? null,
    conflict: j.conflict, temp_path: j.tempPath, publish_proof: j.publishProof, backup_path: j.backupPath, bytes_total: j.bytesTotal, bytes_done: j.bytesDone, attempts: j.attempts,
    failure_code: j.failureCode, failure_message: j.failureMessage, verify: j.verify, verify_policy: j.verifyPolicy ?? 'off',
    created_at: j.createdAt, updated_at: j.updatedAt, finished_at: j.finishedAt,
  }
}

const COLUMNS = Object.keys(toParams({
  id: '', kind: 'pull', origin: '', batchId: null, state: 'queued', deviceTransport: 'adb', deviceConn: '', deviceId: null, deviceLabel: '',
  sourcePath: '', sourceFp: null, destPath: '', destExisted: false, destFp: null, conflict: 'none', tempPath: null, publishProof: null, backupPath: null, bytesTotal: 0,
  bytesDone: 0, attempts: 0, failureCode: null, failureMessage: null, verify: 'none', verifyPolicy: 'off', createdAt: 0, updatedAt: 0, finishedAt: null,
}))

export class SqliteJobStore implements JobStore {
  readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  insert(rec: JobRecord): void {
    this.db.prepare(`INSERT INTO jobs (${COLUMNS.join(',')}) VALUES (${COLUMNS.map(c => `:${c}`).join(',')})`).run(toParams(rec))
  }

  get(id: string): JobRecord | null {
    const r = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Row | undefined
    return r ? fromRow(r) : null
  }

  update(id: string, patch: Partial<JobRecord>): JobRecord {
    const current = this.get(id)
    if (!current) throw new Error(`Unknown job ${id}`)
    const next: JobRecord = { ...current, ...patch, updatedAt: patch.updatedAt ?? Date.now() }
    // An explicit undefined must not silently turn a policy off (only an explicit 'off' does).
    if (patch.verifyPolicy === undefined) {
      if (current.verifyPolicy === undefined) delete next.verifyPolicy
      else next.verifyPolicy = current.verifyPolicy
    }
    const params = toParams(next)
    const sets = COLUMNS.filter(c => c !== 'id').map(c => `${c} = :${c}`).join(', ')
    this.db.prepare(`UPDATE jobs SET ${sets} WHERE id = :id`).run(params)
    return next
  }

  list(): JobRecord[] {
    return (this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC, id').all() as Row[]).map(fromRow)
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM jobs WHERE id = ? AND backup_path IS NULL').run(id)
  }

  beginAttempt(a: Omit<AttemptRecord, 'endedAt' | 'outcome' | 'failureCode'>): void {
    this.db.prepare('INSERT INTO job_attempts (job_id, n, started_at, device_conn, temp_path) VALUES (?, ?, ?, ?, ?)')
      .run(a.jobId, a.n, a.startedAt, a.deviceConn, a.tempPath)
  }

  endAttempt(jobId: string, n: number, outcome: string, failureCode: string | null, endedAt: number): void {
    this.db.prepare('UPDATE job_attempts SET ended_at = ?, outcome = ?, failure_code = ? WHERE job_id = ? AND n = ?')
      .run(endedAt, outcome, failureCode, jobId, n)
  }

  attempts(jobId: string): AttemptRecord[] {
    return (this.db.prepare('SELECT * FROM job_attempts WHERE job_id = ? ORDER BY n').all(jobId) as Row[]).map(r => ({
      jobId: String(r.job_id), n: num(r.n), startedAt: num(r.started_at), endedAt: numOrNull(r.ended_at),
      outcome: r.outcome === null ? null : String(r.outcome), failureCode: r.failure_code === null ? null : String(r.failure_code),
      deviceConn: String(r.device_conn), tempPath: r.temp_path === null ? null : String(r.temp_path),
    }))
  }

  recordVerification(input: VerificationInput): RecordVerificationResult {
    const v = normalizeVerificationInput(input)
    if (v === null) return 'invalid'
    const params = {
      job_id: v.jobId, attempt: v.attempt, phase: v.phase, outcome: v.outcome, reason: v.reason, digest: v.digest,
      src_size: v.source?.size ?? null, src_mtime_ms: v.source?.mtimeMs ?? null,
      dst_size: v.destination?.size ?? null, dst_mtime_ms: v.destination?.mtimeMs ?? null,
      device_id: v.deviceId, device_conn: v.deviceConn, checked_at: v.checkedAt,
    }
    // One statement: the guard and the insert cannot be separated by another write. `IS` is null-safe equality, so a
    // null captured identity matches only a null stored identity and a non-null one only the same value.
    const changes = this.db.prepare(`
      INSERT INTO job_verifications (job_id, attempt, phase, algorithm, outcome, reason, digest, src_size, src_mtime_ms,
                                     dst_size, dst_mtime_ms, device_id, device_conn, checked_at)
      SELECT :job_id, :attempt, :phase, 'sha256', :outcome, :reason, :digest, :src_size, :src_mtime_ms,
             :dst_size, :dst_mtime_ms, :device_id, :device_conn, :checked_at
      WHERE EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.id = :job_id AND j.attempts = :attempt AND j.state IN ('running','finalizing')
                AND j.device_conn = :device_conn AND j.device_id IS :device_id AND j.verify_policy <> 'off')
        AND EXISTS (
              SELECT 1 FROM job_attempts a
              WHERE a.job_id = :job_id AND a.n = :attempt AND a.ended_at IS NULL AND a.device_conn = :device_conn)
        AND NOT EXISTS (
              SELECT 1 FROM job_verifications x WHERE x.job_id = :job_id AND x.attempt = :attempt AND x.phase = :phase)
    `).run(params).changes
    if (Number(changes) === 1) return 'recorded'
    // Nothing was written; say why (informational, evaluated after the fact).
    const job = this.db.prepare('SELECT state, attempts, device_conn, device_id, verify_policy FROM jobs WHERE id = ?').get(v.jobId) as Row | undefined
    const open = this.db.prepare('SELECT 1 AS ok FROM job_attempts WHERE job_id = ? AND n = ? AND ended_at IS NULL AND device_conn = ?').get(v.jobId, v.attempt, v.deviceConn)
    const live = job !== undefined && (job.state === 'running' || job.state === 'finalizing') && num(job.attempts) === v.attempt &&
      job.device_conn === v.deviceConn && job.device_id === v.deviceId && open !== undefined
    if (!live) return 'stale'
    if (job.verify_policy === 'off') return 'policy-off'
    return 'duplicate'
  }

  // --- atomic commits -------------------------------------------------------------------------

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* nothing open */ }
      throw err
    }
  }

  /** The binding checks shared by both commits. Returns the job row, or a rejection. */
  private bindAttempt(b: StagingCommit | CompleteCommit, expectState: 'running' | 'finalizing'): JobRecord | Extract<CommitResult, { ok: false }> {
    const reject = (reason: Extract<CommitResult, { ok: false }>['reason']) => ({ ok: false as const, reason })
    const job = this.get(b.jobId)
    if (job === null || job.attempts !== b.attempt || job.deviceConn !== b.deviceConn || job.deviceId !== b.deviceId) return reject('stale')
    const open = this.db.prepare('SELECT 1 AS ok FROM job_attempts WHERE job_id = ? AND n = ? AND ended_at IS NULL AND device_conn = ?').get(b.jobId, b.attempt, b.deviceConn)
    if (open === undefined) return reject('stale')
    if ((job.verifyPolicy ?? 'off') !== b.policy) return reject('policy-changed')
    if (job.state !== expectState) return reject('bad-state')
    return job
  }

  /** Validates evidence against the commit it travels with. */
  private evidenceFor(b: StagingCommit | CompleteCommit, phase: 'staging' | 'published'): VerificationInput | null | 'invalid' {
    if (b.evidence === null) return null
    const v = normalizeVerificationInput(b.evidence)
    if (v === null || v.jobId !== b.jobId || v.attempt !== b.attempt || v.phase !== phase || v.deviceConn !== b.deviceConn || v.deviceId !== b.deviceId) return 'invalid'
    return v
  }

  private insertEvidence(v: VerificationInput): void {
    this.db.prepare(`
      INSERT INTO job_verifications (job_id, attempt, phase, algorithm, outcome, reason, digest, src_size, src_mtime_ms,
                                     dst_size, dst_mtime_ms, device_id, device_conn, checked_at)
      VALUES (:job_id, :attempt, :phase, 'sha256', :outcome, :reason, :digest, :src_size, :src_mtime_ms,
              :dst_size, :dst_mtime_ms, :device_id, :device_conn, :checked_at)`).run({
      job_id: v.jobId, attempt: v.attempt, phase: v.phase, outcome: v.outcome, reason: v.reason, digest: v.digest,
      src_size: v.source?.size ?? null, src_mtime_ms: v.source?.mtimeMs ?? null,
      dst_size: v.destination?.size ?? null, dst_mtime_ms: v.destination?.mtimeMs ?? null,
      device_id: v.deviceId, device_conn: v.deviceConn, checked_at: v.checkedAt,
    })
  }

  private evidenceRow(jobId: string, attempt: number, phase: 'staging' | 'published'): VerificationRow | null {
    return this.verificationRows('SELECT * FROM job_verifications WHERE job_id = ? AND attempt = ? AND phase = ?', jobId, attempt, phase)[0] ?? null
  }

  commitStaging(commit: StagingCommit): CommitResult {
    const c = commit as Partial<StagingCommit> | null
    if (typeof c !== 'object' || c === null || typeof c.jobId !== 'string' || c.jobId === '' || typeof c.attempt !== 'number' || !Number.isSafeInteger(c.attempt) || c.attempt < 1 ||
        typeof c.deviceConn !== 'string' || c.deviceConn === '' || (c.deviceId !== null && (typeof c.deviceId !== 'string' || c.deviceId === '')) ||
        !(['off', 'best-effort', 'required'] as const).includes(c.policy as VerifyPolicy) ||
        (c.publishProof !== null && typeof c.publishProof !== 'string') ||
        typeof c.bytes !== 'number' || !Number.isSafeInteger(c.bytes) || c.bytes < 0) return { ok: false, reason: 'invalid' }
    return this.tx((): CommitResult => {
      const job = this.bindAttempt(commit, 'running')
      if (!('id' in job)) return job
      if (!canTransition(job.state, 'finalizing')) return { ok: false, reason: 'bad-state' }
      const ev = this.evidenceFor(commit, 'staging')
      if (ev === 'invalid') return { ok: false, reason: 'invalid' }
      const gate = stagingGate(commit.policy, ev)
      if (gate !== 'ok') return { ok: false, reason: gate }
      if (ev !== null) {
        if (this.evidenceRow(commit.jobId, commit.attempt, 'staging') !== null) return { ok: false, reason: 'duplicate' }
        this.insertEvidence(ev)
      }
      const next = this.update(commit.jobId, { state: 'finalizing', publishProof: commit.publishProof, bytesDone: commit.bytes, bytesTotal: commit.bytes })
      return { ok: true, job: next }
    })
  }

  commitComplete(commit: CompleteCommit): CommitResult {
    const c = commit as Partial<CompleteCommit> | null
    if (typeof c !== 'object' || c === null || typeof c.jobId !== 'string' || c.jobId === '' || typeof c.attempt !== 'number' || !Number.isSafeInteger(c.attempt) || c.attempt < 1 ||
        typeof c.deviceConn !== 'string' || c.deviceConn === '' || (c.deviceId !== null && (typeof c.deviceId !== 'string' || c.deviceId === '')) ||
        !(['off', 'best-effort', 'required'] as const).includes(c.policy as VerifyPolicy) ||
        (c.verify !== 'none' && c.verify !== 'size') ||
        typeof c.bytes !== 'number' || !Number.isSafeInteger(c.bytes) || c.bytes < 0 ||
        typeof c.finishedAt !== 'number' || !Number.isSafeInteger(c.finishedAt) || c.finishedAt < 0) return { ok: false, reason: 'invalid' }
    return this.tx((): CommitResult => {
      const job = this.bindAttempt(commit, 'finalizing')
      if (!('id' in job)) return job
      if (!canTransition(job.state, 'completed')) return { ok: false, reason: 'bad-state' }
      const ev = this.evidenceFor(commit, 'published')
      if (ev === 'invalid') return { ok: false, reason: 'invalid' }
      const existing = this.evidenceRow(commit.jobId, commit.attempt, 'published')
      if (ev !== null && existing !== null) return { ok: false, reason: 'duplicate' }
      if (commit.policy === 'off' && ev !== null) return { ok: false, reason: 'policy-gate' }
      const gate = completionGate(commit.policy, this.evidenceRow(commit.jobId, commit.attempt, 'staging'), ev ?? existing)
      if (gate !== 'ok') return { ok: false, reason: gate }
      if (ev !== null) this.insertEvidence(ev)
      this.endAttempt(commit.jobId, commit.attempt, 'completed', null, commit.finishedAt)
      const patch: Partial<JobRecord> = {
        state: 'completed', verify: commit.verify, bytesDone: commit.bytes, bytesTotal: commit.bytes, publishProof: null,
        failureCode: null, failureMessage: null, finishedAt: commit.finishedAt,
      }
      // Under a checksum policy a replaced original is released only after this commit, so its path stays on the row until
      // the runner has confirmed the release and clears it. An off job has already released it.
      if (commit.policy === 'off') patch.backupPath = null
      const next = this.update(commit.jobId, patch)
      return { ok: true, job: next }
    })
  }

  commitRecheck(commit: RecheckCommit): CommitResult {
    const reject = (reason: Extract<CommitResult, { ok: false }>['reason']): CommitResult => ({ ok: false, reason })
    const c = commit as Partial<RecheckCommit> | null
    if (typeof c !== 'object' || c === null || typeof c.jobId !== 'string' || c.jobId === '' || typeof c.attempt !== 'number' || !Number.isSafeInteger(c.attempt) || c.attempt < 1 ||
        typeof c.deviceConn !== 'string' || c.deviceConn === '' || (c.deviceId !== null && (typeof c.deviceId !== 'string' || c.deviceId === '')) ||
        c.policy !== 'required' || typeof c.publishProof !== 'string' || c.publishProof === '' ||
        typeof c.bytes !== 'number' || !Number.isSafeInteger(c.bytes) || c.bytes < 0 ||
        typeof c.finishedAt !== 'number' || !Number.isSafeInteger(c.finishedAt) || c.finishedAt < 0) return reject('invalid')
    const ev = normalizeVerificationInput(commit.evidence)
    if (ev === null || ev.jobId !== commit.jobId || ev.attempt !== commit.attempt || ev.phase !== 'published' ||
        ev.deviceConn !== commit.deviceConn || ev.deviceId !== commit.deviceId) return reject('invalid')
    // An unusable result is not evidence about the file: nothing may change.
    if (ev.outcome !== 'verified' && ev.outcome !== 'mismatch' && ev.outcome !== 'changed') return reject('policy-gate')
    return this.tx((): CommitResult => {
      const job = this.get(commit.jobId)
      if (job === null || job.attempts !== commit.attempt || job.deviceConn !== commit.deviceConn || job.deviceId !== commit.deviceId) return reject('stale')
      if (policyOf(job) !== 'required') return reject('policy-changed')
      if (job.state !== 'interrupted' || job.kind !== 'pull' || job.deviceTransport !== 'adb') return reject('bad-state')
      const attempt = this.db.prepare('SELECT ended_at, outcome, device_conn FROM job_attempts WHERE job_id = ? AND n = ?').get(commit.jobId, commit.attempt) as Row | undefined
      if (attempt === undefined || attempt.device_conn !== commit.deviceConn) return reject('stale')
      if (attempt.ended_at === null || attempt.outcome === 'completed' || String(attempt.outcome).endsWith('-after-recheck')) return reject('bad-state')
      if (job.publishProof === null || job.publishProof !== commit.publishProof) return reject('proof-changed')
      if (this.evidenceRow(commit.jobId, commit.attempt, 'published') !== null) return reject('duplicate')
      // Re-read and re-validate the stored staging row; a forged or damaged row is not trusted.
      const rawStaging = this.evidenceRow(commit.jobId, commit.attempt, 'staging')
      const staging = rawStaging === null ? null : normalizeVerificationInput(rawStaging)
      if (rawStaging !== null && staging === null) return reject('invalid')
      if (staging === null || staging.outcome !== 'verified') return reject('policy-gate')
      if (staging.deviceConn !== job.deviceConn || staging.deviceId !== job.deviceId || staging.source === null || staging.destination === null) return reject('invalid')
      if (commit.bytes !== job.bytesTotal || commit.bytes !== staging.destination.size) return reject('invalid')
      if (ev.outcome === 'verified') {
        // Verified published evidence must describe the same bytes: same source, same size, same digest.
        const src = ev.source
        if (src === null || ev.destination === null || src.size !== staging.source.size || src.mtimeMs !== staging.source.mtimeMs || ev.destination.size !== commit.bytes) return reject('invalid')
        const gate = completionGate('required', staging, ev)
        if (gate !== 'ok') return reject(gate)
      }
      this.insertEvidence(ev)
      const verified = ev.outcome === 'verified'
      this.db.prepare('UPDATE job_attempts SET outcome = ?, failure_code = ? WHERE job_id = ? AND n = ?')
        .run(verified ? 'completed-after-recheck' : 'failed-after-recheck', verified ? null : 'checksum-mismatch', commit.jobId, commit.attempt)
      const patch: Partial<JobRecord> = verified
        ? { state: 'completed', verify: 'size', bytesDone: commit.bytes, bytesTotal: commit.bytes, publishProof: null, failureCode: null, failureMessage: null, finishedAt: commit.finishedAt }
        : { state: 'failed', failureCode: 'checksum-mismatch', failureMessage: failureText('checksum-mismatch'), finishedAt: commit.finishedAt }
      // backupPath is deliberately absent from both patches: the original stays until the runner confirms its release.
      return { ok: true, job: this.update(commit.jobId, patch) }
    })
  }

  currentVerifications(jobId: string): VerificationRow[] {
    // Evidence is current only while the job still carries the exact connection, identity and a non-off policy it was
    // recorded under, so an internal update of any of them cannot resurrect or retarget a stale result.
    // Keys on attempts = jobs.attempts. attempts only ever increases (the runner does attempts + 1); a reset to zero would
    // make an old attempt-1 row current again, so nothing may reset it. Deleting the job clears its rows via cascade.
    return this.verificationRows(`
      SELECT v.* FROM job_verifications v JOIN jobs j ON j.id = v.job_id
      WHERE v.job_id = ? AND v.attempt = j.attempts AND j.state <> 'queued' AND j.verify_policy <> 'off'
        AND v.device_conn = j.device_conn AND v.device_id IS j.device_id ORDER BY v.phase DESC`, jobId)
  }

  verificationHistory(jobId: string): VerificationRow[] {
    return this.verificationRows('SELECT * FROM job_verifications WHERE job_id = ? ORDER BY attempt, phase DESC', jobId)
  }

  private verificationRows(sql: string, ...params: Array<string | number>): VerificationRow[] {
    return (this.db.prepare(sql).all(...params) as Row[]).map(r => ({
      jobId: String(r.job_id), attempt: num(r.attempt), phase: String(r.phase) as VerificationRow['phase'], algorithm: 'sha256' as const,
      outcome: String(r.outcome) as VerificationRow['outcome'], reason: r.reason === null ? null : String(r.reason),
      digest: r.digest === null ? null : String(r.digest),
      source: r.src_size === null ? null : { size: num(r.src_size), mtimeMs: num(r.src_mtime_ms) },
      destination: r.dst_size === null ? null : { size: num(r.dst_size), mtimeMs: num(r.dst_mtime_ms) },
      deviceConn: String(r.device_conn), deviceId: r.device_id === null ? null : String(r.device_id), checkedAt: num(r.checked_at),
    }))
  }

  prune(now: number): number {
    let removed = 0
    const del = this.db.prepare('DELETE FROM jobs WHERE id = ?')
    // Completed: age limit, then a count cap (oldest first)
    const done = this.db.prepare("SELECT id, finished_at, updated_at FROM jobs WHERE state = 'completed' AND backup_path IS NULL ORDER BY COALESCE(finished_at, updated_at) DESC").all() as Row[]
    done.forEach((r, i) => {
      const at = num(r.finished_at ?? r.updated_at)
      if (i >= COMPLETED_MAX || now - at > COMPLETED_RETENTION_MS) { del.run(String(r.id)); removed++ }
    })
    // Unfinished work is the recovery record: only a long age removes it
    const stale = this.db.prepare("SELECT id FROM jobs WHERE state IN ('failed','cancelled','interrupted') AND backup_path IS NULL AND updated_at < ?").all(now - UNFINISHED_RETENTION_MS) as Row[]
    for (const r of stale) { del.run(String(r.id)); removed++ }
    return removed
  }

  close(): void {
    try { this.db.close() } catch { /* already closed */ }
  }
}

// --- opening ---------------------------------------------------------------------------

function configure(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 3000')
}

function schemaVersion(db: DatabaseSync): number {
  return num((db.prepare('PRAGMA user_version').get() as Row).user_version)
}

/** The database opened but reported damage. */
export class IntegrityFailure extends Error {
  constructor(detail: string) {
    super(`integrity check failed: ${detail}`)
    this.name = 'IntegrityFailure'
  }
}

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

/**
 * Evidence of a damaged or non-SQLite file: a failed integrity result, or SQLite's own CORRUPT / NOTADB result codes
 * (extended codes share the low byte). Busy, locked, permission, I/O and unknown errors are NOT evidence: the file may be
 * perfectly healthy, so those must never cause a move-aside.
 */
export function isCorruptionEvidence(err: unknown): boolean {
  if (err instanceof IntegrityFailure) return true
  const code = (err as { errcode?: unknown } | null)?.errcode
  if (typeof code !== 'number') return false
  const primary = code & 0xff
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB
}

/** A migration step failed and was rolled back. The file is intact at its previous version: this is not corruption. */
export class MigrationFailure extends Error {
  readonly fromVersion: number
  /** The underlying error, kept so real corruption surfacing inside a step can still be recognised. */
  readonly underlying: unknown
  constructor(fromVersion: number, cause: unknown) {
    super(`migration from schema ${fromVersion} failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'MigrationFailure'
    this.fromVersion = fromVersion
    this.underlying = cause
  }
}

function migrate(db: DatabaseSync): void {
  for (let v = schemaVersion(db); v < MIGRATIONS.length; v++) {
    try {
      db.exec('BEGIN IMMEDIATE')
      MIGRATIONS[v](db)
      db.exec(`PRAGMA user_version = ${v + 1}`)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* nothing open */ }
      throw new MigrationFailure(v, err)
    }
  }
}

function sqliteVersion(db: DatabaseSync): string {
  return String((db.prepare('SELECT sqlite_version() AS v').get() as Row).v)
}

export interface OpenedStore {
  store: JobStore
  status: JobsStatus
}

function memoryStore(warning: string): OpenedStore {
  const db = new DatabaseSync(':memory:')
  // Same constraints as the file store: without this, ON DELETE CASCADE would silently not run in memory.
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return { store: new SqliteJobStore(db), status: { engine: 'memory', sqliteVersion: sqliteVersion(db), schemaVersion: SCHEMA_VERSION, warning, recoveredOnLaunch: 0 } }
}

function quarantine(file: string, now: number): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${file}${suffix}`
    if (!fs.existsSync(from)) continue
    const to = path.join(path.dirname(file), `${path.basename(file, '.sqlite')}.corrupt-${now}.sqlite${suffix}`)
    try { fs.renameSync(from, to) } catch { /* cannot move: the fresh open below will fail and fall back to memory */ }
  }
}

/**
 * Open (creating if needed) the job database in `dir`.
 *  - newer schema than this app knows: leave the file alone, run on memory
 *  - a migration step fails (rolled back, file intact at its old version): leave the file untouched, run on memory
 *  - evidenced corruption (failed integrity check, SQLite CORRUPT/NOTADB): move it aside, start fresh
 *  - any other open or configuration error (busy, locked, permission, I/O): leave the file, run on memory
 *  - cannot even create a file: run on memory
 * Bookkeeping trouble never prevents a transfer; it is reported in `status.warning`.
 */
export function openJobStore(dir: string, now: number = Date.now()): OpenedStore {
  const file = path.join(dir, 'jobs.sqlite')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { return memoryStore('Transfer history cannot be saved: the data folder is not writable.') }

  const tryOpen = (): OpenedStore | 'newer' => {
    const db = new DatabaseSync(file)
    try {
      // A transient lock on the very first read should wait, not demote the session to memory (does not touch the file)
      db.exec('PRAGMA busy_timeout = 3000')
      // Version first: configuring (WAL) rewrites the file header, which must not happen to a newer app's data
      const ver = schemaVersion(db)
      if (ver > MIGRATIONS.length) { db.close(); return 'newer' }
      // Read-only integrity check and the migration run BEFORE the journal-mode switch: a failed migration then rolls
      // back in the file's own journal mode and leaves its bytes as they were, whether or not it was already WAL.
      const check = (db.prepare('PRAGMA quick_check').get() as Row).quick_check
      if (check !== 'ok') throw new IntegrityFailure(String(check).slice(0, 200))
      migrate(db)
      configure(db)
      return { store: new SqliteJobStore(db), status: { engine: 'sqlite', sqliteVersion: sqliteVersion(db), schemaVersion: schemaVersion(db), warning: null, recoveredOnLaunch: 0 } }
    } catch (err) {
      try { db.close() } catch { /* already unusable */ }
      throw err
    }
  }

  try {
    const first = tryOpen()
    if (first === 'newer') return memoryStore('Transfer history was created by a newer version of Droidwire and is not loaded in this version.')
    return first
  } catch (firstError) {
    if (firstError instanceof MigrationFailure && !isCorruptionEvidence(firstError.underlying)) {
      console.error('[jobs] store migration failed, history left untouched:', firstError.message)
      return memoryStore('Transfer history could not be upgraded by this version and is not loaded. The file was left untouched.')
    }
    if (!isCorruptionEvidence(firstError) && !(firstError instanceof MigrationFailure)) {
      // Busy, locked, permission or I/O trouble on a possibly healthy file: never move it aside.
      console.error('[jobs] store could not be opened, history left untouched:', firstError instanceof Error ? firstError.message : firstError)
      return memoryStore('Transfer history could not be opened right now (the file is busy or not accessible) and is not loaded in this session. The file was left untouched.')
    }
    console.error('[jobs] store unreadable, moving it aside:', firstError instanceof Error ? firstError.message : firstError)
    quarantine(file, now)
    try {
      const second = tryOpen()
      if (second === 'newer') return memoryStore('Transfer history could not be loaded.')
      second.status.warning = 'Transfer history could not be read and was reset. The old file was kept next to it.'
      return second
    } catch {
      return memoryStore('Transfer history cannot be saved in this session.')
    }
  }
}
