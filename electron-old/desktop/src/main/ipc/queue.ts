import type { JobRestartOptions } from '@droidwire/shared'
import { broadcast, handle } from './common.ts'
import { resolveContext } from '../device-manager.ts'
import { queue, jobs, jobsStatus } from '../jobs/service.ts'
import { downloadsDir } from '../settings.ts'
import { assertLocalPath, assertOperationId, assertRemotePath, joinInside, safeFileName } from '../lib/paths.ts'
import type { EnqueueSpec } from '../jobs/queue.ts'
import { handleRecheck } from '../jobs/recheck-ipc.ts'

// IPC for the one transfer queue. The renderer sends intents (queue this, cancel that) and renders the snapshots the
// queue emits; it never holds queue state. Device context, destination folder and conflict decision are captured here,
// at queue time, and persisted with the job.

function parseRestartOptions(raw: unknown): JobRestartOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object') throw new Error('Invalid restart options')
  const { acceptSourceChange, acceptDestChange } = raw as Record<string, unknown>
  if (acceptSourceChange !== undefined && typeof acceptSourceChange !== 'boolean') throw new Error('Invalid restart options')
  if (acceptDestChange !== undefined && typeof acceptDestChange !== 'boolean') throw new Error('Invalid restart options')
  return { acceptSourceChange, acceptDestChange }
}

function downloadSpec(remotePathRaw: unknown, fileNameRaw: unknown, idRaw: unknown, ctxRaw: unknown, folder: boolean): EnqueueSpec {
  const id = assertOperationId(idRaw)
  const remotePath = assertRemotePath(remotePathRaw)
  const ctx = resolveContext(ctxRaw)
  const name = folder ? `${safeFileName(String(fileNameRaw).replace(/\.zip$/i, ''))}.zip` : safeFileName(fileNameRaw)
  return {
    id, kind: folder ? 'zip-pull' : 'pull', ctx, sourcePath: remotePath, destPath: joinInside(downloadsDir(), name),
    displayPath: remotePath, fileName: name,
  }
}

function uploadSpec(localPathRaw: unknown, remoteDirRaw: unknown, destNameRaw: unknown, idRaw: unknown, ctxRaw: unknown): EnqueueSpec {
  const id = assertOperationId(idRaw)
  const localPath = assertLocalPath(localPathRaw)
  const dir = assertRemotePath(remoteDirRaw).replace(/\/+$/, '')
  const name = safeFileName(destNameRaw)
  const remotePath = assertRemotePath(`${dir}/${name}`)
  return { id, kind: 'push', ctx: resolveContext(ctxRaw), sourcePath: localPath, destPath: remotePath, displayPath: remotePath, fileName: name }
}

export function registerQueueHandlers(): void {
  handle('queue:snapshot', () => queue().snapshot())
  handle('queue:download', (_e, remotePath, fileName, id, ctx, kind) => queue().enqueue(downloadSpec(remotePath, fileName, id, ctx, kind === 'folder')))
  handle('queue:upload', (_e, localPath, remoteDir, destName, id, ctx) => queue().enqueue(uploadSpec(localPath, remoteDir, destName, id, ctx)))
  handle('queue:cancel', (_e, id) => { queue().cancel(assertOperationId(id)) })
  handle('queue:pause', (_e, id) => { queue().pause(assertOperationId(id)) })
  handle('queue:resume', (_e, id) => { queue().resume(assertOperationId(id)) })
  handle('queue:reorder', (_e, id, dir) => {
    if (dir !== 'up' && dir !== 'down') throw new Error('Invalid direction')
    queue().reorder(assertOperationId(id), dir)
  })
  handle('queue:retry', (_e, id) => queue().retry(assertOperationId(id)))
  handle('queue:dismiss', (_e, id) => queue().dismiss(assertOperationId(id)))

  // Recovered or finished jobs
  handle('jobs:list', () => jobs().list())
  handle('jobs:status', () => jobsStatus())
  handle('jobs:restart', async (_e, idRaw, optionsRaw) => {
    const id = assertOperationId(idRaw)
    await queue().adopt(id, parseRestartOptions(optionsRaw))
    return (await jobs().list()).find(j => j.id === id) ?? null
  })
  handle('jobs:recheck', (_e, idRaw) => handleRecheck(idRaw, {
    queueHas: id => queue().has(id),
    recheck: id => jobs().recheck(id),
    list: () => jobs().list(),
    changed: () => broadcast('jobs-changed'),
  }))
  handle('jobs:dismiss', async (_e, idRaw) => {
    const id = assertOperationId(idRaw)
    if (queue().has(id)) { await queue().dismiss(id); return }
    await jobs().dismiss(id)
  })

  // Calls kept for scripts and the hardware drivers: queue it, wait for the outcome, return the destination
  handle('adb:pull', async (_e, remotePath, fileName, id, ctx) => {
    const spec = downloadSpec(remotePath, fileName, id, ctx, false)
    await queue().enqueue(spec)
    return settle(spec.id, spec.destPath)
  })
  handle('adb:zip-pull', async (_e, remotePath, folderName, id, ctx) => {
    const spec = downloadSpec(remotePath, folderName, id, ctx, true)
    await queue().enqueue(spec)
    return settle(spec.id, spec.destPath)
  })
  handle('adb:push', async (_e, localPath, remotePath, id, ctx) => {
    const path = assertRemotePath(remotePath)
    const dir = path.slice(0, path.lastIndexOf('/')) || '/'
    const spec = uploadSpec(localPath, dir, path.slice(path.lastIndexOf('/') + 1), id, ctx)
    await queue().enqueue(spec)
    await settle(spec.id, '')
  })
  handle('adb:cancel-transfer', (_e, id) => { queue().cancel(assertOperationId(id)) })
}

async function settle(id: string, result: string): Promise<string> {
  const final = await queue().waitFor(id)
  if (final.status === 'done') return result
  throw new Error(final.status === 'cancelled' ? 'Transfer cancelled' : (final.error ?? 'Transfer failed'))
}
