// Ordered stop of the job machinery, free of Electron so the ordering can be tested. Rechecks are told to stop and then
// awaited before anything may close the store; if one has not settled, the store is left open and the problem is reported.

export interface ShutdownDeps {
  /** Persist interrupted states and abort native work and rechecks (JobQueue.shutdown). */
  stop(): void
  /** Resolves true when no recheck is left running; false on timeout. */
  awaitRechecks(timeoutMs: number): Promise<boolean>
  /** Optional. Called only after stop() succeeded and every recheck has settled. */
  closeStore?(): void
  timeoutMs?: number
}

export const RECHECK_SETTLE_MS = 2000

/** Throws after doing everything it safely can, so the ordered quit sequence logs it and carries on. */
export async function shutdownJobsOrdered(deps: ShutdownDeps): Promise<void> {
  const failures: string[] = []
  let stopped = true
  try { deps.stop() } catch (err) { stopped = false; failures.push(`stop failed: ${err instanceof Error ? err.message : String(err)}`) }
  let settled = false
  try { settled = await deps.awaitRechecks(deps.timeoutMs ?? RECHECK_SETTLE_MS) } catch (err) { failures.push(`waiting for rechecks failed: ${err instanceof Error ? err.message : String(err)}`) }
  if (!settled) failures.push('a recheck did not stop in time; the job store was left open')
  else if (deps.closeStore && stopped) {
    try { deps.closeStore() } catch (err) { failures.push(`closing the job store failed: ${err instanceof Error ? err.message : String(err)}`) }
  }
  if (failures.length > 0) throw new Error(`[jobs] shutdown: ${failures.join('; ')}`)
}
