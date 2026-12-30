import type { RemoteAdapter, RemoteStat } from './checksum.ts'
import { ChecksumCancelled, RemoteHashUnavailable, parseRemoteSha256 } from './checksum.ts'
import { parseDeviceContext } from './ipc-validate.ts'
import { shQuote } from './shell.ts'

// Remote adapter foundation for transfer verification (F01). Effect-free: every phone interaction goes through the
// mandatory injected RemoteShell, bound to one explicitly captured ADB device context. Nothing here runs adb itself.
//
// Supported phone-side formats (fixed commands only, no caller-supplied options):
//   stat:    `stat -c '%F|%s|%Y' <path>` printing exactly `regular file|<size>|<mtime>` or `regular empty file|0|<mtime>`.
//   hash:    `sha256sum <path>`, then `toybox sha256sum <path>` when the first route reports a missing tool. The raw
//            output is returned unchanged; verifyTransfer parses it strictly (`<64 hex>  <path>` or `<64 hex> *<path>`).
// Bounds: the executor behind RemoteShell owns real enforcement. It must apply timeoutMs, stop reading and kill the
// process at maxOutputBytes (streaming cap), and honour the signal. This adapter races its own abort signal and checks
// the byte length of a RETURNED result as a defence only; it cannot bound a hung shell that ignores timeoutMs and is
// never aborted, and no concrete executor exists yet.
// Policy:
//   - Symlinks are never followed by stat (no -L); anything that is not a regular file is rejected, never reported as
//     missing. sha256sum itself follows links, so the regular-file stat check plus verifyTransfer's before/after
//     fingerprints are the guard; a swap between them is a documented TOCTOU limit of size+mtime.
//   - Paths must be absolute and free of NUL, CR, LF and backslash (sha256sum escapes those names, which the strict
//     one-line parser cannot read). Everything else is passed through shQuote only.
//   - A missing hash tool is RemoteHashUnavailable. Size, stat data or a locally pulled hash is never offered as a
//     digest, and no path through this module produces a digest by itself.

export type RemoteShell = (
  serial: string,
  command: string,
  options: { timeoutMs: number; maxOutputBytes: number; signal: AbortSignal }
) => Promise<string>

export interface RemoteAdapterDeps {
  shell: RemoteShell
  statTimeoutMs?: number
  hashTimeoutMs?: number
  maxOutputBytes?: number
}

const DEFAULT_STAT_TIMEOUT_MS = 15_000
const DEFAULT_HASH_TIMEOUT_MS = 600_000
const DEFAULT_MAX_OUTPUT = 64 * 1024
const MAX_PATH = 4096

// Error output is recognised only as a whole, single-line, tool-anchored message (or the bare phrase for a missing
// file). Arbitrary path text that merely contains these words is never an error, and a strictly valid digest line is
// recognised before any of this runs.
const TOOL_PREFIX = String.raw`(?:\S*\/)?(?:sh|sha256sum|stat|toybox(?: sha256sum| stat)?)`
const NO_SUCH_FILE = new RegExp(`^(?:${TOOL_PREFIX}: .*: )?no such file or directory$`, 'i')
const TOOL_MISSING = new RegExp(
  `^${TOOL_PREFIX}: (?:\\S+: )?(?:not found|inaccessible or not found|applet not found|not an applet|unknown command\\b.*)$`,
  'i'
)

function isNoSuchFile(text: string): boolean {
  return NO_SUCH_FILE.test(text.trim())
}
function isToolMissing(text: string): boolean {
  return TOOL_MISSING.test(text.trim())
}

