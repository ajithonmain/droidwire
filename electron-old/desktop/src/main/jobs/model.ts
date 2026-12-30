import type { DeviceContext, JobFailureCode, JobKind, JobState, JobVerify } from '@droidwire/shared'
import { isNoSuchFile } from '../lib/adb-errors.ts'
import { isValidSize, toRowMs } from './verify-units.ts'

// Pure job model: the state machine, the persisted record shape and the
// classification of transport errors. No I/O, so every rule here is testable
// without a database, a phone or Electron.

export type Fingerprint = { size: number; mtime: number }

export interface JobRecord {
  id: string
  kind: JobKind
  origin: string
  batchId: string | null
  state: JobState
  deviceTransport: DeviceContext['transport']
  /** Connection serial used by the current attempt. Informational: never used to find the phone again. */
  deviceConn: string
  deviceId: string | null
  deviceLabel: string
  sourcePath: string
  sourceFp: Fingerprint | null
  destPath: string
  destExisted: boolean
  destFp: Fingerprint | null
  conflict: 'none' | 'replace'
  tempPath: string | null
  /** dev:ino:size:mtimeNs of the finished temp file, written before publishing; proves a published file is ours. */
  publishProof: string | null
  /** Where the approved original was moved while being replaced. Present only during a replace. */
  backupPath: string | null
  bytesTotal: number
  bytesDone: number
  attempts: number
  failureCode: JobFailureCode | null
  failureMessage: string | null
  verify: JobVerify
  /**
   * F01 checksum policy captured at creation. Optional so existing literals keep compiling; absent means 'off', which
   * is also what every pre-v3 row reads back as. The store never derives it from `verify`.
   */
  verifyPolicy?: VerifyPolicy
  createdAt: number
  updatedAt: number
  finishedAt: number | null
}

// --- F01 verification evidence (internal; nothing here reaches the renderer) ----------------------------

export const VERIFY_POLICIES = ['off', 'best-effort', 'required'] as const
export type VerifyPolicy = (typeof VERIFY_POLICIES)[number]
/** Effective policy of a record: absent means 'off'. */
export function policyOf(rec: Pick<JobRecord, 'verifyPolicy'>): VerifyPolicy {
  return rec.verifyPolicy ?? 'off'
}
export const VERIFICATION_PHASES = ['staging', 'published'] as const
export type VerificationPhase = (typeof VERIFICATION_PHASES)[number]
export const VERIFICATION_OUTCOMES = ['verified', 'mismatch', 'changed', 'unavailable', 'failed', 'skipped'] as const
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number]

/** Explicit milliseconds, unlike the job Fingerprint (whole seconds). */
export interface VerificationFingerprint { size: number; mtimeMs: number }

export interface VerificationInput {
  jobId: string
  /** The attempt number (jobs.attempts) the result was produced for. */
  attempt: number
  phase: VerificationPhase
  outcome: VerificationOutcome
  reason: string | null
  /** Canonical 64 lowercase hex, present exactly when outcome is 'verified'. */
  digest: string | null
  source: VerificationFingerprint | null
  destination: VerificationFingerprint | null
  /** Connection and identity captured when the attempt began. A null deviceId means connection-bound only. */
  deviceConn: string
  deviceId: string | null
  checkedAt: number
}

export interface VerificationRow extends VerificationInput {
  algorithm: 'sha256'
}

export type RecordVerificationResult = 'recorded' | 'invalid' | 'stale' | 'policy-off' | 'duplicate'

const DIGEST = /^[0-9a-f]{64}$/
export const MAX_VERIFICATION_REASON = 200

function normalizeFp(fp: unknown): VerificationFingerprint | null | undefined {
  if (fp === null) return null
  if (typeof fp !== 'object' || fp === undefined) return undefined
  const v = fp as Partial<VerificationFingerprint>
  if (!isValidSize(v.size) || typeof v.mtimeMs !== 'number') return undefined
  try {
    return { size: v.size, mtimeMs: toRowMs({ size: v.size, mtimeMs: v.mtimeMs }) }
  } catch {
    return undefined
  }
}

