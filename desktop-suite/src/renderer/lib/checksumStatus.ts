/**
 * Pure presentation mapping for checksum transfer status (wave 8 foundation).
 *
 * Standalone: imports nothing, is wired to nothing. Props are renderer-local and carry no digest, algorithm,
 * device identifier or path. The only claim of "verified" is outcome `verified` in phase `published`; every
 * other or inconsistent input degrades to an explicit "not verified" presentation.
 */

export type ChecksumPolicy = 'off' | 'best-effort' | 'required'
export type ChecksumOutcome =
  | 'verified'
  | 'staging-verified'
  | 'unavailable'
  | 'failed'
  | 'skipped'
  | 'mismatch'
  | 'not-run'
export type ChecksumPhase = 'staging' | 'published'

export interface ChecksumStatusProps {
  policy: ChecksumPolicy
  outcome: ChecksumOutcome
  phase: ChecksumPhase
  /** A required job stopped before published proof; the published file was kept. */
  needsRecheck: boolean
  /** The replaced original was retained (not deleted) after this transfer. */
  retainedOriginal: boolean
}

export type ChecksumStatusKind =
  | 'not-requested'
  | 'pending'
  | 'copy-check-pending'
  | 'verified'
  | 'checksum-unavailable'
  | 'could-not-verify'
  | 'mismatch'
  | 'check-needed'
  | 'unverified'

export type ChecksumStatusTone = 'neutral' | 'pending' | 'success' | 'warning' | 'danger'

export interface ChecksumStatusPresentation {
  kind: ChecksumStatusKind
  tone: ChecksumStatusTone
  /** Decorative glyph. Always accompanied by text; render aria-hidden. */
  glyph: string
  /** Short visible label. */
  label: string
  /** Full sentence, shown visibly and announced; same text for both. */
  description: string
  /** Explicit retained-original warning, or null. Never an action. */
  retainedWarning: string | null
  /** True only for outcome verified + phase published. */
  verified: boolean
  /** Text for the polite live region: label, description and warning joined. */
  announcement: string
}

const POLICIES: readonly string[] = ['off', 'best-effort', 'required']
const OUTCOMES: readonly string[] = [
  'verified',
  'staging-verified',
  'unavailable',
  'failed',
  'skipped',
  'mismatch',
  'not-run',
]
const PHASES: readonly string[] = ['staging', 'published']

export const RETAINED_ORIGINAL_WARNING =
  'The original file is still kept.'

type Core = Omit<ChecksumStatusPresentation, 'retainedWarning' | 'announcement'>

const core = (kind: ChecksumStatusKind, tone: ChecksumStatusTone, glyph: string, label: string, description: string): Core => ({
  kind,
  tone,
  glyph,
  label,
  description,
  verified: false,
})

const FALLBACK = core(
  'unverified',
  'warning',
  '?',
  'Not verified',
  'The checksum status is unknown or inconsistent, so this copy is not marked as verified.',
)

function isOneOf<T extends string>(list: readonly string[], value: unknown): value is T {
  return typeof value === 'string' && list.includes(value)
}

function finish(base: Core, retained: boolean): ChecksumStatusPresentation {
  const retainedWarning = retained ? RETAINED_ORIGINAL_WARNING : null
  const announcement = [base.label + '.', base.description, retainedWarning].filter(Boolean).join(' ')
  return { ...base, retainedWarning, announcement }
}

