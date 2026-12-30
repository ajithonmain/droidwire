import fs from 'node:fs'
import path from 'node:path'
import type { DeviceContext, JobFailureCode, JobKind, JobRestartOptions, JobSummary } from '@droidwire/shared'
import { verifyPublishedLocal, verifyPublishedRemote, verifyTransfer, type PublishedOutcome, type RemoteAdapter } from '../lib/checksum.ts'
import {
  assertTransition, canTransition, classifyError, confirmationNeeded, failureText, isLive, isRestartable, policyOf, sameFingerprint,
  stateForFailure, VERIFY_POLICIES,
  type AttemptBinding, type CommitResult, type Fingerprint, type JobRecord, type VerificationInput, type VerificationOutcome, type VerificationPhase,
  type VerifyPolicy,
} from './model.ts'
import { sameAsJobFp } from './verify-units.ts'
import { projectChecksum } from './checksum-summary.ts'
import type { JobStore } from './store.ts'

// Drives jobs through the state machine and enforces the safety rules:
//   * a job only ever runs against the phone it was created for (stable identity)
//   * data lands in a temp file; the final name is published only after the
//     size matched, and never over a file the user did not approve replacing
//   * `completed` is written only after the published file was re-checked, and
//     crash recovery completes a job only on proof that the file is the one this
//     job wrote (same inode/size/mtime), never on size alone
//   * a connection that cannot enforce "do not overwrite" stops for review
//   * every boundary is persisted before the next step
// All I/O to the phone goes through JobTransport so tests can fake it.

export type MoveResult = 'moved' | 'exists' | 'unsupported'

/**
 * Injected checksum seam (F01). Used only by a non-off pull over adb with no conflict; every other route with a non-off
 * policy is refused before it moves any data. Tests inject fake executors, never a real adb.
 */
export interface ChecksumTransport {
  /** Remote-side hashing primitives for the phone behind `ctx`, as consumed by verifyPublishedRemote / verifyTransfer. */
  remoteAdapter(ctx: DeviceContext): RemoteAdapter
}

export interface JobTransport {
  /** Stable identity of the phone behind a connection, or null when it cannot be established. */
  identify(ctx: DeviceContext): Promise<{ id: string | null; label: string }>
  /** Phones connected right now, with identities. */
  connected(): Promise<Array<{ ctx: DeviceContext; id: string | null; label: string }>>
  statRemote(ctx: DeviceContext, remotePath: string): Promise<Fingerprint | null>
  pull(ctx: DeviceContext, remotePath: string, localPath: string, opts: ProgressOpts): Promise<void>
  push(ctx: DeviceContext, localPath: string, remotePath: string, opts: ProgressOpts): Promise<void>
  /** Can this connection move a file without ever replacing an existing one? Asked before a long upload starts. */
  canMoveNoClobber(ctx: DeviceContext): Promise<boolean>
  /** Move `from` to `to` only if `to` does not exist. 'exists' leaves `from` where it was. */
  moveNoClobber(ctx: DeviceContext, from: string, to: string): Promise<MoveResult>
  removeRemote(ctx: DeviceContext, remotePath: string): Promise<void>
  /** Download a folder as a zip and leave the finished archive at `tempPath`. The runner publishes it. */
  zipPull(ctx: DeviceContext, job: { id: string; sourcePath: string; tempPath: string }, opts: ProgressOpts): Promise<void>
  /** Optional hashing seam. Absent on transports that cannot hash; unused until the verification pipeline lands. */
  checksum?: ChecksumTransport
}

export interface ProgressOpts {
  signal: AbortSignal
  onProgress: (sent: number, total: number) => void
}

export interface RunnerEnv {
  now(): number
  /** Free bytes on the volume holding `dir`. */
  freeBytes(dir: string): number
  /** Test seam: called at named boundaries; throwing SimulatedCrash there stops the runner dead, persisting nothing more. */
  boundary?(point: string): void
}

/** False only when the path is positively absent (ENOENT/ENOTDIR). Permission or I/O errors mean "cannot tell": treated as present. */
function localExists(p: string): boolean {
  try { fs.lstatSync(p); return true } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return !(code === 'ENOENT' || code === 'ENOTDIR')
  }
}

export class SimulatedCrash extends Error {
  constructor(point: string) { super(`simulated crash at ${point}`) }
}

/** Restart refused until the user accepts a change. */
export class ConfirmationRequired extends Error {
  readonly needs: 'source' | 'dest'
  constructor(needs: 'source' | 'dest') {
    super(needs === 'source' ? 'The source file changed. Confirm to use the current file.' : 'The destination changed. Confirm to replace it.')
    this.needs = needs
  }
}

export class RestartRefused extends Error {}

/** A recheck that was refused before anything was hashed or written. The message is safe to show. */
export class RecheckRefused extends Error {}

/**
 * Result of a recheck that got as far as looking at the file. `completed` and `mismatch` were committed atomically by
 * the store; every other status wrote nothing and leaves the job interrupted so the user can try again.
 */
export type RecheckResult =
  | { status: 'completed'; job: JobRecord }
  | { status: 'mismatch'; job: JobRecord }
  | { status: 'unavailable' | 'failed' | 'cancelled'; message: string; job: JobRecord }

const RECHECK_REJECTIONS: Readonly<Record<string, string>> = {
  stale: 'The transfer changed while the saved file was being checked, so nothing was recorded.',
  'proof-changed': 'The saved file is no longer the one this transfer wrote, so nothing was recorded.',
  duplicate: 'This transfer already has a final check recorded.',
  'bad-state': 'The transfer is no longer waiting for a recheck, so nothing was recorded.',
  'policy-changed': 'The checksum setting of this transfer changed, so nothing was recorded.',
}

const SPACE_MARGIN = 1024 * 1024
const PROGRESS_WRITE_MS = 1000

export interface CreateSpec {
  id: string
  kind: JobKind
  ctx: DeviceContext
  sourcePath: string
  destPath: string
  origin?: string
  /** Internal only; no UI, settings or IPC reaches this. Absent means 'off'. Captured here and persisted with the row. */
  verifyPolicy?: VerifyPolicy
}

/** Why a non-off job on a route without a checksum pipeline (push, replace, zip, MTP) stops before moving data. Nothing is downgraded to size-only. */
export const CHECKSUM_NOT_IMPLEMENTED = 'Checksum verification is not implemented yet, so this transfer was not started'

/** dev:ino:size:mtimeNs of a regular file. Hard links and renames keep all four, so it follows the file we wrote. */
/** Shown when an action targets a job whose saved file is being checked right now. */
export const RECHECKING_REFUSAL = 'The saved file of this transfer is being checked right now. Try again when the check has finished.'

export function fileProof(p: string): string | null {
  try {
    const st = fs.statSync(p, { bigint: true })
    return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : null
  } catch { return null }
}

/**
 * What is at `p`, without following a symlink: a regular file with its size and whole-second mtime, an object that is
 * not a regular file (symlink, directory, device), positively nothing there, or "cannot tell" (permission or I/O error).
 */
function lstatIdentity(p: string): { kind: 'file'; fp: Fingerprint } | { kind: 'other' } | { kind: 'absent' } | { kind: 'unknown' } {
  try {
    const st = fs.lstatSync(p)
    if (st.isSymbolicLink() || !st.isFile()) return { kind: 'other' }
    return { kind: 'file', fp: { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) } }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'unknown' }
  }
}

/** The refusal shown when an action would discard an attempt that a recheck needs. It never offers Restart as the fix. */
export const KEPT_PUBLISHED_REFUSAL =
  'Droidwire stopped after copying and checking this file but before the final check, and the saved file was kept. ' +
  'Restarting would discard that check, so it is not available. The transfer is not completed; a recheck is needed.'

