import type { DeviceContext, TransferProgress } from '@droidwire/shared'
import { SettleRegistry } from './settle.ts'
import { cleanIpcError } from './errors.ts'

// The renderer's view of the transfer queue. The queue itself - ordering, concurrency, pause/resume, cancellation and
// the persisted job behind every entry - lives in the main process. This class sends intents and renders the snapshots
// it receives; it keeps no state that could disagree with the queue. (Exceptions: an enqueue the main process
// rejected is shown as a local error, and upload promises are settled here, where the callers are.)

export interface TransferClientApi {
  queueSnapshot(): Promise<TransferProgress[]>
  queueDownload(remotePath: string, fileName: string, id: string, ctx: DeviceContext, kind: 'file' | 'folder'): Promise<void>
  queueUpload(localPath: string, remoteDir: string, destName: string, id: string, ctx: DeviceContext): Promise<void>
  queueCancel(id: string): Promise<void>
  queuePause(id: string): Promise<void>
  queueResume(id: string): Promise<void>
  queueReorder(id: string, dir: 'up' | 'down'): Promise<void>
  queueDismiss(id: string): Promise<void>
  queueRetry(id: string): Promise<void>
  onQueueChanged(cb: (entries: TransferProgress[]) => void): () => void
  onTransferProgress(cb: (p: unknown) => void): () => void
}

export interface BatchSummary { total: number; done: number; failed: number }

export interface ClientOptions {
  /** A transfer finished successfully (recorded once per transfer). */
  onRecordDone?: (t: TransferProgress) => void
  /** The queue drained after running at least one transfer. */
  onBatchComplete?: (summary: BatchSummary) => void
}

const isBusy = (t: TransferProgress): boolean => t.status === 'active' || t.status === 'pending' || t.status === 'paused' || t.status === 'cancelling'
const message = (e: unknown): string => cleanIpcError(e instanceof Error ? e.message : String(e))

export class TransferClient {
  private remote: TransferProgress[] = []
  private local: TransferProgress[] = [] // enqueues the main process refused
  private entries: TransferProgress[] = []
  private readonly listeners = new Set<() => void>()
  private readonly settler = new SettleRegistry()
  private readonly recorded = new Set<string>()
  private readonly errored = new Set<string>()
  private batch: BatchSummary = { total: 0, done: 0, failed: 0 }
  private inFlight = 0
  private wasBusy = false
  private readonly api: TransferClientApi
  private readonly opts: ClientOptions

  constructor(api: TransferClientApi, opts: ClientOptions = {}) {
    this.api = api
    this.opts = opts
  }

