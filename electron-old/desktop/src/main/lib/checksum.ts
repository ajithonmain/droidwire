import { createHash } from 'node:crypto'
import fs from 'node:fs'

// Foundation for end-to-end transfer verification (F01). Effect-free toward the phone: this module never runs adb; the
// remote side arrives through a mandatory injected RemoteAdapter. Local hashing streams the file in bounded chunks.
// A size match never means verified: only a successfully parsed remote digest equal to the local digest, with both
// sides unchanged while hashing, produces 'verified'.

export class ChecksumCancelled extends Error {
  constructor() {
    super('cancelled')
    this.name = 'ChecksumCancelled'
  }
}

/** Thrown by a RemoteAdapter to say the phone has no usable hash tool. */
export class RemoteHashUnavailable extends Error {
  constructor(message = 'remote hash tool unavailable') {
    super(message)
    this.name = 'RemoteHashUnavailable'
  }
}

const DEFAULT_CHUNK = 1024 * 1024
const MAX_CHUNK = 64 * 1024 * 1024

export interface HashOptions {
  signal?: AbortSignal
  chunkSize?: number
  /** Size of every chunk read, for tests and progress; never larger than chunkSize. */
  onChunk?: (bytes: number) => void
  /** Cumulative bytes hashed so far. */
  onProgress?: (hashedBytes: number) => void
  /** Open with O_NOFOLLOW so a symlink swapped in after a check fails with ELOOP instead of being read. */
  noFollow?: boolean
}

/** Streaming SHA-256 of a local file as lowercase hex. Never holds more than one chunk in memory. */
export async function hashFileSha256(filePath: string, options: HashOptions = {}): Promise<string> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > MAX_CHUNK) throw new RangeError('Invalid chunk size')
  const { signal } = options
  if (signal?.aborted) throw new ChecksumCancelled()
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    let stream: fs.ReadStream
    try {
      if (options.noFollow) {
        const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        stream = fs.createReadStream(filePath, { fd, highWaterMark: chunkSize, autoClose: true })
      } else {
        stream = fs.createReadStream(filePath, { highWaterMark: chunkSize })
      }
    } catch (err) {
      reject(err)
      return
    }
    let hashed = 0
    let settled = false
    const finish = (error: unknown, digest?: string) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      stream.destroy()
      if (error) reject(error)
      else resolve(digest as string)
    }
    const onAbort = () => finish(new ChecksumCancelled())
    signal?.addEventListener('abort', onAbort, { once: true })
    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return
      try {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        hash.update(buf)
        hashed += buf.length
        options.onChunk?.(buf.length)
        if (signal?.aborted) {
          finish(new ChecksumCancelled())
          return
        }
        options.onProgress?.(hashed)
      } catch (err) {
        finish(err)
        return
      }
      if (signal?.aborted) finish(new ChecksumCancelled())
    })
    stream.on('error', err => finish(err))
    stream.on('end', () => finish(null, hash.digest('hex')))
  })
}

export interface Fingerprint {
  size: number
  mtimeMs: number
}

export async function localFingerprint(filePath: string): Promise<Fingerprint> {
  const st = await fs.promises.stat(filePath)
  if (!st.isFile()) throw new Error('Not a regular file')
  return { size: st.size, mtimeMs: st.mtimeMs }
}

/**
 * Strict parser for `sha256sum` output: exactly one line, `<64 hex>  <name>` or `<64 hex> *<name>`. With remotePath the
 * name must match it exactly; the stdin name `-` is only accepted without one. Anything else is null, never a guess.
 */
export function parseRemoteSha256(output: string, remotePath?: string): string | null {
  const text = output.replace(/\r?\n$/, '')
  if (text.length === 0 || /[\r\n]/.test(text)) return null
  const m = /^([0-9a-fA-F]{64})( [ *])(.+)$/.exec(text)
  if (!m) return null
  if (remotePath !== undefined && m[3] !== remotePath) return null
  return m[1].toLowerCase()
}

export interface RemoteStat {
  size: number
  mtimeSec: number
}