function derive(p: Record<string, unknown>): Core {
  const { policy, outcome, phase, needsRecheck } = p
  if (!isOneOf<ChecksumPolicy>(POLICIES, policy)) return FALLBACK
  if (!isOneOf<ChecksumOutcome>(OUTCOMES, outcome)) return FALLBACK
  if (!isOneOf<ChecksumPhase>(PHASES, phase)) return FALLBACK
  if (typeof needsRecheck !== 'boolean') return FALLBACK

  // Policy off never carries evidence; anything else is a producer inconsistency.
  if (policy === 'off') {
    if (outcome !== 'not-run' || needsRecheck) return FALLBACK
    return core('not-requested', 'neutral', '–', 'No checksum check', 'No checksum check was requested for this copy.')
  }

  // Mismatch is never downgraded, whatever else is claimed.
  if (outcome === 'mismatch') {
    return core('mismatch', 'danger', '✕', 'Copy does not match', 'The copy differs from the original. Do not use the copied file.')
  }

  // Queued or requeued: old evidence is invisible. A recheck flag with no run is contradictory.
  if (outcome === 'not-run') {
    if (needsRecheck) return FALLBACK
    return core('pending', 'pending', '…', 'Checksum pending', 'The checksum check has not run yet. Earlier results are not shown.')
  }

  if (outcome === 'verified') {
    if (needsRecheck) return FALLBACK
    if (phase === 'published') {
      return { ...core('verified', 'success', '✓', 'Checksum verified', 'Verified by checksum on the destination.'), verified: true }
    }
    // verified claimed in staging: it is only the temporary copy.
    return core('copy-check-pending', 'pending', '…', 'Copy check pending', 'The temporary copy matched. The saved file has not been checked yet.')
  }

  if (outcome === 'staging-verified') {
    if (phase !== 'staging') return FALLBACK
    if (needsRecheck) {
      return core('check-needed', 'warning', '!', 'Check needed', 'Droidwire stopped before checking the saved file. The published file was kept and has not passed a checksum check.')
    }
    return core('copy-check-pending', 'pending', '…', 'Copy check pending', 'The temporary copy matched. The saved file has not been checked yet.')
  }

  // unavailable | failed | skipped
  if (needsRecheck) {
    return core('check-needed', 'warning', '!', 'Check needed', 'Droidwire stopped before finishing the check. The published file was kept and has not passed a checksum check.')
  }
  if (policy === 'best-effort') {
    return core('checksum-unavailable', 'warning', '!', 'Checksum unavailable', 'The checksum check did not finish, so this copy has not passed a checksum check.')
  }
  return core('could-not-verify', 'danger', '✕', 'Could not verify', 'Verification did not finish, so this transfer is not marked as verified. The file may exist; check it before using it.')
}

/** Never throws; unknown, partial or non-object input yields the unverified fallback. */
export function presentChecksumStatus(input: unknown): ChecksumStatusPresentation {
  try {
    return presentUnsafe(input)
  } catch {
    // Throwing getters or proxies are untrusted producer input too.
    return finish(FALLBACK, false)
  }
}

function presentUnsafe(input: unknown): ChecksumStatusPresentation {
  if (typeof input !== 'object' || input === null) return finish(FALLBACK, false)
  const p = input as Record<string, unknown>
  const retained = p.retainedOriginal
  if (typeof retained !== 'boolean') {
    // A non-boolean retainedOriginal is unknown, so the whole status is the unverified fallback.
    return finish(FALLBACK, false)
  }
  return finish(derive(p), retained)
}

/** Structural subset of a job summary row. Kept local so this module stays free of imports. */
export interface JobChecksumFields {
  checksum?: unknown
  retainedOriginal?: unknown
  state?: unknown
}

/**
 * A replaced original is known to be kept when the row-level flag or the checksum summary flag is exactly `true`.
 * Any other value is not "known", so no warning is invented from malformed input.
 */
export function jobHasRetainedOriginal(job: JobChecksumFields): boolean {
  try {
    if (job.retainedOriginal === true) return true
    const c = job.checksum
    return typeof c === 'object' && c !== null && (c as Record<string, unknown>).retainedOriginal === true
  } catch {
    return false
  }
}

/**
 * Props for the status component, or null when the job carries no checksum summary (policy off, queued or requeued;
 * the row-level retained flag is then shown on its own). The retained flag is merged from both sources into one value
 * so the warning renders exactly once. A present but malformed summary is passed through and shows the fallback.
 */
export function jobChecksumStatusProps(job: JobChecksumFields): ChecksumStatusProps | null {
  try {
    const c = job.checksum
    if (c === undefined || c === null) return null
    const base = typeof c === 'object' && !Array.isArray(c) ? { ...(c as Record<string, unknown>) } : {}
    // The backend reports verified only for a completed job. A verified summary on any other state is a producer
    // inconsistency: never show success for it (an invalid outcome yields the unverified fallback).
    if (base.outcome === 'verified' && job.state !== 'completed') base.outcome = 'inconsistent'
    return { ...base, retainedOriginal: jobHasRetainedOriginal(job) } as unknown as ChecksumStatusProps
  } catch {
    return { policy: 'off', outcome: 'verified', phase: 'staging', needsRecheck: true, retainedOriginal: false }
  }
}