/**
 * Pure validation and normalisation of a result before it may touch storage: safe integers for attempt, time and sizes,
 * closed enums, a digest exactly when verified, millisecond times truncated to integers. Null when anything is off.
 */
export function normalizeVerificationInput(input: unknown): VerificationInput | null {
  if (typeof input !== 'object' || input === null) return null
  const v = input as Partial<Record<keyof VerificationInput, unknown>>
  if (typeof v.jobId !== 'string' || v.jobId.length === 0) return null
  if (typeof v.attempt !== 'number' || !Number.isSafeInteger(v.attempt) || v.attempt < 1) return null
  if (!(VERIFICATION_PHASES as readonly unknown[]).includes(v.phase)) return null
  if (!(VERIFICATION_OUTCOMES as readonly unknown[]).includes(v.outcome)) return null
  const verified = v.outcome === 'verified'
  if (verified) {
    if (typeof v.digest !== 'string' || !DIGEST.test(v.digest)) return null
  } else if (v.digest !== null) {
    return null
  }
  if (v.reason !== null && (typeof v.reason !== 'string' || v.reason.length > MAX_VERIFICATION_REASON)) return null
  if (typeof v.deviceConn !== 'string' || v.deviceConn.length === 0) return null
  if (v.deviceId !== null && (typeof v.deviceId !== 'string' || v.deviceId.length === 0)) return null
  if (typeof v.checkedAt !== 'number' || !Number.isSafeInteger(v.checkedAt) || v.checkedAt < 0) return null
  const source = normalizeFp(v.source)
  const destination = normalizeFp(v.destination)
  if (source === undefined || destination === undefined) return null
  // Verified evidence is bound to both fingerprints; a digest alone is not attempt-bound evidence.
  if (verified && (source === null || destination === null)) return null
  return {
    jobId: v.jobId, attempt: v.attempt, phase: v.phase as VerificationPhase, outcome: v.outcome as VerificationOutcome,
    reason: v.reason as string | null, digest: verified ? (v.digest as string) : null, source, destination,
    deviceConn: v.deviceConn, deviceId: v.deviceId as string | null, checkedAt: v.checkedAt,
  }
}

// --- F01 atomic transition commits (internal; unused until the runner packet) -------------------------

/** Why a commit changed nothing. Every rejection happens before any write. */
export type CommitRejection =
  | 'invalid'          // malformed commit or evidence, or evidence that does not belong to this commit
  | 'stale'            // unknown job, other attempt, closed attempt row, other connection or identity
  | 'policy-changed'   // the stored policy is no longer the one captured when the attempt began
  | 'bad-state'        // the job is not in the state this transition starts from
  | 'duplicate'        // evidence for this (job, attempt, phase) already exists
  | 'blocked-outcome'  // a mismatch or changed result may never reach finalizing or completed
  | 'digest-conflict'  // staging and published verified digests differ
  | 'policy-gate'      // the policy requires evidence this commit does not have
  | 'proof-changed'    // the stored publish proof is not the exact token the recheck was made against

export type CommitResult = { ok: true; job: JobRecord } | { ok: false; reason: CommitRejection }

/** Fields every commit uses to bind itself to one live attempt. */
export interface AttemptBinding {
  jobId: string
  /** jobs.attempts at attempt start. */
  attempt: number
  /** Connection and identity captured when the attempt began (null identity = connection-bound only). */
  deviceConn: string
  deviceId: string | null
  /** Policy captured when the attempt began; a different stored policy rejects the commit. */
  policy: VerifyPolicy
}

/** running -> finalizing, with the staging evidence and the publish proof written together. */
export interface StagingCommit extends AttemptBinding {
  /** Staging-phase evidence. Required unless policy is off (then it must be null). */
  evidence: VerificationInput | null
  publishProof: string | null
  bytes: number
}

/** finalizing -> completed, with the published evidence (if not already stored) and the attempt close. */
export interface CompleteCommit extends AttemptBinding {
  /**
   * Published-phase evidence to store in the same transaction. Null only when a published row for this attempt already
   * exists (recorded earlier); policy off requires null.
   */
  evidence: VerificationInput | null
  /** The legacy field keeps its meaning: 'size' after a size-checked copy, 'none' for archives. Never 'sha256'. */
  verify: 'none' | 'size'
  bytes: number
  finishedAt: number
}