function assertLimit(value: number | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer`)
  }
  return value
}

function assertRemotePath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH) throw new Error('Invalid remote path')
  if (!value.startsWith('/')) throw new Error('Remote path must be absolute')
  if (/[\0\r\n\\]/.test(value)) throw new Error('Unsupported character in remote path')
  return value
}

function parseStatLine(output: string): RemoteStat {
  const line = output.endsWith('\n') ? output.slice(0, -1) : output
  const parts = line.split('|')
  if (parts.length !== 3) throw new Error('Unexpected remote stat output')
  const [kind, sizeText, mtimeText] = parts
  if (kind !== 'regular file' && kind !== 'regular empty file') throw new Error('Remote path is not a regular file')
  if (!/^\d+$/.test(sizeText) || !/^-?\d+$/.test(mtimeText)) throw new Error('Unexpected remote stat output')
  const size = Number(sizeText)
  const mtimeSec = Number(mtimeText)
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(mtimeSec)) throw new Error('Unexpected remote stat output')
  if (kind === 'regular empty file' && size !== 0) throw new Error('Unexpected remote stat output')
  return { size, mtimeSec }
}

export function createRemoteAdapter(context: unknown, deps: RemoteAdapterDeps): RemoteAdapter {
  const parsed = parseDeviceContext(context)
  if (!parsed || parsed.transport !== 'adb') throw new Error('Remote verification requires an ADB device context')
  if (!deps || typeof deps.shell !== 'function') throw new Error('A remote shell is required')
  const serial = parsed.serial
  const shell = deps.shell
  const statTimeoutMs = assertLimit(deps.statTimeoutMs, 'statTimeoutMs', DEFAULT_STAT_TIMEOUT_MS)
  const hashTimeoutMs = assertLimit(deps.hashTimeoutMs, 'hashTimeoutMs', DEFAULT_HASH_TIMEOUT_MS)
  const maxOutputBytes = assertLimit(deps.maxOutputBytes, 'maxOutputBytes', DEFAULT_MAX_OUTPUT)

  /** Runs one fixed command: aborts promptly, bounds the output, and never returns non-text. */
  async function run(command: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new ChecksumCancelled()
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new ChecksumCancelled())
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const output = await Promise.race([shell(serial, command, { timeoutMs, maxOutputBytes, signal }), aborted])
      if (signal.aborted) throw new ChecksumCancelled()
      if (typeof output !== 'string') throw new Error('Unexpected remote shell result')
      if (Buffer.byteLength(output, 'utf8') > maxOutputBytes) throw new Error('Remote output exceeded the size limit')
      return output
    } catch (err) {
      if (signal.aborted) throw new ChecksumCancelled()
      throw err
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      aborted.catch(() => undefined)
    }
  }

  /** Like run, but turns a rejection into its message text so tool/file conditions can be classified. */
  async function runText(command: string, timeoutMs: number, signal: AbortSignal): Promise<{ text: string; rejected: unknown }> {
    try {
      return { text: await run(command, timeoutMs, signal), rejected: null }
    } catch (err) {
      if (err instanceof ChecksumCancelled) throw err
      const message = err instanceof Error ? err.message : ''
      if (isNoSuchFile(message) || isToolMissing(message)) return { text: message, rejected: err }
      throw err
    }
  }

  return {
    async stat(remotePath, signal) {
      const path = assertRemotePath(remotePath)
      const { text, rejected } = await runText(`stat -c '%F|%s|%Y' ${shQuote(path)}`, statTimeoutMs, signal)
      if (isNoSuchFile(text)) return null
      if (rejected) throw rejected
      return parseStatLine(text)
    },

    async sha256Output(remotePath, signal) {
      const path = assertRemotePath(remotePath)
      const routes = [`sha256sum ${shQuote(path)}`, `toybox sha256sum ${shQuote(path)}`]
      for (const command of routes) {
        const { text } = await runText(command, hashTimeoutMs, signal)
        if (parseRemoteSha256(text, path) !== null) return text
        if (text.trim().length === 0) throw new RemoteHashUnavailable()
        if (isNoSuchFile(text)) throw new Error('Remote file not found')
        if (isToolMissing(text)) continue
        return text
      }
      throw new RemoteHashUnavailable()
    }
  }
}