/**
 * Message text shown in the dock (visible notes and tooltips) comes from the main process. A full-length hex string must
 * never reach the screen or an attribute: summaries carry no digest, and this keeps a hostile or future message from
 * leaking one. File names are not passed through here.
 */
export function scrubHashes(text: string): string {
  return text.replace(/[0-9a-fA-F]{64}/g, '[hash]')
}

/** States a user can restart from (mirrors the main process). Anything else, including completed, is never restartable. */
export const RESTARTABLE_STATES: readonly string[] = ['interrupted', 'failed', 'cancelled']

/** Shown beside Discard while a replaced original is known to be kept. The main process decides; the click is not blocked here. */
export const DISCARD_NOTE_TEXT = 'Discard asks Droidwire to confirm the kept original is gone. It is refused while the original is still there.'

/** Shown instead of Restart when a required check was interrupted after the copy was published. */
export const RECHECK_NEEDED_TEXT = 'Restart is unavailable because restarting would discard the saved copy\u2019s check. Use Check again to finish this transfer; it needs no phone.'

/** Wording of the recheck action. It checks the file already saved on this Mac; nothing is copied again. */
export const CHECK_AGAIN_LABEL = 'Check again'
export const CHECKING_LABEL = 'Checking kept file'
export const CHECKING_STATUS_TEXT = 'Checking the kept file. This can take a moment.'

/** Shown when the main process returned no text for a check that wrote nothing. */
export const RECHECK_DEFAULT_MESSAGES: Readonly<Record<'unavailable' | 'failed' | 'cancelled', string>> = {
  unavailable: 'The kept file could not be checked right now. It was not changed.',
  failed: 'The kept file could not be checked. It was not changed.',
  cancelled: 'The check was stopped. The kept file was not changed.',
}

/**
 * Text for a recheck answer that wrote nothing, or null when the answer changed the saved record (completed, mismatch:
 * the refreshed row says so). Unknown shapes read as a failed check; message text is shown only when it is a string.
 */
export function recheckNotice(result: unknown): string | null {
  try {
    const r = result as { status?: unknown; message?: unknown } | null
    const status = r?.status
    if (status === 'completed' || status === 'mismatch') return null
    const key = status === 'unavailable' || status === 'cancelled' ? status : 'failed'
    return typeof r?.message === 'string' && r.message.trim() !== '' ? r.message.slice(0, 300) : RECHECK_DEFAULT_MESSAGES[key]
  } catch {
    return RECHECK_DEFAULT_MESSAGES.failed
  }
}

/**
 * A row that is tracked only because a recheck of it is running in the main process: interrupted and offering a recheck.
 * The queue never tracks such a row, so this is the one tracked row the dock keeps listing (shown busy).
 */
export function isRecheckInFlight(job: JobChecksumFields & { tracked?: unknown }): boolean {
  return job.tracked === true && job.state === 'interrupted' && jobNeedsRecheck(job)
}

/** True only for the summary flag exactly `true`; anything else is not a known recheck. */
export function jobNeedsRecheck(job: JobChecksumFields): boolean {
  try {
    const c = job.checksum
    return typeof c === 'object' && c !== null && (c as Record<string, unknown>).needsRecheck === true
  } catch {
    return false
  }
}

/** A row the user can restart: a restartable state and not waiting on a recheck (the main process refuses those). */
export function jobRestartable(job: JobChecksumFields): boolean {
  return typeof job.state === 'string' && RESTARTABLE_STATES.includes(job.state) && !jobNeedsRecheck(job)
}

/**
 * Rows the transfers dock lists that the session queue is not already showing. Unfinished rows always; completed rows
 * only when their check did not fully succeed or a replaced original is kept (a verified one needs no attention); queued rows only when
 * a kept original must stay visible. Tracked rows are on screen as ordinary transfers and are never repeated.
 */
export function isDockJob(job: JobChecksumFields & { tracked?: unknown }): boolean {
  try {
    if (job.tracked === true) return isRecheckInFlight(job)
    if (job.state === 'interrupted' || job.state === 'failed' || job.state === 'cancelled') return true
    if (job.state === 'completed') {
      const c = job.checksum
      return jobHasRetainedOriginal(job) || (c !== undefined && c !== null && !presentChecksumStatus(jobChecksumStatusProps(job)).verified)
    }
    if (job.state === 'queued') return jobHasRetainedOriginal(job)
    return false
  } catch {
    return false
  }
}