/** Policy gate for the staging commit. Pure. */
export function stagingGate(policy: VerifyPolicy, evidence: VerificationInput | null): 'ok' | CommitRejection {
  if (policy === 'off') return evidence === null ? 'ok' : 'policy-gate'
  if (evidence === null) return 'policy-gate'
  if (evidence.outcome === 'mismatch' || evidence.outcome === 'changed') return 'blocked-outcome'
  if (policy === 'required' && evidence.outcome !== 'verified') return 'policy-gate'
  return 'ok'
}

/**
 * Policy gate for the completion commit, evaluated on the final evidence set of the attempt (existing rows plus the
 * one being committed). Required completes only with verified staging AND verified published evidence carrying the same
 * digest; best-effort may complete size-only on unavailable, failed or skipped results, but never past a mismatch or
 * changed result or two different verified digests. Pure.
 */
export function completionGate(
  policy: VerifyPolicy,
  staging: Pick<VerificationInput, 'outcome' | 'digest'> | null,
  published: Pick<VerificationInput, 'outcome' | 'digest'> | null
): 'ok' | CommitRejection {
  if (policy === 'off') return staging === null && published === null ? 'ok' : 'policy-gate'
  if (staging === null || published === null) return 'policy-gate'
  for (const r of [staging, published]) if (r.outcome === 'mismatch' || r.outcome === 'changed') return 'blocked-outcome'
  if (staging.outcome === 'verified' && published.outcome === 'verified' && staging.digest !== published.digest) return 'digest-conflict'
  if (policy === 'required' && !(staging.outcome === 'verified' && published.outcome === 'verified')) return 'policy-gate'
  return 'ok'
}

/**
 * Recheck v1 (internal; unused until the runner packet): an interrupted, required, individual ADB pull whose current
 * attempt is closed, holds verified staging evidence and a kept published file, and has no published row. The runner
 * hashes the kept destination and the store decides, re-reading every guard inside one transaction.
 */
export interface RecheckCommit extends AttemptBinding {
  /** The exact stored publish proof token the runner verified against the disk. Compared, never trusted alone. */
  publishProof: string
  /**
   * The published-phase result: verified, mismatch or changed. Anything else (unavailable, failed, skipped) changes
   * nothing. A caller-supplied digest is only a claim: it is compared with the stored staging digest.
   */
  evidence: VerificationInput
  /** Must equal the stored byte count of the job (and the staging destination size). */
  bytes: number
  finishedAt: number
}

export const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ['running', 'cancelled', 'failed'],
  running: ['finalizing', 'failed', 'cancelled', 'interrupted'],
  finalizing: ['completed', 'failed', 'interrupted'],
  interrupted: ['queued', 'cancelled'],
  failed: ['queued'],
  cancelled: ['queued'],
  completed: [],
}

export function canTransition(from: JobState, to: JobState): boolean {
  return TRANSITIONS[from].includes(to)
}

export function assertTransition(from: JobState, to: JobState): void {
  if (!canTransition(from, to)) throw new Error(`Invalid job transition: ${from} -> ${to}`)
}

/** States in which the job is expected to be doing work in this process. */
export function isLive(state: JobState): boolean {
  return state === 'running' || state === 'finalizing'
}

/** States the user can restart from. */
export function isRestartable(state: JobState): boolean {
  return state === 'failed' || state === 'cancelled' || state === 'interrupted'
}

export function sameFingerprint(a: Fingerprint | null, b: Fingerprint | null): boolean {
  if (a === null || b === null) return a === b
  return a.size === b.size && a.mtime === b.mtime
}

// --- error classification ------------------------------------------------------

const NO_SPACE = /no space left|ENOSPC|disk full|not enough (?:space|storage)|insufficient storage|quota exceeded/i
const DISCONNECTED = /device\b.*\bnot found|no devices\/emulators|device offline|error: closed|protocol fault|no such device|ENODEV|disconnected|unauthorized|failed to read copy response|\d+-byte write failed|\bEOF\b|connection reset|broken pipe|cannot connect to daemon|server (?:not running|terminated)/i

