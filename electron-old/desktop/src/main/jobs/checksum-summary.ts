import type { JobChecksumOutcome, JobChecksumPhase, JobChecksumSummary } from '@droidwire/shared'

// Pure, digest-free projection of a job's checksum evidence into the renderer summary (F01). No I/O. Rows are treated
// as untrusted: every one is re-validated against the job (id, attempt, connection, identity) and against the evidence
// rules, and anything inconsistent can only lower the claim, never raise it. Nothing returned contains a digest, path,
// device identifier, raw reason or time.
//
// Frozen choices (wave 36):
//   - Policy 'off' (or an unknown policy value) and a queued job have no `checksum`. A retained original (any non-empty
//     backupPath, whatever the policy or state, because the store protects any such row) is always conveyed as the
//     separate top-level `retainedOriginal: true`. Rows without a backup path are unchanged, so legacy summaries keep their keys.
//   - 'verified' needs state completed AND valid staging and published rows, both verified, same digest, both fingerprints.
//     Staging-only evidence is 'staging-verified' and never counts as verified. Size-only completion is never verified.
//   - A mismatch (including two different verified digests) dominates everything. 'changed' is reported as 'failed'.
//   - Failed, unavailable and skipped are explicit. Priority failed > unavailable > skipped; ties report the later phase.
//   - Unreadable store (rows null), foreign or stale rows, duplicate phases, bad enums or digests: 'failed'.
//   - needsRecheck: only under the required policy, only when the job is interrupted, the runner confirmed that the
//     destination currently holds this attempt's own published file (publishedOnDisk: the stored publish proof is written
//     BEFORE publishing, so the stored field alone proves nothing) and valid verified staging evidence exists for this
//     attempt, with no mismatch and NO published row of any outcome (the recheck refuses a job that already has one, so the
//     summary must not offer it; wave 44). Never inferred from an interrupted transfer alone.
//     Pushes record no publish proof, so they never set it (conservative; frozen for wave 36).
//   - A genuine mismatch row wins even when another row is junk (junk can only lower the claim, and mismatch is a lowering).

export interface ChecksumSummaryJob {
  id: string
  state: string
  attempts: number
  deviceConn: string
  deviceId: string | null
  verifyPolicy?: unknown
  backupPath: string | null
  /** The runner saw this attempt's own published file at the destination (its proof matches the recorded one). */
  publishedOnDisk: boolean
}

export interface ChecksumProjection {
  checksum?: JobChecksumSummary
  retainedOriginal?: true
}

const DIGEST = /^[0-9a-f]{64}$/
const ROW_OUTCOMES = ['verified', 'mismatch', 'changed', 'unavailable', 'failed', 'skipped'] as const
type RowOutcome = (typeof ROW_OUTCOMES)[number]

interface Row {
  phase: JobChecksumPhase
  outcome: RowOutcome
  digest: string | null
}

function isSize(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}
function validFp(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false
  const f = v as { size?: unknown; mtimeMs?: unknown }
  // Persisted evidence holds integer epoch milliseconds (verify-units toRowMs); a finite but huge or fractional value is forged.
  return isSize(f.size) && typeof f.mtimeMs === 'number' && Number.isSafeInteger(f.mtimeMs)
}

/** Returns the validated row, or null when the row is malformed or does not belong to this job's current attempt. */
function readRow(job: ChecksumSummaryJob, raw: unknown): Row | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (r.jobId !== job.id || r.attempt !== job.attempts) return null
  if (r.deviceConn !== job.deviceConn || r.deviceId !== job.deviceId) return null
  if (r.algorithm !== 'sha256') return null
  if (r.phase !== 'staging' && r.phase !== 'published') return null
  if (!(ROW_OUTCOMES as readonly unknown[]).includes(r.outcome)) return null
  const outcome = r.outcome as RowOutcome
  const digest = r.digest
  if (outcome === 'verified') {
    if (typeof digest !== 'string' || !DIGEST.test(digest)) return null
    if (!validFp(r.source) || !validFp(r.destination)) return null
  } else if (digest !== null) {
    return null
  }
  return { phase: r.phase, outcome, digest: outcome === 'verified' ? (digest as string) : null }
}

const WEAK_ORDER: Record<string, number> = { failed: 3, unavailable: 2, skipped: 1 }

type Summary = { outcome: JobChecksumOutcome; phase: JobChecksumPhase; stagingVerified: boolean; publishedVerified: boolean; mismatch: boolean }

