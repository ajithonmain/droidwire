import { app } from 'electron'
import path from 'node:path'
import type { JobsStatus } from '@droidwire/shared'
import { JobRunner, type JobTransport } from './runner.ts'
import { JobQueue } from './queue.ts'
import { broadcast } from '../ipc/common.ts'
import { markUploaded } from '../ipc/transfers.ts'
import { openJobStore } from './store.ts'
import { realJobTransport } from './adapter.ts'
import { sweepOrphans } from './orphans.ts'
import { downloadsDir } from '../settings.ts'
import { shutdownJobsOrdered } from './service-shutdown.ts'

// The process-wide job runner. Created once at app start: opens the store,
// repairs whatever a dead process left behind, prunes by retention.

let runner: JobRunner | null = null
let jobQueue: JobQueue | null = null
let status: JobsStatus = { engine: 'memory', sqliteVersion: null, schemaVersion: 0, warning: 'Transfer history is not initialised', recoveredOnLaunch: 0 }

const WEEK = 7 * 24 * 60 * 60 * 1000

export function initJobs(zipPull: JobTransport['zipPull']): JobsStatus {
  const opened = openJobStore(path.join(app.getPath('userData'), 'jobs'))
  runner = new JobRunner(opened.store, realJobTransport(zipPull))
  jobQueue = new JobQueue(runner, {
    snapshot: entries => broadcast('transfer-queue', entries),
    progress: p => broadcast('transfer-progress', p),
    completed: spec => { if (spec.kind === 'push') markUploaded(spec.sourcePath) },
  })
  const q = jobQueue
  runner.isTracked = id => q.has(id)
  let recovered = 0
  try {
    recovered = runner.recover()
    opened.store.prune(Date.now())
    const referenced = new Set(opened.store.list().flatMap(j => (j.tempPath ? [j.tempPath] : [])))
    sweepOrphans(downloadsDir(), referenced, WEEK)
  } catch (err) {
    console.error('[jobs] startup recovery failed:', err instanceof Error ? err.message : err)
  }
  status = { ...opened.status, recoveredOnLaunch: recovered }
  console.log(`[jobs] engine=${status.engine} sqlite=${status.sqliteVersion} schema=${status.schemaVersion} recovered=${recovered}${status.warning ? ` warning="${status.warning}"` : ''}`)
  return status
}

export function jobs(): JobRunner {
  if (!runner) throw new Error('Jobs are not initialised')
  return runner
}

export function queue(): JobQueue {
  if (!jobQueue) throw new Error('Jobs are not initialised')
  return jobQueue
}

export function jobsStatus(): JobsStatus {
  return status
}

/**
 * Quit step. Stops the queue (which aborts rechecks) and then waits, boundedly, for rechecks to settle. The store is not
 * closed here: queued work that was just aborted still reads it while it winds down, and process exit closes it. An
 * unsettled recheck is reported by throwing, which the ordered quit sequence logs before it carries on.
 */
export async function shutdownJobs(): Promise<void> {
  const r = runner
  const q = jobQueue
  await shutdownJobsOrdered({
    stop: () => { q?.shutdown() },
    awaitRechecks: ms => r?.awaitRechecks(ms) ?? Promise.resolve(true),
  })
}