export interface RemoteAdapter {
  /** null when the remote file does not exist. */
  stat(remotePath: string, signal: AbortSignal): Promise<RemoteStat | null>
  /** The raw text the phone printed for its hash command. Parsed here, strictly. */
  sha256Output(remotePath: string, signal: AbortSignal): Promise<string>
}

export type VerifyOutcome =
  | { status: 'verified'; algorithm: 'sha256'; digest: string; source: Fingerprint; destination: Fingerprint }
  | { status: 'mismatch'; reason: 'size-mismatch' | 'content-mismatch'; source: Fingerprint; destination: Fingerprint }
  | { status: 'changed'; side: 'source' | 'destination' }
  | { status: 'unavailable'; reason: 'remote-tool-missing' | 'remote-output-invalid' }
  | { status: 'failed'; reason: 'missing-source' | 'missing-destination' | 'io-error' }
  | { status: 'cancelled' }

export interface VerifyParams {
  direction: 'download' | 'upload'
  localPath: string
  remotePath: string
  remote: RemoteAdapter
  signal?: AbortSignal
  chunkSize?: number
}

/** Internal early exit carrying the outcome to return. */
class Early extends Error {
  readonly outcome: VerifyOutcome | PublishedOutcome
  constructor(outcome: VerifyOutcome | PublishedOutcome) {
    super(outcome.status)
    this.outcome = outcome
  }
}

const TOOL_MISSING = /not found|inaccessible|applet not found|unknown command|not an applet/i

/** Adapter output is untrusted at runtime: size must be a non-negative safe integer, mtime a finite number. */
function isValidRemoteStat(st: unknown): st is RemoteStat {
  if (typeof st !== 'object' || st === null) return false
  const { size, mtimeSec } = st as { size?: unknown; mtimeSec?: unknown }
  return (
    typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 &&
    typeof mtimeSec === 'number' && Number.isFinite(mtimeSec)
  )
}

function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs
}