  getSnapshot = (): TransferProgress[] => this.entries
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l) } }

  /** Load the current queue and follow it. Returns the unsubscribe function. */
  connect(): () => void {
    const off = [this.api.onQueueChanged(e => this.apply(e)), this.api.onTransferProgress(p => this.handleProgress(p as Partial<TransferProgress> & { id: string }))]
    this.api.queueSnapshot().then(e => this.apply(e)).catch(() => {})
    return () => off.forEach(f => f())
  }

  private publish(): void {
    this.entries = [...this.local, ...this.remote]
    for (const l of this.listeners) l()
  }

  /** The queue changed. Newest first. */
  apply(entries: TransferProgress[]): void {
    for (const t of entries) {
      if (t.status === 'done' && !this.recorded.has(t.id)) { this.recorded.add(t.id); this.batch.done++; this.opts.onRecordDone?.(t) }
      if ((t.status === 'error') && !this.errored.has(t.id)) { this.errored.add(t.id); this.batch.failed++ }
      if (t.status === 'done') this.settler.settle(t.id, true)
      else if (t.status === 'error' || t.status === 'cancelled') this.settler.settle(t.id, false)
    }
    // An entry that vanished (dismissed) can no longer finish
    const ids = new Set(entries.map(t => t.id))
    for (const old of this.remote) if (!ids.has(old.id)) this.settler.settle(old.id, false)
    this.remote = entries
    this.publish()
    this.checkDrained()
  }

  /** Byte counters of a running transfer; status changes come only from snapshots. */
  handleProgress(p: Partial<TransferProgress> & { id: string }): void {
    const i = this.remote.findIndex(t => t.id === p.id)
    if (i < 0 || (this.remote[i].status !== 'active' && this.remote[i].status !== 'cancelling')) return
    const next = [...this.remote]
    next[i] = { ...next[i], totalBytes: p.totalBytes ?? next[i].totalBytes, transferredBytes: p.transferredBytes ?? next[i].transferredBytes, speedBps: p.speedBps ?? next[i].speedBps }
    this.remote = next
    this.publish()
  }

  private checkDrained(): void {
    const busy = this.inFlight > 0 || this.remote.some(isBusy)
    if (this.wasBusy && !busy) {
      const s = { ...this.batch, total: Math.max(this.batch.total, this.batch.done + this.batch.failed) }
      this.batch = { total: 0, done: 0, failed: 0 }
      this.opts.onBatchComplete?.(s)
    }
    this.wasBusy = busy
  }

  private refused(id: string, fileName: string, filePath: string, direction: 'download' | 'upload', ctx: DeviceContext, e: unknown, kind?: 'file' | 'folder'): void {
    this.settler.settle(id, false)
    this.errored.add(id)
    this.batch.failed++
    this.local = [{ id, fileName, filePath, direction, totalBytes: 0, transferredBytes: 0, speedBps: 0, status: 'error', error: message(e), device: ctx, ...(kind ? { kind } : {}) }, ...this.local]
    this.publish()
  }

  private send(work: Promise<void>, onRefused: (e: unknown) => void): void {
    this.inFlight++
    this.wasBusy = true
    work.catch(onRefused).finally(() => { this.inFlight--; this.checkDrained() })
  }

  // --- intents ------------------------------------------------------------------------------------

  /** Queue a download for the device the user was looking at when they asked. Returns the transfer id. */
  download(remotePath: string, fileName: string, ctx: DeviceContext, kind: 'file' | 'folder' = 'file'): string {
    const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    this.batch.total++
    this.send(this.api.queueDownload(remotePath, fileName, id, ctx, kind), e => this.refused(id, fileName, remotePath, 'download', ctx, e, kind))
    return id
  }

  /** Queue an upload. Resolves true on success; false on failure, cancellation or dismissal. */
  upload(localPath: string, remoteDirPath: string, destName: string | undefined, ctx: DeviceContext): Promise<boolean> {
    const fileName = destName ?? localPath.split('/').pop() ?? 'file'
    const id = `ul-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    this.batch.total++
    const outcome = this.settler.wait(id)
    this.send(this.api.queueUpload(localPath, remoteDirPath, fileName, id, ctx), e => this.refused(id, fileName, `${remoteDirPath.replace(/\/$/, '')}/${fileName}`, 'upload', ctx, e))
    return outcome
  }

  async cancel(id: string): Promise<void> { try { await this.api.queueCancel(id) } catch { /* already finished */ } }
  async pause(id: string): Promise<void> { try { await this.api.queuePause(id) } catch { /* already finished */ } }
  resume(id: string): void { this.api.queueResume(id).catch(() => {}) }
  reorder(id: string, dir: 'up' | 'down'): void { this.api.queueReorder(id, dir).catch(() => {}) }

  /** Only queued transfers and active downloads can pause. */
  canPause = (t: TransferProgress): boolean => t.status === 'pending' || (t.status === 'active' && t.direction === 'download')

  dismiss(id: string): void {
    if (this.local.some(t => t.id === id)) { this.local = this.local.filter(t => t.id !== id); this.publish(); return }
    this.api.queueDismiss(id).catch(() => {})
  }

  /**
   * Retry. A transfer the queue refused never had a record, so it is simply queued again. Any other failed transfer
   * restarts as the same job, on the phone it belongs to, under the same safety checks.
   */
  retry(t: TransferProgress): void {
    if (this.local.some(x => x.id === t.id)) {
      this.dismiss(t.id)
      if (t.direction === 'download' && t.device) this.download(t.filePath, t.fileName, t.device, t.kind ?? 'file')
      return
    }
    this.api.queueRetry(t.id).catch(() => {}) // a refusal moves the job to the unfinished list, which explains why
  }
}
