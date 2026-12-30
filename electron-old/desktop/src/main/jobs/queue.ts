import path from 'node:path'
import type { DeviceContext, JobRestartOptions, TransferProgress } from '@droidwire/shared'
import type { JobRecord } from './model.ts'
import type { CreateSpec, ProgressOpts } from './runner.ts'
import { SpeedMeter } from '../lib/speed.ts'

// The one transfer queue. It owns ordering, concurrency, pause/resume and cancellation; every entry is backed by a
// persisted job row that is created the moment the transfer is queued, so work that has not started survives a crash
// as a recoverable job. The renderer holds no queue state of its own: it renders the snapshots this emits.

/** The slice of JobRunner the queue needs (a fake in tests). */
export interface QueueRunner {
  create(spec: CreateSpec): Promise<JobRecord>
  run(id: string, ctx: DeviceContext, opts: ProgressOpts): Promise<JobRecord>
  requeue(id: string): JobRecord
  cancelQueued(id: string): void
  prepareRestart(id: string, options: JobRestartOptions): Promise<{ ctx: DeviceContext; job: JobRecord }>
  dismiss(id: string): Promise<void>
  shutdown(): void
  store: { get(id: string): JobRecord | null }
}

export interface QueueSink {
  /** Structure or status changed: the whole picture, newest first. */
  snapshot(entries: TransferProgress[]): void
  /** Byte counters of a running transfer. */
  progress(p: Pick<TransferProgress, 'id' | 'totalBytes' | 'transferredBytes' | 'speedBps'> & { status: 'active' }): void
  /** A job completed and was re-checked at its destination. */
  completed?(spec: CreateSpec): void
}

export interface EnqueueSpec {
  id: string
  kind: 'pull' | 'push' | 'zip-pull'
  ctx: DeviceContext
  sourcePath: string
  destPath: string
  /** Remote path shown in the panel (the source for a download, the destination for an upload). */
  displayPath: string
  fileName: string
}

interface Entry {
  view: TransferProgress
  spec: CreateSpec
  seq: number
  ready: boolean
  /** Paused while the native work is still stopping. */
  pausing: boolean
  wantResume: boolean
  controller: AbortController | null
}

const isRunning = (s: TransferProgress['status']): boolean => s === 'active' || s === 'cancelling'
const TERMINAL = new Set<TransferProgress['status']>(['done', 'error', 'cancelled'])

export class JobQueue {
  private readonly entries = new Map<string, Entry>()
  private readonly waiters = new Map<string, Array<(t: TransferProgress) => void>>()
  private seq = 0
  private pumping = false
  private readonly runner: QueueRunner
  private readonly sink: QueueSink
  private readonly maxActive: number

  constructor(runner: QueueRunner, sink: QueueSink, opts: { maxActive?: number } = {}) {
    this.runner = runner
    this.sink = sink
    this.maxActive = opts.maxActive ?? 3
  }

  /** Set by shutdown(): nothing pending may start any more. */
  private closed = false

  // --- views ----------------------------------------------------------------------------------

  snapshot(): TransferProgress[] {
    return [...this.entries.values()].sort((a, b) => b.seq - a.seq).map(e => ({ ...e.view }))
  }

  has(id: string): boolean { return this.entries.has(id) }

  private emit(): void { this.sink.snapshot(this.snapshot()) }

  /** Resolves with the final entry once the transfer is done, failed or cancelled. */
  waitFor(id: string): Promise<TransferProgress> {
    const e = this.entries.get(id)
    if (e && TERMINAL.has(e.view.status)) return Promise.resolve({ ...e.view })
    return new Promise(resolve => { this.waiters.set(id, [...(this.waiters.get(id) ?? []), resolve]) })
  }

  private settleWaiters(e: Entry): void {
    if (!TERMINAL.has(e.view.status)) return
    const list = this.waiters.get(e.view.id)
    if (!list) return
    this.waiters.delete(e.view.id)
    for (const w of list) w({ ...e.view })
  }

  // --- entering the queue -------------------------------------------------------------------------

