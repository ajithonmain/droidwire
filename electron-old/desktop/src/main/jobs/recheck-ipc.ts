import type { JobRecheckResult, JobRecheckStatus, JobSummary } from '@droidwire/shared'
import { assertOperationId } from '../lib/paths.ts'
import { RecheckRefused, type RecheckResult } from './runner.ts'

// The logic behind the `jobs:recheck` channel, kept free of Electron so it can be tested with injected dependencies.
// The renderer gets a status, an optional short message and the job's current summary; never the raw record, a digest or
// an error from the store.

export interface RecheckIpcDeps {
  /** True while the queue runs or holds this id (an ordinary transfer, not a recovered job). */
  queueHas(id: string): boolean
  recheck(id: string): Promise<RecheckResult>
  list(): Promise<JobSummary[]>
  /** Tell the renderer the job list changed. Called once the check is registered and once it has ended. */
  changed(): void
}

const MAX_MESSAGE = 300
const NOT_STARTED = 'The check could not be started.'
const IN_QUEUE = 'This transfer is in the transfers queue, so its saved file cannot be rechecked now.'

/**
 * Hex runs, parenthesised detail (the runner appends store or disk error text there) and anything shaped like a path
 * never leave the main process, whatever produced the text.
 */
export function cleanMessage(text: string): string {
  return text
    .replace(/\([^)]*\)/g, '')
    .replace(/[0-9a-fA-F]{32,}/g, '[hash]')
    .replace(/\S*\/\S*/g, '[path]')
    .replace(/\s+/g, ' ').replace(/\s+([.,])/g, '$1').trim().slice(0, MAX_MESSAGE)
}

const STATUSES: readonly JobRecheckStatus[] = ['completed', 'mismatch', 'unavailable', 'failed', 'cancelled']

/** A failed notification (destroyed window) must neither abort the handler nor mask the real result. */
function safeChanged(deps: RecheckIpcDeps): void {
  try { deps.changed() } catch { /* the renderer refreshes on its own schedule */ }
}

export async function handleRecheck(idRaw: unknown, deps: RecheckIpcDeps): Promise<JobRecheckResult> {
  const id = assertOperationId(idRaw)
  if (deps.queueHas(id)) throw new Error(IN_QUEUE)
  // recheck() registers the id synchronously, so the broadcast that follows already sees the row as in progress
  let pending: Promise<RecheckResult>
  try { pending = deps.recheck(id) } catch (err) { pending = Promise.reject(err) }
  safeChanged(deps)
  let out: RecheckResult
  try {
    out = await pending
  } catch (err) {
    // A refusal is written for the user; anything else (store, disk) is not shown
    if (err instanceof RecheckRefused) throw new Error(cleanMessage(err.message) || NOT_STARTED)
    console.error('[jobs:recheck] unexpected failure:', err instanceof Error ? err.message : err)
    throw new Error(NOT_STARTED)
  } finally {
    safeChanged(deps)
  }
  const status: JobRecheckStatus = STATUSES.includes(out.status) ? out.status : 'failed'
  let summary: JobSummary | null = null
  try { summary = (await deps.list()).find(j => j.id === id) ?? null } catch { summary = null }
  const message = out.status === 'completed' || out.status === 'mismatch' ? null : cleanMessage('message' in out ? out.message : '') || null
  return { status, message, summary }
}