/** A valid mismatch row for this job's attempt, if any, found even when other rows are malformed or duplicated. */
function mismatchAmong(job: ChecksumSummaryJob, rows: readonly unknown[]): Summary | null {
  for (const raw of rows) {
    const row = readRow(job, raw)
    if (row !== null && row.outcome === 'mismatch') return { outcome: 'mismatch', phase: row.phase, stagingVerified: false, publishedVerified: false, mismatch: true }
  }
  return null
}

function summarise(job: ChecksumSummaryJob, rows: readonly unknown[] | null): { outcome: JobChecksumOutcome; phase: JobChecksumPhase; stagingVerified: boolean; publishedVerified: boolean; mismatch: boolean } {
  const bad = { outcome: 'failed' as const, phase: 'published' as const, stagingVerified: false, publishedVerified: false, mismatch: false }
  if (rows === null) return bad
  if (rows.length === 0) return { outcome: 'not-run', phase: 'staging', stagingVerified: false, publishedVerified: false, mismatch: false }
  if (rows.length > 2) return mismatchAmong(job, rows) ?? bad
  let staging: Row | null = null
  let published: Row | null = null
  for (const raw of rows) {
    const row = readRow(job, raw)
    if (row === null) return mismatchAmong(job, rows) ?? bad
    if (row.phase === 'staging') { if (staging !== null) return mismatchAmong(job, rows) ?? bad; staging = row } else { if (published !== null) return mismatchAmong(job, rows) ?? bad; published = row }
  }
  // Mismatch dominates, including a digest conflict between two verified rows.
  const mm = published?.outcome === 'mismatch' ? 'published' : staging?.outcome === 'mismatch' ? 'staging' : null
  if (mm !== null) return { outcome: 'mismatch', phase: mm, stagingVerified: false, publishedVerified: false, mismatch: true }
  if (staging?.outcome === 'verified' && published?.outcome === 'verified' && staging.digest !== published.digest) {
    return { outcome: 'mismatch', phase: 'published', stagingVerified: false, publishedVerified: false, mismatch: true }
  }
  // Published evidence without staging evidence cannot happen in a real attempt.
  if (published !== null && staging === null) return bad
  const changed = published?.outcome === 'changed' ? 'published' : staging?.outcome === 'changed' ? 'staging' : null
  if (changed !== null) return { outcome: 'failed', phase: changed, stagingVerified: false, publishedVerified: false, mismatch: false }
  const stagingVerified = staging?.outcome === 'verified'
  const publishedVerified = published?.outcome === 'verified'
  if (stagingVerified && publishedVerified) {
    // verified needs a finished job; otherwise the evidence is still only an in-flight claim
    return job.state === 'completed'
      ? { outcome: 'verified', phase: 'published', stagingVerified, publishedVerified, mismatch: false }
      : { outcome: 'staging-verified', phase: 'published', stagingVerified, publishedVerified, mismatch: false }
  }
  let weak: Row | null = null
  for (const r of [staging, published]) {
    if (r === null || r.outcome === 'verified') continue
    if (weak === null || (WEAK_ORDER[r.outcome] ?? 0) >= (WEAK_ORDER[weak.outcome] ?? 0)) weak = r
  }
  if (weak !== null) return { outcome: weak.outcome as 'failed' | 'unavailable' | 'skipped', phase: weak.phase, stagingVerified, publishedVerified, mismatch: false }
  // Only a verified staging row is left.
  return { outcome: 'staging-verified', phase: 'staging', stagingVerified, publishedVerified, mismatch: false }
}

export function projectChecksum(job: ChecksumSummaryJob, rows: readonly unknown[] | null): ChecksumProjection {
  const policy = job.verifyPolicy
  const retained = typeof job.backupPath === 'string' && job.backupPath.length > 0
  const out: ChecksumProjection = {}
  if (retained) out.retainedOriginal = true
  if (policy !== 'best-effort' && policy !== 'required') return out
  if (job.state === 'queued') return out
  const s = summarise(job, rows)
  // Any published row, valid or not, whatever its outcome or owner, withdraws the offer: the runner would refuse it.
  const anyPublished = rows !== null && rows.some(r => typeof r === 'object' && r !== null && (r as { phase?: unknown }).phase === 'published')
  const needsRecheck = policy === 'required' && job.state === 'interrupted' && job.publishedOnDisk === true && !anyPublished &&
    s.stagingVerified && !s.publishedVerified && !s.mismatch && s.outcome !== 'failed'
  out.checksum = { policy, outcome: s.outcome, phase: s.phase, needsRecheck, retainedOriginal: retained }
  return out
}
