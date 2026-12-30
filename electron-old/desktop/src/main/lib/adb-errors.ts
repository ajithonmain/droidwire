// Reading adb's error text. A missing file and a missing phone both say "not found"; confusing them reports a
// disconnected phone as a vanished source file, so they are told apart in one place.

/** The phone answered and the path does not exist. */
export function isNoSuchFile(message: string): boolean {
  if (/\bdevice\b[^\n]*\bnot found\b|no devices\/emulators|device offline|unauthorized|error: closed/i.test(message)) return false
  return /No such file or directory|No such file|does not exist/i.test(message)
}

/**
 * The adb client ended before the transfer finished and said nothing about why. Real failures (permission denied, no
 * space, name too long) always arrive with an "adb: error: ..." line; a client that dies with only progress output lost
 * its connection to the phone (server killed, cable pulled, transport reset). Such a transfer is recoverable.
 */
export class TransportLostError extends Error {
  readonly transportLost = true
  constructor(message: string) { super(message) }
}

const PROGRESS_LINE = /^\[\s*\d+%\]/

/** What adb printed apart from its progress lines. */
export function meaningfulOutput(stderr: string): string {
  return stderr.split(/\r?\n|\r/).map(l => l.trim()).filter(l => l && !PROGRESS_LINE.test(l)).join('\n')
}

/** Build the error for an adb transfer that exited unsuccessfully. */
export function transferError(command: string, code: number | null, signal: string | null, stderr: string): Error {
  const said = meaningfulOutput(stderr)
  if (said) return new Error(said)
  return new TransportLostError(
    `The connection to the phone ended before the transfer finished (adb ${command} ${signal ? `was stopped by ${signal}` : `exit ${code}`}, no error reported)`,
  )
}