  /** Queue a transfer. The row is persisted before this resolves; the entry is visible at once. */
  async enqueue(s: EnqueueSpec): Promise<void> {
    if (this.entries.has(s.id)) throw new Error(`Transfer ${s.id} is already queued`)
    const isPush = s.kind === 'push'
    const e: Entry = {
      view: {
        id: s.id, fileName: s.fileName, filePath: s.displayPath, direction: isPush ? 'upload' : 'download',
        totalBytes: 0, transferredBytes: 0, speedBps: 0, status: 'pending', device: s.ctx,
        ...(isPush ? {} : { kind: s.kind === 'zip-pull' ? 'folder' as const : 'file' as const }),
      },
      spec: { id: s.id, kind: s.kind, ctx: s.ctx, sourcePath: s.sourcePath, destPath: s.destPath },
      seq: ++this.seq, ready: false, pausing: false, wantResume: false, controller: null,
    }
    this.entries.set(s.id, e)
    this.emit()
    try {
      await this.runner.create(e.spec)
    } catch (err) {
      this.fail(e, err)
      throw err
    }
    if (!this.entries.has(s.id)) {
      // Dismissed while its record was still being written: leave no orphan behind
      this.runner.cancelQueued(s.id)
      await this.runner.dismiss(s.id)
      return
    }
    e.ready = true
    this.pump()
  }

  /** A job found after a relaunch rejoins the queue as an ordinary transfer, on the phone it belongs to. */
  async adopt(id: string, options: JobRestartOptions): Promise<void> {
    if (this.entries.has(id)) throw new Error('That transfer is already in the queue')
    const { ctx, job } = await this.runner.prepareRestart(id, options)
    const isPush = job.kind === 'push'
    this.entries.set(id, {
      view: {
        id, fileName: path.basename(job.destPath), filePath: isPush ? job.destPath : job.sourcePath, direction: isPush ? 'upload' : 'download',
        totalBytes: job.bytesTotal, transferredBytes: 0, speedBps: 0, status: 'pending', device: ctx,
        ...(isPush ? {} : { kind: job.kind === 'zip-pull' ? 'folder' as const : 'file' as const }),
      },
      spec: { id, kind: job.kind, ctx, sourcePath: job.sourcePath, destPath: job.destPath },
      seq: ++this.seq, ready: true, pausing: false, wantResume: false, controller: null,
    })
    this.emit()
    this.pump()
  }

  // --- scheduling ---------------------------------------------------------------------------------

  private pump(): void {
    if (this.pumping || this.closed) return
    this.pumping = true
    try {
      let slots = this.maxActive - [...this.entries.values()].filter(e => isRunning(e.view.status)).length
      const waiting = [...this.entries.values()].filter(e => e.view.status === 'pending' && e.ready).sort((a, b) => a.seq - b.seq)
      for (const e of waiting) {
        if (slots <= 0) break
        slots--
        this.start(e)
      }
    } finally {
      this.pumping = false
    }
  }

  private start(e: Entry): void {
    e.controller = new AbortController()
    e.view.status = 'active'
    e.view.transferredBytes = 0
    e.view.speedBps = 0
    e.view.error = undefined
    e.view.failureCode = undefined
    const meter = new SpeedMeter()
    this.emit()
    this.runner.run(e.spec.id, e.spec.ctx, {
      signal: e.controller.signal,
      onProgress: (sent, total) => {
        if (e.view.status !== 'active' && e.view.status !== 'cancelling') return
        e.view.transferredBytes = sent
        if (total) e.view.totalBytes = total
        e.view.speedBps = meter.sample(sent)
        this.sink.progress({ id: e.view.id, totalBytes: e.view.totalBytes, transferredBytes: sent, speedBps: e.view.speedBps, status: 'active' })
      },
    }).then(job => this.finish(e, job), err => this.fail(e, err))
  }

  private finish(e: Entry, job: JobRecord): void {
    if (!this.entries.has(e.view.id)) return
    e.controller = null
    e.view.speedBps = 0
    if (job.state === 'completed') {
      // Finished anyway, even if a cancel or pause was requested: the file exists, so say so
      e.view.status = 'done'
      e.view.transferredBytes = e.view.totalBytes = job.bytesTotal
      if (e.view.direction === 'download') e.view.localPath = job.destPath
      e.pausing = false
      this.sink.completed?.(e.spec)
    } else if (job.failureCode === 'cancelled') {
      if (e.pausing) {
        e.pausing = false
        if (e.wantResume) { e.wantResume = false; this.requeue(e) } else e.view.status = 'paused'
      } else {
        e.view.status = 'cancelled'
      }
    } else {
      e.view.status = 'error'
      e.view.error = job.failureMessage ?? 'Transfer failed'
      e.view.failureCode = job.failureCode ?? undefined
    }
    this.emit()
    this.settleWaiters(e)
    this.pump()
  }

