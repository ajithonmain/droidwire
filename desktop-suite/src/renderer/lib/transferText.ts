import type { JobFailureCode } from '@droidwire/shared'

// Short, human sentences for why a transfer did not finish. The raw adb/OS text is long and technical; it stays
// available as a tooltip but never fills the row.

const SHORT: Record<JobFailureCode, string> = {
  'cancelled': 'Cancelled',
  'app-quit': 'Droidwire was closed during the transfer',
  'crash': 'Droidwire stopped during the transfer',
  'device-disconnected': 'The phone disconnected',
  'device-mismatch': 'A different phone is connected',
  'device-unidentified': 'This phone cannot be identified, so it will not be restarted',
  'no-space': 'Not enough free space',
  'source-changed': 'The source file changed',
  'source-missing': 'The source file is gone',
  'dest-appeared': 'A file appeared at the destination (nothing overwritten)',
  'dest-changed': 'The destination file changed (nothing overwritten)',
  'verify-failed': 'The copy did not match the expected size',
  'conflict-unenforceable': 'This connection cannot guarantee it will not overwrite a file',
  'not-started': 'Queued, but never started',
  'io-error': 'File error',
  'unknown': 'Transfer failed',
  'checksum-mismatch': 'The copy did not match the original',
  'checksum-unavailable': 'The checksum could not be completed',
}

/** One short sentence for a failure code; falls back to a trimmed raw message. */
export function shortReason(code: JobFailureCode | null | undefined, raw?: string | null): string {
  if (code && SHORT[code]) return SHORT[code]
  const text = (raw ?? '').replace(/\s+/g, ' ').trim()
  return text.length > 80 ? `${text.slice(0, 77)}...` : text || 'Transfer failed'
}

/** Tooltip text: the raw detail, bounded. */
export function detailText(raw?: string | null): string {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim()
  return text.length > 400 ? `${text.slice(0, 397)}...` : text
}