type Publish = { code: JobFailureCode; detail?: string } | null

export class JobRunner {
  readonly store: JobStore
  private readonly transport: JobTransport
  private readonly env: RunnerEnv
  private shuttingDown = false
  private readonly live = new Set<string>()
  /** Ids with a recheck in flight (hash, commit and release). Restart, requeue, run and dismiss refuse these ids. */
  private readonly rechecking = new Map<string, { ctl: AbortController; settled: Promise<void> }>()
  /** Set by the queue: ids it currently runs or holds. Such jobs are ordinary transfers, not "recovered". */
  isTracked: (id: string) => boolean = () => false

  constructor(store: JobStore, transport: JobTransport, env: Partial<RunnerEnv> = {}) {
    this.store = store
    this.transport = transport
    this.env = {
      now: env.now ?? (() => Date.now()),
      freeBytes: env.freeBytes ?? (dir => { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize) }),
      boundary: env.boundary,
    }
  }

  // --- creation -----------------------------------------------------------------------------

  /** Record the intent (device, source, destination, conflict decision) before any work. */
  async create(spec: CreateSpec): Promise<JobRecord> {
    if (this.store.get(spec.id)) throw new Error(`Job ${spec.id} already exists`)
    const policy = spec.verifyPolicy === undefined ? 'off' : spec.verifyPolicy // null or junk must not read as the default
    if (!(VERIFY_POLICIES as readonly unknown[]).includes(policy)) throw new Error(`Unknown verification policy ${String(policy)}`)
    const ident = await this.transport.identify(spec.ctx)
    const dest = await this.statDest(spec.kind, spec.ctx, spec.destPath)
    const now = this.env.now()
    const rec: JobRecord = {
      id: spec.id, kind: spec.kind, origin: spec.origin ?? 'ui', batchId: null, state: 'queued',
      deviceTransport: spec.ctx.transport, deviceConn: spec.ctx.serial, deviceId: ident.id, deviceLabel: ident.label,
      sourcePath: spec.sourcePath, sourceFp: null, destPath: spec.destPath,
      destExisted: dest !== null, destFp: dest, conflict: dest ? 'replace' : 'none',
      tempPath: null, publishProof: null, backupPath: null, bytesTotal: 0, bytesDone: 0, attempts: 0, failureCode: null, failureMessage: null,
      verify: 'none', createdAt: now, updatedAt: now, finishedAt: null,
    }
    // Same shape the store reads back: an 'off' job carries no policy field
    if (policy !== 'off') rec.verifyPolicy = policy
    this.store.insert(rec)
    this.env.boundary?.('created')
    return rec
  }

  /** Create and run in one go. */
  async start(spec: CreateSpec, opts: ProgressOpts): Promise<JobRecord> {
    await this.create(spec)
    return this.run(spec.id, spec.ctx, opts)
  }

  // --- restart ------------------------------------------------------------------------------

  /**
   * Validate a restart and move the job back to `queued`, without running it. The phone is found again by stable
   * identity; the caller cannot name one. Refuses when the identity is missing, ambiguous or not connected.
   */
  async prepareRestart(id: string, options: JobRestartOptions): Promise<{ ctx: DeviceContext; job: JobRecord }> {
    if (this.rechecking.has(id)) throw new RestartRefused(RECHECKING_REFUSAL)
    const job = this.store.get(id)
    if (!job) throw new RestartRefused('Unknown job')
    if (!isRestartable(job.state)) throw new RestartRefused(`A ${job.state} job cannot be restarted`)
    if (this.keptPublishedAttempt(job)) throw new RestartRefused(KEPT_PUBLISHED_REFUSAL)
    if (job.deviceId === null) throw new RestartRefused(failureText('device-unidentified'))
    let connected: Awaited<ReturnType<JobTransport['connected']>>
    try { connected = await this.transport.connected() } catch { throw new RestartRefused('Could not list connected phones') }
    const matches = connected.filter(d => d.id === job.deviceId && d.ctx.transport === job.deviceTransport)
    if (matches.length === 0) throw new RestartRefused(`${job.deviceLabel || 'The original phone'} is not connected`)
    if (matches.length > 1) throw new RestartRefused('More than one connected phone claims to be the original phone, so it cannot be told apart. Disconnect the others.')
    const ctx = matches[0].ctx

    const patch: Partial<JobRecord> = {}
    const needs = job.state === 'failed' ? confirmationNeeded(job.failureCode) : null
    if (needs === 'source') {
      if (!options.acceptSourceChange) throw new ConfirmationRequired('source')
      patch.sourceFp = null // re-recorded from the current source by the next attempt
    }
    if (needs === 'dest') {
      if (!options.acceptDestChange) throw new ConfirmationRequired('dest')
      const cur = await this.statDest(job.kind, ctx, job.destPath)
      patch.destFp = cur
      patch.destExisted = cur !== null
      patch.conflict = cur ? 'replace' : 'none'
    }
    // Awaits above let the world move: re-read the row and the recheck set in the same synchronous block as the write
    const fresh = this.store.get(id)
    if (this.rechecking.has(id)) throw new RestartRefused(RECHECKING_REFUSAL)
    if (!fresh || fresh.state !== job.state || fresh.attempts !== job.attempts || fresh.publishProof !== job.publishProof) throw new RestartRefused('The transfer changed in the meantime. Try again.')
    if (this.keptPublishedAttempt(fresh)) throw new RestartRefused(KEPT_PUBLISHED_REFUSAL)
    assertTransition(job.state, 'queued')
    const next = this.store.update(id, { ...patch, state: 'queued', failureCode: null, failureMessage: null, finishedAt: null, bytesDone: 0 })
    return { ctx, job: next }
  }

  /** Prepare and run in one go. */
  async restart(id: string, options: JobRestartOptions, opts: ProgressOpts): Promise<JobRecord> {
    const { ctx } = await this.prepareRestart(id, options)
    return this.run(id, ctx, opts)
  }

  /**
   * True when this job holds an attempt that a recheck could still finish: a non-off pull whose staging copy was
   * verified in the CURRENT attempt, and whose destination is still, by a non-following check, the very file that attempt
   * published (the stored publish proof matches). Starting any new attempt would bump `attempts` and clear that proof, so
   * restart, requeue and run refuse first. Evidence that cannot be read counts as kept (refuse), never as absent.
   */
  private keptPublishedAttempt(job: JobRecord): boolean {
    // Only an interrupted row (or one an older build left queued) holds such an attempt; failed and cancelled rows keep their
    // ordinary restart and resume behaviour.
    if (job.state !== 'interrupted' && job.state !== 'queued') return false
    if (policyOf(job) === 'off' || job.kind !== 'pull' || job.publishProof === null || job.attempts < 1) return false
    if (lstatIdentity(job.destPath).kind !== 'file' || fileProof(job.destPath) !== job.publishProof) return false
    let rows
    try { rows = this.store.verificationHistory(job.id) } catch { return true }
    const mine = rows.filter(r => r.attempt === job.attempts && r.deviceConn === job.deviceConn && r.deviceId === job.deviceId)
    const staging = mine.find(r => r.phase === 'staging')
    if (!staging || staging.outcome !== 'verified' || staging.digest === null) return false
    // A published mismatch or change ends the idea of adopting this file; an ordinary restart is then the user's choice
    return !mine.some(r => r.phase === 'published' && (r.outcome === 'mismatch' || r.outcome === 'changed'))
  }

  /** A transfer the user paused or cancelled in this session goes back to the queue (same phone, same context). */
  requeue(id: string): JobRecord {
    if (this.rechecking.has(id)) throw new Error(RECHECKING_REFUSAL)
    const job = this.store.get(id)
    if (!job) throw new Error(`Unknown job ${id}`)
    if (this.keptPublishedAttempt(job)) throw new Error(KEPT_PUBLISHED_REFUSAL)
    assertTransition(job.state, 'queued')
    return this.store.update(id, { state: 'queued', failureCode: null, failureMessage: null, finishedAt: null, bytesDone: 0 })
  }

  /** A queued job the user cancelled before it started. */
  cancelQueued(id: string): void {
    const job = this.store.get(id)
    if (!job || job.state !== 'queued') return
    const now = this.env.now()
    this.store.update(id, { state: 'cancelled', failureCode: 'cancelled', failureMessage: failureText('cancelled'), finishedAt: now })
  }

  // --- file helpers ---------------------------------------------------------------------------

  private statLocal(p: string): Fingerprint | null {
    try {
      const s = fs.statSync(p)
      return s.isFile() ? { size: s.size, mtime: Math.floor(s.mtimeMs / 1000) } : null
    } catch { return null }
  }

  private statDest(kind: JobKind, ctx: DeviceContext, dest: string): Promise<Fingerprint | null> | Fingerprint | null {
    return kind === 'push' ? this.transport.statRemote(ctx, dest) : this.statLocal(dest)
  }

  private removeLocal(p: string | null): void {
    if (p) try { fs.rmSync(p, { force: true, recursive: true }) } catch { /* nothing to clean */ }
  }

  private remoteName(job: JobRecord, tag: string): string {
    // Fixed length, independent of the real name: a name near the 255-byte limit plus a suffix would not fit
    return path.posix.join(path.posix.dirname(job.destPath), `.droidwire-${tag}`)
  }

  /**
   * `attempt`: the attempt number the caller runs. When the row has moved on, because the attempt was ended elsewhere or a
   * newer one took the job over, the caller no longer owns it and nothing is written. A row still below that number
   * (the attempt never started) is the caller's own and is failed as before.
   */
  private fail(id: string, code: JobFailureCode, detail?: string, attempt?: number): JobRecord {
    const job = this.store.get(id)
    if (!job) throw new Error(`Unknown job ${id}`)
    if (attempt !== undefined && (job.attempts > attempt || (job.attempts === attempt && !isLive(job.state)))) return job
    let to = stateForFailure(code)
    // e.g. a cancel that lands during publishing cannot become 'cancelled'; it is a failure of that attempt
    if (!canTransition(job.state, to)) to = 'failed'
    assertTransition(job.state, to)
    const now = this.env.now()
    this.store.endAttempt(id, job.attempts, to, code, now)
    let message = failureText(code, detail)
    // A checksum-policy job that stops after a replace parked the original: always say where it is
    if (job.backupPath && policyOf(job) !== 'off' && !message.includes(job.backupPath)) message += `. The original is kept as ${job.backupPath}`
    return this.store.update(id, { state: to, failureCode: code, failureMessage: message, finishedAt: now })
  }

  // --- running ----------------------------------------------------------------------------------

  /** Run one attempt. Resolves with the final row; never rejects for transfer problems (they are recorded). */
  async run(id: string, ctx: DeviceContext, opts: ProgressOpts): Promise<JobRecord> {
    if (this.rechecking.has(id)) throw new RestartRefused(RECHECKING_REFUSAL)
    let job = this.store.get(id)
    if (!job) throw new Error(`Unknown job ${id}`)
    if (!isLive(job.state) && !this.live.has(id) && this.keptPublishedAttempt(job)) {
      // Never start an attempt over a kept published one. Put the row back to an interrupted state; attempt, proof, evidence,
      // temp and the retained original are not touched (the attempt row stays closed as it was).
      return this.store.update(id, { state: 'interrupted', failureCode: job.failureCode === 'cancelled' ? null : job.failureCode, failureMessage: KEPT_PUBLISHED_REFUSAL, finishedAt: job.finishedAt ?? this.env.now() })
    }
    this.live.add(id)
    const attemptNo = job.attempts + 1
    try {
      return await this.attempt(job, ctx, opts)
    } catch (err) {
      if (err instanceof SimulatedCrash) throw err
      job = this.store.get(id) ?? job
      if (!isLive(job.state) && job.state !== 'queued') return job
      // A newer attempt owns the row (and its temp path): nothing here may touch either
      if (job.attempts > attemptNo) return job
      const c = this.shuttingDown ? { code: 'app-quit' as const, message: '' } : classifyError(err)
      if (job.kind === 'push' && job.tempPath) await this.transport.removeRemote(ctx, job.tempPath).catch(() => {})
      else this.removeLocal(job.tempPath)
      return this.fail(id, c.code, c.message, attemptNo)
    } finally {
      this.live.delete(id)
    }
  }

  private async attempt(start: JobRecord, ctx: DeviceContext, opts: ProgressOpts): Promise<JobRecord> {
    const id = start.id
    const n = start.attempts + 1
    const isPush = start.kind === 'push'
    const isZip = start.kind === 'zip-pull'
    // Unique per attempt: after a crash the old adb child can still be aborted later, and adbd then deletes its partial
    // file by path. A restarted attempt must never share that path.
    const temp = isPush ? this.remoteName(start, `${id}-a${n}.part`) : path.join(path.dirname(start.destPath), `.droidwire-${id}-a${n}.part`)
    const previousTemp = start.tempPath

    assertTransition(start.state, 'running')
    this.store.update(id, { state: 'running', attempts: n, tempPath: temp, publishProof: null, deviceConn: ctx.serial, failureCode: null, failureMessage: null, bytesDone: 0 })
    this.store.beginAttempt({ jobId: id, n, startedAt: this.env.now(), deviceConn: ctx.serial, tempPath: temp })
    this.env.boundary?.('running')

    // 0. The policy stored with the job is captured once and governs the whole attempt. Only an individual adb pull with
    // no conflict has a checksum pipeline; any other route with a non-off policy must not run at all, because a quiet
    // fallback to size-only would claim less than the user asked for.
    const policy = policyOf(this.store.get(id) as JobRecord)
    const bind: AttemptBinding = { jobId: id, attempt: n, deviceConn: ctx.serial, deviceId: start.deviceId, policy }
    let remote: RemoteAdapter | null = null
    if (policy !== 'off') {
      if (!this.checksumRoute(this.store.get(id) as JobRecord, ctx)) return this.fail(id, 'unknown', CHECKSUM_NOT_IMPLEMENTED, n)
      try { remote = this.transport.checksum?.remoteAdapter(ctx) ?? null } catch { remote = null }
      if (remote === null && policy === 'required') return this.fail(id, 'checksum-unavailable', 'No checksum tool is available for this connection', n)
    }

    // 1. Right phone?
    const ident = await this.transport.identify(ctx)
    if (start.deviceId !== null && ident.id !== start.deviceId) return this.fail(id, 'device-mismatch', undefined, n)
    if (start.deviceId === null && n > 1) return this.fail(id, 'device-unidentified', undefined, n)

    // 2. Source unchanged since it was recorded? (A folder has no single fingerprint: a zip reflects the folder as it is now.)
    let srcFp: Fingerprint | null = null
    if (!isZip) {
      srcFp = isPush ? this.statLocal(start.sourcePath) : await this.transport.statRemote(ctx, start.sourcePath)
      if (srcFp === null) return this.fail(id, 'source-missing', undefined, n)
      if (start.sourceFp !== null && !sameFingerprint(srcFp, start.sourceFp)) return this.fail(id, 'source-changed', undefined, n)
      if (start.sourceFp === null) this.store.update(id, { sourceFp: srcFp, bytesTotal: srcFp.size })
    }

    // 3. A replace interrupted earlier may have left the approved original parked on the phone: put it back first
    if (isPush && start.backupPath) {
      const parked = await this.transport.statRemote(ctx, start.backupPath)
      const there = await this.transport.statRemote(ctx, start.destPath)
      if (parked && !there) {
        const r = await this.transport.moveNoClobber(ctx, start.backupPath, start.destPath)
        if (r !== 'moved') return this.fail(id, 'dest-changed', `The original is saved on the phone as ${start.backupPath}`, n)
        this.store.update(id, { backupPath: null })
      } else if (parked) {
        return this.fail(id, 'dest-changed', `A saved copy of the original is on the phone as ${start.backupPath}`, n)
      } else {
        this.store.update(id, { backupPath: null })
      }
    }

    // 3b. Same for a local replace under a checksum policy: a retained original (kept by an interrupted or failed attempt)
    // is never overwritten or forgotten. Restored if the destination is free, otherwise the job stops and names it.
    if (!isPush && policy !== 'off' && start.backupPath) {
      const parked = localExists(start.backupPath)
      const there = localExists(start.destPath)
      if (parked && !there) {
        try { fs.linkSync(start.backupPath, start.destPath); fs.unlinkSync(start.backupPath) } catch {
          return this.fail(id, 'dest-changed', `The original is kept as ${start.backupPath}`, n)
        }
        this.store.update(id, { backupPath: null })
      } else if (parked) {
        return this.fail(id, 'dest-changed', `A saved copy of the original is at ${start.backupPath}`, n)
      } else {
        this.store.update(id, { backupPath: null })
      }
    }

    // 4. Destination still as decided?
    const destFail = await this.checkDest(this.store.get(id) as JobRecord, ctx)
    if (destFail) return this.fail(id, destFail, undefined, n)

    // 5. Can this connection enforce the decision at all? Find out before a long upload, not after.
    if (isPush && !(await this.transport.canMoveNoClobber(ctx))) return this.fail(id, 'conflict-unenforceable', undefined, n)

    // 6. Room for it? (Mac side; the phone reports its own full-disk error)
    if (start.kind === 'pull' && srcFp) {
      fs.mkdirSync(path.dirname(start.destPath), { recursive: true })
      if (this.env.freeBytes(path.dirname(start.destPath)) < srcFp.size + SPACE_MARGIN) return this.fail(id, 'no-space', 'The Mac does not have enough free space for this file', n)
    }

    // 7. Clear leftovers of the earlier attempt, then transfer
    if (previousTemp && previousTemp !== temp) {
      if (isPush) await this.transport.removeRemote(ctx, previousTemp).catch(() => {})
      else this.removeLocal(previousTemp)
    }

    let lastWrite = 0
    const onProgress = (sent: number, total: number): void => {
      opts.onProgress(sent, total)
      const t = this.env.now()
      if (t - lastWrite >= PROGRESS_WRITE_MS) {
        lastWrite = t
        try { this.store.update(id, { bytesDone: sent, bytesTotal: total || this.store.get(id)?.bytesTotal || 0 }) } catch { /* progress is best effort */ }
      }
    }
    const popts = { signal: opts.signal, onProgress }

    if (isZip) await this.transport.zipPull(ctx, { id, sourcePath: start.sourcePath, tempPath: temp }, popts)
    else if (isPush) await this.transport.push(ctx, start.sourcePath, temp, popts)
    else await this.transport.pull(ctx, start.sourcePath, temp, popts)
    this.env.boundary?.('transferred')

    // 8. Complete copy of the right size, from a source that did not change meanwhile?
    const got = isPush ? await this.transport.statRemote(ctx, temp) : this.statLocal(temp)
    const expectSize = isZip ? (got?.size ?? 0) : (srcFp as Fingerprint).size
    if (!got || got.size !== expectSize || (isZip && got.size === 0)) {
      await this.discardTemp(ctx, start, temp)
      return this.fail(id, 'verify-failed', `Expected ${isZip ? 'a non-empty archive' : `${expectSize} bytes`}, got ${got ? got.size : 0}`, n)
    }
    if (!isZip) {
      const srcNow = isPush ? this.statLocal(start.sourcePath) : await this.transport.statRemote(ctx, start.sourcePath)
      if (!sameFingerprint(srcNow, srcFp)) {
        await this.discardTemp(ctx, start, temp)
        return this.fail(id, 'source-changed', undefined, n)
      }
    }

    // 8b. Content check of the staged copy (checksum policies only), after the size and source checks above
    let staging: VerificationInput | null = null
    if (policy !== 'off') {
      const s = await this.stageChecksum(bind, start, ctx, temp, srcFp as Fingerprint, expectSize, remote, opts.signal)
      if ('failed' in s) return s.failed
      staging = s.evidence
    }

    // 9. Publish. State and proof first, so a crash during publishing is distinguishable from one mid-copy.
    const proof = isPush ? null : fileProof(temp)
    if (policy === 'off') {
      this.store.update(id, { state: 'finalizing', publishProof: proof, bytesDone: expectSize, bytesTotal: expectSize })
    } else {
      const c = this.commitOrFail(bind, () => this.store.commitStaging({ ...bind, evidence: staging, publishProof: proof, bytes: expectSize }))
      if ('failed' in c) { await this.discardTemp(ctx, start, temp); return c.failed }
    }
    this.env.boundary?.('finalizing')
    const cur = this.store.get(id) as JobRecord
    const late = await this.checkDest(cur, ctx)
    if (late) {
      await this.discardTemp(ctx, start, temp)
      return this.fail(id, late, undefined, n)
    }
    this.env.boundary?.('prepublish')
    // A cancel that lands between the staging check and publication must not publish
    if (policy !== 'off' && opts.signal.aborted) throw new Error('Transfer cancelled')
    // Under a checksum policy the replaced original stays parked until the policy's completion conditions are met
    const keep = policy !== 'off'
    const result = isPush ? await this.publishRemote(cur, ctx, temp, keep) : this.publishLocal(cur, temp, keep)
    if (result) {
      await this.discardTemp(ctx, start, temp)
      return this.fail(id, result.code, result.detail, n)
    }
    this.env.boundary?.('published')

    const out = isPush ? await this.transport.statRemote(ctx, start.destPath) : this.statLocal(start.destPath)
    if (!out || out.size !== expectSize) return this.fail(id, 'verify-failed', `The published file is ${out ? out.size : 0} bytes, expected ${expectSize}`, n)
    if (policy === 'off') return this.complete(id, isZip ? 'none' : 'size', out.size)

    const pub = await this.verifyPublishedCopy(bind, start, out.size, staging as VerificationInput, remote, opts.signal)
    if ('failed' in pub) return pub.failed
    this.env.boundary?.('verified')
    // commitComplete keeps backupPath on the row; the parked original is released only once it has succeeded
    const done = this.commitOrFail(bind, () => this.store.commitComplete({ ...bind, evidence: pub.evidence, verify: 'size', bytes: out.size, finishedAt: this.env.now() }))
    if ('failed' in done) return done.failed
    this.env.boundary?.('committed')
    const final = done.job.backupPath ? await this.releaseBackup(ctx, done.job, done.job.backupPath, isPush) : done.job
    this.env.boundary?.('released')
    return final
  }

  /**
   * Release the replaced original after the job completed. The row keeps naming it until the release is confirmed: only
   * then is the path cleared. If it cannot be confirmed gone, or clearing the row fails, the row keeps naming it (a stale
   * name is harmless, a lost one is not); nothing is retried and nothing else is deleted.
   */
  private async releaseBackup(ctx: DeviceContext, job: JobRecord, aside: string, isPush: boolean): Promise<JobRecord> {
    const keep = (why: string): JobRecord => {
      try { return this.store.update(job.id, { failureMessage: `Completed. The original is kept as ${aside}. It was not removed: ${why}` }) } catch { return job }
    }
    const clear = (): JobRecord => { try { return this.store.update(job.id, { backupPath: null }) } catch { return job } }
    // The release can run long after the original was parked, so the name is only trusted after the object is checked
    // against the approved original recorded on the row. Anything that is not provably that file stays untouched.
    let approved: Fingerprint | null
    try { approved = this.store.get(job.id)?.destFp ?? null } catch { approved = null } // the row is the record, not the caller's copy
    try {
      if (isPush) {
        // statRemote reports a fingerprint only for a regular file (the phone's stat is not told to follow links) and
        // null both for "absent" and for "not a regular file", so null cannot clear the name or authorise a remove.
        const now = await this.transport.statRemote(ctx, aside)
        if (now === null) return keep('it could not be confirmed on the phone')
        if (approved === null || !sameFingerprint(now, approved)) return keep('it is no longer the file that was replaced')
        await this.transport.removeRemote(ctx, aside)
        return (await this.transport.statRemote(ctx, aside)) === null ? clear() : keep('the phone did not confirm the removal')
      }
      const id = lstatIdentity(aside)
      if (id.kind === 'absent') return clear() // positively nothing there: only the name goes
      if (id.kind !== 'file') return keep(id.kind === 'other' ? 'it is no longer a plain file' : 'it could not be checked')
      if (approved === null || !sameFingerprint(id.fp, approved)) return keep('it is no longer the file that was replaced')
      fs.unlinkSync(aside) // a plain unlink: never recursive, never through a link
      return lstatIdentity(aside).kind === 'absent' ? clear() : keep('removal could not be confirmed')
    } catch {
      return keep('it could not be confirmed')
    }
  }

  // --- checksum pipeline (individual adb pull, no conflict) ---------------------------------------------

  private checksumRoute(job: JobRecord, ctx: DeviceContext): boolean {
    return (job.kind === 'pull' || job.kind === 'push') && job.deviceTransport === 'adb' && ctx.transport === 'adb'
  }

  private evidence(b: AttemptBinding, phase: VerificationPhase, outcome: VerificationOutcome, reason: string | null, digest: string | null = null,
    source: VerificationInput['source'] = null, destination: VerificationInput['destination'] = null): VerificationInput {
    return {
      jobId: b.jobId, attempt: b.attempt, phase, outcome, reason: reason === null ? null : reason.slice(0, 200), digest, source, destination,
      deviceConn: b.deviceConn, deviceId: b.deviceId, checkedAt: this.env.now(),
    }
  }

  /** Audit row for a result that blocks the job. Best effort: a store problem here must not hide the real failure. */
  private recordBlocked(ev: VerificationInput): void {
    try { this.store.recordVerification(ev) } catch { /* the failure itself is recorded on the job */ }
  }

  /**
   * An atomic store commit. A rejection or a throw is a bookkeeping failure, never a verification result: the job fails
   * as 'unknown' (or with the checksum code the rejection means) and nothing is called verified.
   */
  private commitOrFail(b: AttemptBinding, commit: () => CommitResult): { job: JobRecord } | { failed: JobRecord } {
    const id = b.jobId
    let r: CommitResult
    try { r = commit() } catch (err) {
      return { failed: this.fail(id, 'unknown', `Could not record the checksum result (${err instanceof Error ? err.message : String(err)})`, b.attempt) }
    }
    if (r.ok) return { job: r.job }
    // Every failure below is guarded by the attempt number: a stale or bad-state rejection means this attempt no longer
    // owns the job, so the row (and a newer attempt's row) is left exactly as it is.
    switch (r.reason) {
      case 'blocked-outcome':
      case 'digest-conflict': return { failed: this.fail(id, 'checksum-mismatch', `The result was refused (${r.reason})`, b.attempt) }
      case 'policy-gate': return { failed: this.fail(id, 'checksum-unavailable', 'The checksum policy was not satisfied', b.attempt) }
      case 'stale':
      case 'bad-state': return { failed: this.fail(id, 'unknown', `Could not record the checksum result (${r.reason})`, b.attempt) }
      default: return { failed: this.fail(id, 'unknown', `Could not record the checksum result (${r.reason})`, b.attempt) }
    }
  }

  private cancelled(): Error { return new Error('Transfer cancelled') }

  /**
   * Hash the staged copy against the phone's file. Returns the staging evidence to commit, or the failed job row.
   * Mismatch or change never reaches publication; unavailable or failed hashing stops a required job and is recorded
   * as such (never as verified) for best-effort.
   */
  private async stageChecksum(
    b: AttemptBinding, start: JobRecord, ctx: DeviceContext, temp: string, srcFp: Fingerprint, expectSize: number,
    remote: RemoteAdapter | null, signal: AbortSignal,
  ): Promise<{ evidence: VerificationInput } | { failed: JobRecord }> {
    const id = b.jobId
    const stage = (o: VerificationOutcome, reason: string | null, digest: string | null = null, s: VerificationInput['source'] = null, d: VerificationInput['destination'] = null) =>
      this.evidence(b, 'staging', o, reason, digest, s, d)
    const block = async (ev: VerificationInput, code: JobFailureCode, detail: string): Promise<{ failed: JobRecord }> => {
      this.recordBlocked(ev)
      await this.discardTemp(ctx, start, temp)
      return { failed: this.fail(id, code, detail, b.attempt) }
    }
    const isPush = start.kind === 'push'
    let ev: VerificationInput
    if (remote === null) {
      ev = stage('unavailable', 'no checksum tool for this connection')
    } else {
      // Download: the phone file is the source and the staged Mac file the destination. Upload: the Mac source file against the
      // staged phone temp. Either way the source side is bound to the job fingerprint below.
      const out = await verifyTransfer(isPush
        ? { direction: 'upload', localPath: start.sourcePath, remotePath: temp, remote, signal }
        : { direction: 'download', localPath: temp, remotePath: start.sourcePath, remote, signal })
      switch (out.status) {
        case 'cancelled': throw this.cancelled()
        case 'verified': {
          if (!sameAsJobFp(out.source, srcFp)) return block(stage('changed', 'source differs from the recorded fingerprint', null, out.source, out.destination), 'source-changed', '')
          if (out.destination.size !== expectSize) return block(stage('mismatch', 'size-mismatch', null, out.source, out.destination), 'checksum-mismatch', 'The copy has a different size')
          ev = stage('verified', null, out.digest, out.source, out.destination)
          break
        }
        case 'mismatch': return block(stage('mismatch', out.reason, null, out.source, out.destination), 'checksum-mismatch', out.reason === 'size-mismatch' ? 'The copy has a different size' : 'The contents of the two copies differ')
        case 'changed':
          return block(stage('changed', `${out.side} changed during the check`), out.side === 'source' ? 'source-changed' : 'checksum-mismatch',
            out.side === 'source' ? '' : 'The copy changed while it was being checked')
        case 'unavailable': ev = stage('unavailable', out.reason); break
        case 'failed': ev = stage('failed', out.reason); break
      }
    }
    if (ev.outcome !== 'verified') {
      if (b.policy === 'required') return block(ev, 'checksum-unavailable', `Reason: ${ev.reason}`)
      // Best effort goes on with the size check only, but the source must still be the file that was copied
      const srcNow = isPush ? this.statLocal(start.sourcePath) : await this.transport.statRemote(ctx, start.sourcePath)
      if (!sameFingerprint(srcNow, srcFp)) {
        await this.discardTemp(ctx, start, temp)
        return { failed: this.fail(id, 'source-changed', undefined, b.attempt) }
      }
    }
    return { evidence: ev }
  }

  /** Check the published file against the staging digest. Evidence is explicit: skipped or failed is never reported as verified. */
  private async verifyPublishedCopy(
    b: AttemptBinding, start: JobRecord, size: number, staging: VerificationInput, remote: RemoteAdapter | null, signal: AbortSignal,
  ): Promise<{ evidence: VerificationInput } | { failed: JobRecord }> {
    const id = b.jobId
    const pub = (o: VerificationOutcome, reason: string | null, digest: string | null = null, d: VerificationInput['destination'] = null) =>
      this.evidence(b, 'published', o, reason, digest, staging.source, d)
    const kept = `The file stays at ${start.destPath}`
    if (staging.outcome !== 'verified' || staging.digest === null) {
      return { evidence: pub('skipped', 'no staging digest to compare against') }
    }
    // The published file is checked on its own side against the staging digest; the source is never read again.
    let out: PublishedOutcome
    if (start.kind === 'push') {
      if (remote === null) return { evidence: pub('unavailable', 'no checksum tool for this connection') }
      out = await verifyPublishedRemote({ remote, remotePath: start.destPath, expectedDigest: staging.digest, expectedSize: size, signal })
    } else {
      out = await verifyPublishedLocal({ path: start.destPath, expectedDigest: staging.digest, expectedSize: size, signal })
    }
    switch (out.status) {
      case 'cancelled': throw this.cancelled()
      case 'verified': return { evidence: pub('verified', null, out.digest, out.fingerprint) }
      case 'mismatch':
        this.recordBlocked(pub('mismatch', out.reason, null, out.fingerprint))
        return { failed: this.fail(id, 'checksum-mismatch', `The published file differs from the checked copy. ${kept}`, b.attempt) }
      case 'changed':
        this.recordBlocked(pub('changed', 'the published file changed during the check'))
        return { failed: this.fail(id, 'checksum-mismatch', `The published file changed during the check. ${kept}`, b.attempt) }
      default: {
        const ev = out.status === 'unavailable' ? pub('unavailable', out.reason) : pub('failed', out.reason)
        if (b.policy === 'required') {
          this.recordBlocked(ev)
          return { failed: this.fail(id, 'checksum-unavailable', `The published file could not be checked. ${kept}`, b.attempt) }
        }
        return { evidence: ev }
      }
    }
  }

  private async discardTemp(ctx: DeviceContext, job: JobRecord, temp: string): Promise<void> {
    if (job.kind === 'push') await this.transport.removeRemote(ctx, temp).catch(() => {})
    else this.removeLocal(temp)
  }

  private complete(id: string, verify: 'none' | 'size', bytes: number): JobRecord {
    const now = this.env.now()
    this.store.endAttempt(id, (this.store.get(id) as JobRecord).attempts, 'completed', null, now)
    assertTransition('finalizing', 'completed')
    return this.store.update(id, { state: 'completed', verify, bytesDone: bytes, bytesTotal: bytes, publishProof: null, backupPath: null, failureCode: null, failureMessage: null, finishedAt: now })
  }

  /** null = fine to write. Otherwise why not. */
  private async checkDest(job: JobRecord, ctx: DeviceContext): Promise<'dest-appeared' | 'dest-changed' | null> {
    const cur = await this.statDest(job.kind, ctx, job.destPath)
    if (cur === null) return null // nothing to overwrite; publishing is no-clobber
    if (job.conflict === 'none') return 'dest-appeared'
    return sameFingerprint(cur, job.destFp) ? null : 'dest-changed'
  }

  // --- publishing ---------------------------------------------------------------------------------

  /**
   * Local publish that cannot overwrite a file the user did not approve. Hard-link is atomic no-clobber. A replace first
   * moves the destination aside (atomic), checks that it is the approved file and only then links the new one; a file
   * that is not the approved one is put back untouched.
   */
  private publishLocal(job: JobRecord, temp: string, keepBackup = false): Publish {
    const dest = job.destPath
    const link = (): Publish => {
      try { fs.linkSync(temp, dest) } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { code: 'dest-appeared' }
        throw e
      }
      this.env.boundary?.('linked')
      fs.unlinkSync(temp)
      return null
    }
    if (job.conflict === 'none' || !fs.existsSync(dest)) return link()

    const aside = path.join(path.dirname(dest), `.droidwire-replaced-${job.id}-${job.attempts}`)
    this.store.update(job.id, { backupPath: aside })
    try {
      fs.renameSync(dest, aside)
    } catch (e) {
      this.store.update(job.id, { backupPath: null })
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return link()
      throw e
    }
    this.env.boundary?.('aside')
    try {
      if (!sameFingerprint(this.statLocal(aside), job.destFp)) {
        // Not the file the user agreed to replace: put it back exactly as it was
        return this.putBack(job, aside) ?? { code: 'dest-changed' }
      }
      const r = link()
      if (r) return { code: r.code, detail: `The original is kept as ${aside}` }
    } catch (e) {
      this.putBack(job, aside)
      throw e
    }
    if (keepBackup) return null // the original stays parked and recorded until completion
    fs.unlinkSync(aside)
    this.store.update(job.id, { backupPath: null })
    return null
  }

  /** Restore the parked original without clobbering; null when restored, else why it stayed. */
  private putBack(job: JobRecord, aside: string): Publish {
    try {
      fs.linkSync(aside, job.destPath)
      fs.unlinkSync(aside)
      this.store.update(job.id, { backupPath: null })
      return null
    } catch {
      return { code: 'dest-changed', detail: `Your file is kept as ${aside}` }
    }
  }

  private async publishRemote(job: JobRecord, ctx: DeviceContext, temp: string, keepBackup = false): Promise<Publish> {
    const dest = job.destPath
    const exists = (r: 'moved' | 'exists' | 'unsupported'): Publish =>
      r === 'unsupported' ? { code: 'conflict-unenforceable' } : r === 'exists' ? { code: 'dest-appeared' } : null
    const present = job.conflict === 'replace' ? await this.transport.statRemote(ctx, dest) : null
    if (!present) return exists(await this.transport.moveNoClobber(ctx, temp, dest))

    const aside = this.remoteName(job, `replaced-${job.id}-${job.attempts}`)
    this.store.update(job.id, { backupPath: aside })
    const parked = await this.transport.moveNoClobber(ctx, dest, aside)
    if (parked !== 'moved') {
      this.store.update(job.id, { backupPath: null })
      return parked === 'unsupported' ? { code: 'conflict-unenforceable' } : { code: 'dest-changed' }
    }
    this.env.boundary?.('aside')
    if (!sameFingerprint(await this.transport.statRemote(ctx, aside), job.destFp)) {
      const back = await this.transport.moveNoClobber(ctx, aside, dest)
      if (back === 'moved') this.store.update(job.id, { backupPath: null })
      return { code: 'dest-changed', detail: back === 'moved' ? undefined : `Your file is kept on the phone as ${aside}` }
    }
    const r = await this.transport.moveNoClobber(ctx, temp, dest)
    if (r !== 'moved') return { code: r === 'exists' ? 'dest-appeared' : 'conflict-unenforceable', detail: `The original is kept on the phone as ${aside}` }
    if (keepBackup) return null // the original stays parked and recorded until completion
    await this.transport.removeRemote(ctx, aside).catch(() => {})
    this.store.update(job.id, { backupPath: null })
    return null
  }

  // --- recheck (required, interrupted, individual adb pull; local only) ---------------------------------------

  /** Wait, boundedly, for rechecks that were told to stop. True when none is left. Used by the shutdown path. */
  async awaitRechecks(timeoutMs = 2000): Promise<boolean> {
    const pending = [...this.rechecking.values()].map(r => r.settled)
    if (pending.length === 0) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })
    try { return await Promise.race([Promise.all(pending).then(() => true), timeout]) } finally { clearTimeout(timer) }
  }

  /** Every precondition, checked before anything is hashed. Throws RecheckRefused; changes nothing. */
  private recheckPlan(id: string): { job: JobRecord; digest: string; staging: VerificationInput } {
    const job = this.store.get(id)
    if (!job) throw new RecheckRefused('Unknown job')
    if (job.state !== 'interrupted' || isLive(job.state) || this.live.has(id) || this.isTracked(id)) throw new RecheckRefused('Only an interrupted transfer can be rechecked')
    if (job.kind !== 'pull' || job.deviceTransport !== 'adb') throw new RecheckRefused('Only a copy from a phone over USB can be rechecked')
    if (policyOf(job) !== 'required') throw new RecheckRefused('This transfer did not ask for a required checksum')
    if (job.attempts < 1 || job.publishProof === null) throw new RecheckRefused('There is no saved file from this transfer to check')
    let rows: ReturnType<JobStore['currentVerifications']>
    try { rows = this.store.currentVerifications(id) } catch { throw new RecheckRefused('The checksum record could not be read') }
    const staging = rows.find(r => r.phase === 'staging')
    if (!staging || staging.outcome !== 'verified' || staging.digest === null || staging.source === null || staging.destination === null) throw new RecheckRefused('The copy was not checked before it was saved, so it cannot be rechecked')
    if (rows.some(r => r.phase === 'published')) throw new RecheckRefused('This transfer already has a final check recorded')
    if (staging.destination.size !== job.bytesTotal) throw new RecheckRefused('The recorded copy does not match the recorded size')
    let attempt: ReturnType<JobStore['attempts']>[number] | undefined
    try { attempt = this.store.attempts(id).find(a => a.n === job.attempts) } catch { attempt = undefined }
    if (!attempt || attempt.endedAt === null || attempt.deviceConn !== job.deviceConn) throw new RecheckRefused('The last attempt of this transfer is not closed')
    if (lstatIdentity(job.destPath).kind !== 'file' || fileProof(job.destPath) !== job.publishProof) throw new RecheckRefused('The saved file is missing, replaced or not the one this transfer wrote')
    return { job, digest: staging.digest, staging }
  }

  /**
   * Check the kept published file against the verified staging digest and, only when it matches, complete the job.
   * Contacts no phone and never transfers, renames, publishes or deletes the destination. A refusal throws
   * RecheckRefused before any work. The id is registered synchronously, before the first await.
   */
  async recheck(id: string): Promise<RecheckResult> {
    if (this.shuttingDown) throw new RecheckRefused('Droidwire is closing')
    if (this.rechecking.has(id)) throw new RecheckRefused('This transfer is already being checked')
    const { job, digest, staging } = this.recheckPlan(id)
    const ctl = new AbortController()
    let finish!: () => void
    const settled = new Promise<void>(resolve => { finish = resolve })
    this.rechecking.set(id, { ctl, settled })
    try {
      this.env.boundary?.('rechecking')
      const bind: AttemptBinding = { jobId: id, attempt: job.attempts, deviceConn: job.deviceConn, deviceId: job.deviceId, policy: 'required' }
      const stay = (status: 'unavailable' | 'failed' | 'cancelled', message: string): RecheckResult =>
        ({ status, message, job: (() => { try { return this.store.get(id) } catch { return null } })() ?? job })
      const out = await verifyPublishedLocal({
        path: job.destPath, expectedDigest: digest, expectedSize: staging.destination?.size, signal: ctl.signal,
        // A throwing seam stops the check; it never escapes the stream callback
        onChunk: () => { try { this.env.boundary?.('recheck-chunk') } catch { ctl.abort() } },
      })
      this.env.boundary?.('recheck-hashed')
      if (out.status === 'cancelled' || ctl.signal.aborted) return stay('cancelled', 'The check was stopped. The saved file was not changed.')
      if (out.status === 'unavailable') return stay('unavailable', 'The saved file could not be checked right now.')
      if (out.status === 'failed') return stay('failed', 'The saved file could not be read, so it was not checked.')
      // The disk is checked again after the hash: the database compare-and-set cannot see the bytes
      if (lstatIdentity(job.destPath).kind !== 'file' || fileProof(job.destPath) !== job.publishProof) {
        return stay('failed', 'The saved file changed while it was being checked, so nothing was recorded.')
      }
      const pub = (o: VerificationOutcome, reason: string | null, d: string | null, dest: VerificationInput['destination']) =>
        this.evidence(bind, 'published', o, reason, d, staging.source, dest)
      const evidence = out.status === 'verified' ? pub('verified', null, out.digest, out.fingerprint)
        : out.status === 'mismatch' ? pub('mismatch', out.reason, null, out.fingerprint)
        : pub('changed', 'the saved file changed during the check', null, null)
      let r: CommitResult
      try {
        r = this.store.commitRecheck({ ...bind, policy: 'required', publishProof: job.publishProof as string, evidence, bytes: job.bytesTotal, finishedAt: this.env.now() })
      } catch (err) {
        return stay('failed', `The result could not be recorded (${err instanceof Error ? err.message : String(err)}). Nothing was changed.`)
      }
      if (!r.ok) return stay('failed', RECHECK_REJECTIONS[r.reason] ?? `The result was not accepted (${r.reason}). Nothing was changed.`)
      this.env.boundary?.('recheck-committed')
      if (evidence.outcome !== 'verified') {
        const where = `The saved file stays at ${job.destPath}${r.job.backupPath ? ` and your original is kept as ${r.job.backupPath}` : ''}`
        let next = r.job
        try { next = this.store.update(id, { failureMessage: `${failureText('checksum-mismatch', 'The saved file differs from the checked copy')}. ${where}` }) } catch { /* the failure itself is recorded */ }
        return { status: 'mismatch', job: next }
      }
      // Completed: the replaced original is released only now, through the confirmed, identity-checked path (no phone is involved)
      const final = r.job.backupPath
        ? await this.releaseBackup({ transport: 'adb', serial: job.deviceConn }, r.job, r.job.backupPath, false)
        : r.job
      this.env.boundary?.('recheck-released')
      return { status: 'completed', job: final }
    } finally {
      this.rechecking.delete(id)
      finish()
    }
  }

  // --- lifecycle ---------------------------------------------------------------------------------

  /**
   * Startup: rows left live by a dead process become honest again. A job is completed only on proof that the
   * destination is the file this job wrote; anything ambiguous is interrupted. Returns how many were touched.
   */
  recover(): number {
    let touched = 0
    for (const job of this.store.list()) {
      if (job.state === 'queued') {
        this.markInterrupted(job, 'not-started', 'interrupted')
        touched++
        continue
      }
      if (job.state === 'completed' && job.backupPath && job.kind !== 'push' && !localExists(job.backupPath)) {
        // The release happened and the crash came before the row was cleared: nothing is left to name
        this.store.update(job.id, { backupPath: null, failureMessage: job.failureMessage?.startsWith('Completed. The original is kept as') ? null : job.failureMessage })
        touched++
        continue
      }
      if (job.state === 'completed' && policyOf(job) !== 'off' && job.kind === 'pull' && !job.backupPath) {
        // A crash between the completion commit and the release of a replaced original leaves it on disk unnamed (the
        // commit clears the row's path). Name it again; it is not deleted here.
        const aside = path.join(path.dirname(job.destPath), `.droidwire-replaced-${job.id}-${job.attempts}`)
        if (fs.existsSync(aside)) {
          this.store.update(job.id, { backupPath: aside, failureMessage: `Completed. The original is kept as ${aside}` })
          touched++
        }
        continue
      }
      if (!isLive(job.state)) continue
      touched++
      if (job.kind === 'push') {
        const note = policyOf(job) !== 'off' && job.backupPath ? `Your original is kept on the phone as ${job.backupPath}` : undefined
        this.markInterrupted(job, 'crash', 'interrupted', note)
        continue
      }

      const dest = fileProof(job.destPath)
      if (policyOf(job) !== 'off' && job.state === 'finalizing' && job.publishProof !== null && dest === job.publishProof) {
        // Other states (parked original, no proof) fall through to the shared recovery below.
        // A publish proof or a staged file shows only that this job wrote the destination, never that its content was
        // checked. Without current-attempt published evidence the job cannot complete: keep the published file and the
        // replaced original exactly as they are and say so.
        this.removeLocal(job.tempPath) // at most a second hard link to the published inode
        this.markInterrupted(job, 'crash', 'interrupted', this.unverifiedNote(job))
        continue
      }
      if (job.state === 'finalizing' && job.publishProof !== null && dest === job.publishProof) {
        const now = this.env.now()
        this.removeLocal(job.tempPath)
        if (job.backupPath) this.removeLocal(job.backupPath) // the replaced original; the new file is in place
        this.store.endAttempt(job.id, job.attempts, 'completed-after-crash', null, now)
        this.store.update(job.id, { state: 'completed', verify: job.kind === 'zip-pull' ? 'none' : 'size', bytesDone: job.bytesTotal, publishProof: null, backupPath: null, failureCode: null, failureMessage: null, finishedAt: now })
        continue
      }
      let note: string | undefined
      if (job.backupPath && fs.existsSync(job.backupPath)) {
        if (!fs.existsSync(job.destPath)) {
          try { fs.linkSync(job.backupPath, job.destPath); fs.unlinkSync(job.backupPath); this.store.update(job.id, { backupPath: null }) } catch { note = `Your original is kept as ${job.backupPath}` }
        } else {
          note = `Your original is kept as ${job.backupPath}`
        }
      }
      this.removeLocal(job.tempPath)
      this.markInterrupted(job, 'crash', 'interrupted', note)
    }
    return touched
  }

  /** Recovery note for a checksum-policy job that cannot be completed: what was left in place, and why it is not complete. */
  private unverifiedNote(job: JobRecord): string {
    const parts = [`Checksum verification had not finished, so the transfer was not marked completed. The new file was kept at ${job.destPath}`]
    if (job.backupPath) parts.push(`Your original is kept as ${job.backupPath}`)
    return parts.join('. ')
  }

  private markInterrupted(job: JobRecord, code: JobFailureCode, outcome = 'interrupted', note?: string): void {
    const now = this.env.now()
    if (job.attempts > 0) this.store.endAttempt(job.id, job.attempts, outcome, code, now)
    this.store.update(job.id, { state: 'interrupted', failureCode: code, failureMessage: `${failureText(code)}${note ? `. ${note}` : ''}`, finishedAt: now })
  }

  /** Normal quit: mark live and queued jobs interrupted and clean local temp before the adb children die. */
  shutdown(): void {
    this.shuttingDown = true
    for (const r of this.rechecking.values()) r.ctl.abort()
    for (const job of this.store.list()) {
      if (job.state === 'queued') { this.markInterrupted(job, 'not-started'); continue }
      if (!isLive(job.state)) continue
      if (job.kind !== 'push') this.removeLocal(job.tempPath)
      this.markInterrupted(job, 'app-quit')
    }
  }

  async dismiss(id: string): Promise<void> {
    if (this.rechecking.has(id)) throw new Error(RECHECKING_REFUSAL)
    const job = this.store.get(id)
    if (!job) return
    if (isLive(job.state) || this.live.has(id)) throw new Error('Cancel the transfer before dismissing it')
    // A row that names a retained original is the only record of where it is: it goes only once the file is confirmed gone
    if (job.backupPath && await this.backupExists(job) !== false) {
      throw new Error(`This transfer still holds your original file (${job.backupPath}). Remove or restore it first${job.kind === 'push' ? ', with the phone connected' : ''}.`)
    }
    if (this.rechecking.has(id)) throw new Error(RECHECKING_REFUSAL) // a recheck began while the backup was being looked at
    if (job.backupPath) this.store.update(id, { backupPath: null }) // positively gone: the store only deletes unnamed rows
    if (job.kind !== 'push') this.removeLocal(job.tempPath)
    this.store.delete(id)
  }

  /** Is the retained original still there? false only when positively confirmed gone; undefined-like uncertainty is true. */
  private async backupExists(job: JobRecord): Promise<boolean> {
    const backup = job.backupPath as string
    if (job.kind !== 'push') return localExists(backup)
    if (job.deviceId === null) return true
    try {
      const phones = (await this.transport.connected()).filter(d => d.id === job.deviceId && d.ctx.transport === job.deviceTransport)
      if (phones.length !== 1) return true
      return (await this.transport.statRemote(phones[0].ctx, backup)) !== null
    } catch { return true }
  }

  async list(): Promise<JobSummary[]> {
    let connected: Array<{ ctx: DeviceContext; id: string | null }> = []
    try { connected = await this.transport.connected() } catch { /* no adb: nothing is connected */ }
    return this.store.list().map(j => ({
      id: j.id, kind: j.kind, state: j.state, deviceTransport: j.deviceTransport, deviceLabel: j.deviceLabel,
      deviceIdentified: j.deviceId !== null,
      deviceConnected: j.deviceId !== null && connected.filter(d => d.id === j.deviceId && d.ctx.transport === j.deviceTransport).length === 1,
      sourcePath: j.sourcePath, destPath: j.destPath, fileName: path.basename(j.destPath),
      bytesTotal: j.bytesTotal, bytesDone: j.bytesDone, attempts: j.attempts,
      failureCode: j.failureCode, failureMessage: j.failureMessage, verify: j.verify,
      createdAt: j.createdAt, updatedAt: j.updatedAt,
      needsConfirm: j.state === 'failed' ? confirmationNeeded(j.failureCode) : null,
      tracked: this.isTracked(j.id) || this.rechecking.has(j.id),
      ...this.checksumProjection(j),
    }))
  }

  /** Digest-free checksum summary of the current attempt. Policy off yields no checksum (only a kept-original flag), so legacy summaries are unchanged. */
  private checksumProjection(j: JobRecord): ReturnType<typeof projectChecksum> {
    if (policyOf(j) === 'off') return projectChecksum({ ...j, publishedOnDisk: false }, [])
    let rows: unknown[] | null
    try { rows = this.store.currentVerifications(j.id) } catch { rows = null }
    // The stored publish proof is written before publishing, so it alone proves nothing. A pull counts as published only
    // when the destination really holds that proof now; pushes record no proof and never qualify.
    const publishedOnDisk = policyOf(j) === 'required' && j.state === 'interrupted' && j.kind !== 'push' && j.publishProof !== null &&
      lstatIdentity(j.destPath).kind === 'file' && fileProof(j.destPath) === j.publishProof
    return projectChecksum({ ...j, publishedOnDisk }, rows)
  }
}