export async function verifyTransfer(params: VerifyParams): Promise<VerifyOutcome> {
  const { signal, remote, remotePath, localPath, direction } = params
  if (signal?.aborted) return { status: 'cancelled' }
  const derived = new AbortController()
  const onAbort = () => derived.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const aborted = new Promise<never>((_, reject) => {
    derived.signal.addEventListener('abort', () => reject(new ChecksumCancelled()), { once: true })
  })
  aborted.catch(() => undefined)
  const guard = <T>(p: Promise<T>): Promise<T> => Promise.race([p, aborted])
  const checkpoint = () => { if (derived.signal.aborted) throw new ChecksumCancelled() }

  const remoteIsSource = direction === 'download'
  const missing = (side: 'source' | 'destination'): Early =>
    new Early({ status: 'failed', reason: side === 'source' ? 'missing-source' : 'missing-destination' })

  async function statLocal(side: 'source' | 'destination'): Promise<Fingerprint> {
    try {
      return await guard(localFingerprint(localPath))
    } catch (err) {
      if (err instanceof ChecksumCancelled) throw err
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw missing(side)
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
  }
  async function statRemote(side: 'source' | 'destination'): Promise<Fingerprint> {
    let st: RemoteStat | null
    try {
      st = await guard(remote.stat(remotePath, derived.signal))
    } catch (err) {
      if (err instanceof ChecksumCancelled || derived.signal.aborted) throw new ChecksumCancelled()
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    checkpoint()
    if (st === null) throw missing(side)
    if (!isValidRemoteStat(st)) throw new Early({ status: 'failed', reason: 'io-error' })
    return { size: st.size, mtimeMs: st.mtimeSec * 1000 }
  }
  const statSide = (side: 'source' | 'destination') =>
    (side === 'source') === remoteIsSource ? statRemote(side) : statLocal(side)

  try {
    checkpoint()
    const sourceBefore = await statSide('source')
    checkpoint()
    const destinationBefore = await statSide('destination')
    checkpoint()
    if (sourceBefore.size !== destinationBefore.size) {
      return { status: 'mismatch', reason: 'size-mismatch', source: sourceBefore, destination: destinationBefore }
    }

    let localDigest: string
    try {
      localDigest = await hashFileSha256(localPath, { signal: derived.signal, chunkSize: params.chunkSize })
    } catch (err) {
      if (err instanceof ChecksumCancelled) throw err
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    checkpoint()

    let output: string
    try {
      output = await guard(remote.sha256Output(remotePath, derived.signal))
    } catch (err) {
      if (err instanceof ChecksumCancelled || derived.signal.aborted) throw new ChecksumCancelled()
      if (err instanceof RemoteHashUnavailable) throw new Early({ status: 'unavailable', reason: 'remote-tool-missing' })
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    checkpoint()
    const remoteDigest = parseRemoteSha256(output, remotePath)
    if (remoteDigest === null) {
      const toolMissing = output.trim().length === 0 || TOOL_MISSING.test(output)
      return { status: 'unavailable', reason: toolMissing ? 'remote-tool-missing' : 'remote-output-invalid' }
    }

    const sourceAfter = await statSide('source')
    checkpoint()
    const destinationAfter = await statSide('destination')
    checkpoint()
    if (!sameFingerprint(sourceBefore, sourceAfter)) return { status: 'changed', side: 'source' }
    if (!sameFingerprint(destinationBefore, destinationAfter)) return { status: 'changed', side: 'destination' }

    if (localDigest !== remoteDigest) {
      return { status: 'mismatch', reason: 'content-mismatch', source: sourceBefore, destination: destinationBefore }
    }
    return { status: 'verified', algorithm: 'sha256', digest: localDigest, source: sourceBefore, destination: destinationBefore }
  } catch (err) {
    if (err instanceof Early) return err.outcome as VerifyOutcome
    if (err instanceof ChecksumCancelled || derived.signal.aborted) return { status: 'cancelled' }
    return { status: 'failed', reason: 'io-error' }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

// ---------------------------------------------------------------- published-file verification
//
// Used after publication (F01 revalidation): compares a file already at its final name against a digest that was
// computed and validated earlier. These functions never read the original source again, never fall back to another
// hashing route, and never turn a size match into a pass.

const SHA256_HEX = /^[0-9a-f]{64}$/

/** True only for a canonical lowercase 64-hex SHA-256 digest. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value)
}

export type PublishedFailureReason =
  | 'invalid-digest'
  | 'invalid-expected-size'
  | 'invalid-path'
  | 'missing-destination'
  | 'symlink'
  | 'not-regular-file'
  | 'io-error'

export type PublishedOutcome =
  | { status: 'verified'; algorithm: 'sha256'; digest: string; fingerprint: Fingerprint }
  | {
      status: 'mismatch'
      reason: 'size-mismatch' | 'content-mismatch'
      fingerprint: Fingerprint
      /** Present for content-mismatch: what the file actually hashed to. */
      actualDigest?: string
    }
  | { status: 'changed' }
  | { status: 'unavailable'; reason: 'remote-tool-missing' | 'remote-output-invalid' }
  | { status: 'failed'; reason: PublishedFailureReason }
  | { status: 'cancelled' }

export interface VerifyPublishedLocalParams {
  path: string
  /** Canonical lowercase 64-hex digest recorded earlier. Anything else yields failed/invalid-digest. */
  expectedDigest: string
  /** Optional: bytes the file must have; a different size is a size-mismatch without hashing. */
  expectedSize?: number
  signal?: AbortSignal
  chunkSize?: number
  onChunk?: (bytes: number) => void
  onProgress?: (hashedBytes: number) => void
}

export interface VerifyPublishedRemoteParams {
  remote: RemoteAdapter
  remotePath: string
  expectedDigest: string
  expectedSize?: number
  signal?: AbortSignal
}

interface LocalIdentity extends Fingerprint {
  dev: number
  ino: number
}

function validExpectedSize(value: number | undefined): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

function validRemotePathText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && value.startsWith('/') && !/[\0\r\n\\]/.test(value)
}

/** Resolves when work settles; rejects ChecksumCancelled as soon as the signal aborts. */
function cancellable(signal: AbortSignal | undefined): {
  derived: AbortController
  guard: <T>(p: Promise<T>) => Promise<T>
  checkpoint: () => void
  dispose: () => void
} {
  const derived = new AbortController()
  const onAbort = () => derived.abort()
  if (signal?.aborted) derived.abort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  const aborted = new Promise<never>((_, reject) => {
    if (derived.signal.aborted) reject(new ChecksumCancelled())
    else derived.signal.addEventListener('abort', () => reject(new ChecksumCancelled()), { once: true })
  })
  aborted.catch(() => undefined)
  return {
    derived,
    guard: p => Promise.race([p, aborted]),
    checkpoint: () => { if (derived.signal.aborted) throw new ChecksumCancelled() },
    dispose: () => signal?.removeEventListener('abort', onAbort)
  }
}

/** lstat-based: a symlink (even to a regular file) is refused, never followed. */
async function lstatRegular(filePath: string): Promise<LocalIdentity> {
  let st: fs.Stats
  try {
    st = await fs.promises.lstat(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Early({ status: 'failed', reason: 'missing-destination' })
    throw new Early({ status: 'failed', reason: 'io-error' })
  }
  if (st.isSymbolicLink()) throw new Early({ status: 'failed', reason: 'symlink' })
  if (!st.isFile()) throw new Early({ status: 'failed', reason: 'not-regular-file' })
  return { size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino }
}

function sameIdentity(a: LocalIdentity, b: LocalIdentity): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.dev === b.dev && a.ino === b.ino
}

/**
 * Hashes a published local file and compares it to a supplied digest. Refuses symlinks and non-regular files, opens
 * with O_NOFOLLOW, and reports 'changed' if size, mtime, device or inode moved across the hash. Streaming and
 * cancellable; one chunk in memory at a time.
 */
export async function verifyPublishedLocal(params: VerifyPublishedLocalParams): Promise<PublishedOutcome> {
  const { path: filePath, expectedDigest, expectedSize, signal } = params
  if (signal?.aborted) return { status: 'cancelled' }
  if (!isSha256Hex(expectedDigest)) return { status: 'failed', reason: 'invalid-digest' }
  if (!validExpectedSize(expectedSize)) return { status: 'failed', reason: 'invalid-expected-size' }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return { status: 'failed', reason: 'invalid-path' }
  }
  const c = cancellable(signal)
  try {
    c.checkpoint()
    const before = await c.guard(lstatRegular(filePath))
    c.checkpoint()
    const fingerprint: Fingerprint = { size: before.size, mtimeMs: before.mtimeMs }
    if (expectedSize !== undefined && before.size !== expectedSize) {
      return { status: 'mismatch', reason: 'size-mismatch', fingerprint }
    }
    let actual: string
    try {
      actual = await hashFileSha256(filePath, {
        signal: c.derived.signal,
        chunkSize: params.chunkSize,
        onChunk: params.onChunk,
        onProgress: params.onProgress,
        noFollow: true
      })
    } catch (err) {
      if (err instanceof ChecksumCancelled) throw err
      const code = (err as NodeJS.ErrnoException)?.code
      // lstat just saw a regular file at this name, so a vanish or a link here means it moved after the check.
      if (code === 'ELOOP' || code === 'ENOENT') throw new Early({ status: 'changed' })
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    c.checkpoint()
    let after: LocalIdentity
    try {
      after = await c.guard(lstatRegular(filePath))
    } catch (err) {
      // The file vanished or turned into something else while hashing: it moved, which is not a pass.
      if (err instanceof Early && err.outcome.status === 'failed' && err.outcome.reason !== 'io-error') {
        return { status: 'changed' }
      }
      throw err
    }
    c.checkpoint()
    if (!sameIdentity(before, after)) return { status: 'changed' }
    if (actual !== expectedDigest) {
      return { status: 'mismatch', reason: 'content-mismatch', fingerprint, actualDigest: actual }
    }
    return { status: 'verified', algorithm: 'sha256', digest: actual, fingerprint }
  } catch (err) {
    if (err instanceof Early) return err.outcome as PublishedOutcome
    if (err instanceof ChecksumCancelled || c.derived.signal.aborted) return { status: 'cancelled' }
    return { status: 'failed', reason: 'io-error' }
  } finally {
    c.dispose()
  }
}

/**
 * Hashes a published phone file through the injected adapter (one remote hash, no local read of any source) and
 * compares it to a supplied digest, with remote stat before and after. The adapter reports non-regular files
 * (including symlinks, which its stat never follows) by throwing, surfaced here as 'not-regular-file'.
 */
export async function verifyPublishedRemote(params: VerifyPublishedRemoteParams): Promise<PublishedOutcome> {
  const { remote, remotePath, expectedDigest, expectedSize, signal } = params
  if (signal?.aborted) return { status: 'cancelled' }
  if (!isSha256Hex(expectedDigest)) return { status: 'failed', reason: 'invalid-digest' }
  if (!validExpectedSize(expectedSize)) return { status: 'failed', reason: 'invalid-expected-size' }
  if (!validRemotePathText(remotePath)) return { status: 'failed', reason: 'invalid-path' }
  const c = cancellable(signal)

  async function statRemoteFile(): Promise<Fingerprint> {
    let st: RemoteStat | null
    try {
      st = await c.guard(remote.stat(remotePath, c.derived.signal))
    } catch (err) {
      if (err instanceof ChecksumCancelled || c.derived.signal.aborted) throw new ChecksumCancelled()
      if (err instanceof Error && /not a regular file/i.test(err.message)) {
        throw new Early({ status: 'failed', reason: 'not-regular-file' })
      }
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    c.checkpoint()
    if (st === null) throw new Early({ status: 'failed', reason: 'missing-destination' })
    // Stricter than verifyTransfer: published evidence must carry whole safe-integer seconds and a safe millisecond product.
    if (!isValidRemoteStat(st) || !Number.isSafeInteger(st.mtimeSec) || !Number.isSafeInteger(st.mtimeSec * 1000)) {
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    return { size: st.size, mtimeMs: st.mtimeSec * 1000 }
  }

  try {
    c.checkpoint()
    const before = await statRemoteFile()
    if (expectedSize !== undefined && before.size !== expectedSize) {
      return { status: 'mismatch', reason: 'size-mismatch', fingerprint: before }
    }
    let output: string
    try {
      output = await c.guard(remote.sha256Output(remotePath, c.derived.signal))
    } catch (err) {
      if (err instanceof ChecksumCancelled || c.derived.signal.aborted) throw new ChecksumCancelled()
      if (err instanceof RemoteHashUnavailable) throw new Early({ status: 'unavailable', reason: 'remote-tool-missing' })
      throw new Early({ status: 'failed', reason: 'io-error' })
    }
    c.checkpoint()
    if (typeof output !== 'string') throw new Early({ status: 'failed', reason: 'io-error' })
    const actual = parseRemoteSha256(output, remotePath)
    if (actual === null) {
      const toolMissing = output.trim().length === 0 || TOOL_MISSING.test(output)
      return { status: 'unavailable', reason: toolMissing ? 'remote-tool-missing' : 'remote-output-invalid' }
    }
    let after: Fingerprint
    try {
      after = await statRemoteFile()
    } catch (err) {
      if (err instanceof Early && err.outcome.status === 'failed' && err.outcome.reason !== 'io-error') {
        return { status: 'changed' }
      }
      throw err
    }
    if (!sameFingerprint(before, after)) return { status: 'changed' }
    if (actual !== expectedDigest) {
      return { status: 'mismatch', reason: 'content-mismatch', fingerprint: before, actualDigest: actual }
    }
    return { status: 'verified', algorithm: 'sha256', digest: actual, fingerprint: before }
  } catch (err) {
    if (err instanceof Early) return err.outcome as PublishedOutcome
    if (err instanceof ChecksumCancelled || c.derived.signal.aborted) return { status: 'cancelled' }
    return { status: 'failed', reason: 'io-error' }
  } finally {
    c.dispose()
  }
}