/**
 * Map a transport/file-system failure to a stable code. Disconnects are
 * "interrupted" (nothing about the data is wrong); everything else is "failed".
 */
export function classifyError(err: unknown): { code: JobFailureCode; message: string } {
  const message = err instanceof Error ? err.message : String(err)
  const errno = (err as NodeJS.ErrnoException | undefined)?.code
  if (/^Transfer cancelled$/.test(message)) return { code: 'cancelled', message }
  if ((err as { transportLost?: boolean } | undefined)?.transportLost === true) return { code: 'device-disconnected', message }
  if (errno === 'ENOSPC' || NO_SPACE.test(message)) return { code: 'no-space', message }
  if (DISCONNECTED.test(message)) return { code: 'device-disconnected', message }
  if (errno === 'ENOENT' || isNoSuchFile(message)) return { code: 'source-missing', message }
  if (errno) return { code: 'io-error', message }
  return { code: 'unknown', message }
}

const BOGUS_SERIALS = new Set([
  'unknown', 'null', 'none', 'undefined', 'android', 'default', '0123456789abcdef', '1234567890abcdef', 'abcdef0123456789',
  '0123456789', '1234567890', '0000000000000000', '1234567890123456', 'emulator', 'to be filled by o.e.m.',
])

/**
 * A hardware serial only identifies a phone if it can plausibly be unique. Cheap devices ship the same placeholder
 * serial in every unit; treating such a value as an identity would let a job follow the wrong phone.
 */
export function trustedSerial(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim()
  if (s.length < 6) return null
  const lower = s.toLowerCase()
  if (BOGUS_SERIALS.has(lower)) return null
  if (/^(.)\1+$/.test(s)) return null // all one character
  return s
}

export function stateForFailure(code: JobFailureCode): JobState {
  switch (code) {
    case 'cancelled': return 'cancelled'
    case 'device-disconnected':
    case 'app-quit':
    case 'crash':
    case 'not-started': return 'interrupted'
    default: return 'failed'
  }
}

export function failureText(code: JobFailureCode, detail?: string | null): string {
  switch (code) {
    case 'cancelled': return 'Cancelled'
    case 'app-quit': return 'Droidwire was closed during the transfer'
    case 'crash': return 'Droidwire stopped during the transfer'
    case 'device-disconnected': return 'The phone disconnected during the transfer'
    case 'device-mismatch': return 'A different phone is connected than the one this transfer belongs to'
    case 'device-unidentified': return 'This phone cannot be identified reliably, so the transfer will not be restarted automatically'
    case 'no-space': return 'Not enough free space'
    case 'source-changed': return 'The source file changed after the transfer was queued'
    case 'source-missing': return detail ? `The source file no longer exists (${detail})` : 'The source file no longer exists'
    case 'dest-appeared': return `A file appeared at the destination while transferring; nothing was overwritten${detail ? `. ${detail}` : ''}`
    case 'dest-changed': return `The file at the destination changed; nothing was overwritten${detail ? `. ${detail}` : ''}`
    case 'conflict-unenforceable': return 'This connection cannot guarantee that an existing file will not be overwritten, so the transfer was stopped. Nothing was changed.'
    case 'not-started': return 'Queued, but Droidwire closed before it started'
    case 'checksum-mismatch': return `The copied file did not match the original${detail ? `. ${detail}` : ''}`
    case 'checksum-unavailable': return `A checksum was required but could not be completed${detail ? `. ${detail}` : ''}`
    case 'verify-failed': return 'The copied file did not match the expected size'
    case 'io-error': return detail ? `File error: ${detail}` : 'File error'
    case 'unknown': return detail ? detail : 'Transfer failed'
  }
}

/** Which confirmation a restart of this failed job needs, if any. */
export function confirmationNeeded(code: JobFailureCode | null): 'source' | 'dest' | null {
  // 'conflict-unenforceable' deliberately has no override: this connection cannot make an overwrite safe
  if (code === 'source-changed') return 'source'
  if (code === 'dest-changed' || code === 'dest-appeared') return 'dest'
  return null
}
