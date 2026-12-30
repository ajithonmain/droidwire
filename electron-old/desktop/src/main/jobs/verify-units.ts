import type { Fingerprint as CheckFingerprint, RemoteStat } from '../lib/checksum.ts'
import type { Fingerprint as JobFingerprint } from './model.ts'

// Unit conversions between the two fingerprint shapes used by transfer verification. Pure: no I/O, no clocks.
//
//   job fingerprint      { size: bytes, mtime: whole epoch SECONDS }       (jobs/model.ts, recorded by the runner)
//   checksum fingerprint { size: bytes, mtimeMs: epoch MILLISECONDS }       (lib/checksum.ts; local values may be
//                                                                            fractional, remote values are sec * 1000)
//   persisted row value  integer epoch milliseconds (audit evidence only; never compared directly)
//
// Seconds are always derived with Math.floor, exactly as the runner's local stat does, so an unchanged file compares
// equal in both representations. Invalid input throws RangeError from the converters and is simply "not the same"
// from the comparison.

/** Sizes are bytes and must be non-negative safe integers (no 2 GiB or 4 GiB ceiling is applied). */
export function isValidSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isValidMtimeMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(Math.floor(value))
}

function isValidMtimeSec(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function assertCheckFp(fp: unknown): asserts fp is CheckFingerprint {
  const v = fp as Partial<CheckFingerprint> | null
  if (typeof v !== 'object' || v === null || !isValidSize(v.size) || !isValidMtimeMs(v.mtimeMs)) {
    throw new RangeError('Invalid checksum fingerprint')
  }
}

function assertJobFp(fp: unknown): asserts fp is JobFingerprint {
  const v = fp as Partial<JobFingerprint> | null
  if (typeof v !== 'object' || v === null || !isValidSize(v.size) || !isValidMtimeSec(v.mtime)) {
    throw new RangeError('Invalid job fingerprint')
  }
}

/** Checksum fingerprint (ms) to job fingerprint (whole seconds, floored). */
export function toJobFp(fp: CheckFingerprint): JobFingerprint {
  assertCheckFp(fp)
  return { size: fp.size, mtime: Math.floor(fp.mtimeMs / 1000) }
}

/** Job fingerprint (seconds) to checksum fingerprint (ms). */
export function fromJobFp(fp: JobFingerprint): CheckFingerprint {
  assertJobFp(fp)
  const mtimeMs = fp.mtime * 1000
  if (!Number.isSafeInteger(mtimeMs)) throw new RangeError('Invalid job fingerprint')
  return { size: fp.size, mtimeMs }
}

/**
 * Remote stat (whole seconds) to checksum fingerprint (ms), the same mapping verifyTransfer uses. The adapter contract
 * is a safe-integer size and a safe-integer second count, so fractional, unsafe or non-finite seconds are rejected, and
 * so is any value whose millisecond product leaves the safe-integer range.
 */
export function fromRemoteStat(st: RemoteStat): CheckFingerprint {
  if (typeof st !== 'object' || st === null || !isValidSize(st.size) || !isValidMtimeSec(st.mtimeSec)) {
    throw new RangeError('Invalid remote stat')
  }
  const mtimeMs = st.mtimeSec * 1000
  if (!Number.isSafeInteger(mtimeMs)) throw new RangeError('Invalid remote stat')
  return { size: st.size, mtimeMs }
}

/** True when a checksum fingerprint and a recorded job fingerprint describe the same size and whole second. */
export function sameAsJobFp(fp: CheckFingerprint, jobFp: JobFingerprint | null): boolean {
  if (jobFp === null) return false
  try {
    const a = toJobFp(fp)
    assertJobFp(jobFp)
    return a.size === jobFp.size && a.mtime === jobFp.mtime
  } catch {
    return false
  }
}

/** Integer epoch milliseconds for a persisted verification row (truncated toward zero). */
export function toRowMs(fp: CheckFingerprint): number {
  assertCheckFp(fp)
  return Math.trunc(fp.mtimeMs) + 0 // + 0 turns -0 into 0
}