  private fail(e: Entry, err: unknown): void {
    e.controller = null
    e.view.status = 'error'
    e.view.speedBps = 0
    e.view.error = err instanceof Error ? err.message : String(err)
    this.emit()
    this.settleWaiters(e)
    this.pump()
  }

  private requeue(e: Entry): void {
    try {
      if (this.runner.store.get(e.view.id)?.state === 'cancelled') this.runner.requeue(e.view.id)
      e.view.status = 'pending'
      e.view.error = undefined
    } catch (err) {
      this.fail(e, err)
    }
  }

  // --- user actions -------------------------------------------------------------------------------

  /**
   * Cancel. One that never started (queued or paused) is cancelled at once. A running one is 'cancelling' until the
   * native work has stopped, so the UI never claims a cancellation that is still in progress.
   */
  cancel(id: string): void {
    const e = this.entries.get(id)
    if (!e) return
    const st = e.view.status
    if (st === 'active') {
      e.view.status = 'cancelling'
      e.view.speedBps = 0
      e.view.cancelRequestedAt = Date.now()
      e.controller?.abort()
      this.emit()
    } else if (st === 'pending' || st === 'paused') {
      if (e.pausing) { e.pausing = false; e.wantResume = false } // winding down already; it ends cancelled
      this.runner.cancelQueued(id)
      if (!e.pausing) e.view.status = 'cancelled'
      e.view.speedBps = 0
      this.emit()
      this.settleWaiters(e)
      this.pump()
    }
  }

  /** Only queued transfers and active downloads can pause: an upload cannot be stopped and restarted from here. */
  canPause(id: string): boolean {
    const e = this.entries.get(id)
    return !!e && (e.view.status === 'pending' || (e.view.status === 'active' && e.view.direction === 'download'))
  }

  pause(id: string): void {
    const e = this.entries.get(id)
    if (!e || !this.canPause(id)) return
    if (e.view.status === 'pending') {
      e.view.status = 'paused'
    } else {
      // adb cannot suspend a transfer: stop it; resume starts it again from the beginning
      e.pausing = true
      e.view.status = 'paused'
      e.view.speedBps = 0
      e.controller?.abort()
    }
    this.emit()
    this.pump()
  }

  resume(id: string): void {
    const e = this.entries.get(id)
    if (!e || e.view.status !== 'paused') return
    if (e.pausing) { e.wantResume = true; return } // still stopping; it requeues itself when it has
    this.requeue(e)
    this.emit()
    this.pump()
  }

  /** Move a queued transfer earlier or later in run order. */
  reorder(id: string, dir: 'up' | 'down'): void {
    const waiting = [...this.entries.values()].filter(e => e.view.status === 'pending').sort((a, b) => a.seq - b.seq)
    const pos = waiting.findIndex(e => e.view.id === id)
    if (pos < 0) return
    const other = waiting[dir === 'up' ? pos - 1 : pos + 1]
    if (!other) return
    ;[waiting[pos].seq, other.seq] = [other.seq, waiting[pos].seq]
    this.emit()
  }

  /** Acknowledge a transfer: a failed or cancelled one discards its saved record so it does not come back after a relaunch. */
  async dismiss(id: string): Promise<void> {
    const e = this.entries.get(id)
    if (!e || isRunning(e.view.status) || e.pausing) return
    if (e.view.status !== 'done') {
      this.runner.cancelQueued(id)
      await this.runner.dismiss(id)
    }
    this.entries.delete(id)
    e.view.status = e.view.status === 'done' ? 'done' : 'cancelled'
    this.settleWaiters(e)
    this.emit()
    this.pump()
  }

  /**
   * Retry a failed transfer: the same job goes back through the restart rules (same phone by identity, source and
   * destination fingerprints). If those rules need the user's decision, the entry leaves the queue and the job is
   * offered under "Unfinished transfers" with the reason and the confirmation; nothing is hidden or retried blindly.
   */
  async retry(id: string): Promise<void> {
    const e = this.entries.get(id)
    if (!e || (e.view.status !== 'error' && e.view.status !== 'cancelled')) return
    this.entries.delete(id)
    this.settleWaiters(e)
    try {
      await this.adopt(id, {})
    } catch (err) {
      this.emit()
      throw err
    }
  }

  /** Normal quit: persist the right state first, then stop the native work. */
  shutdown(): void {
    this.closed = true // aborted work winds down without anything new starting
    this.runner.shutdown()
    for (const e of this.entries.values()) e.controller?.abort()
  }
}
