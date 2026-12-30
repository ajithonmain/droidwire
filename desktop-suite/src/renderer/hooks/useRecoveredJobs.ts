import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JobRestartOptions, JobsStatus, JobSummary } from '@droidwire/shared'
import { cleanIpcError } from '../lib/errors'
import { isDockJob, jobNeedsRecheck, recheckNotice } from '../lib/checksumStatus'

const RECHECK_MS = 5000

/**
 * Persisted jobs the session queue is not already showing (those are on screen as ordinary transfers): unfinished
 * ones, completed ones that carry checksum evidence or a kept original, and queued ones with a kept original. Restart goes
 * through the main process, which finds the phone again by its stable identity.
 */
export function useRecoveredJobs() {
  const [all, setAll] = useState<JobSummary[]>([])
  const [status, setStatus] = useState<JobsStatus | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const errorsRef = useRef<Record<string, string>>({})
  errorsRef.current = errors

  // Replies can arrive out of order (events, polling, the refresh after an action): only the newest request applies.
  const seq = useRef(0)
  const allRef = useRef<JobSummary[]>([])
  const rechecking = useRef<Set<string>>(new Set())
  // Ids whose current error came from a recheck: such a notice goes once the row no longer offers one
  const recheckErrors = useRef<Set<string>>(new Set())
  const refresh = useCallback(() => {
    const mine = ++seq.current
    window.droidwire.jobsList().then(list => {
      if (mine !== seq.current) return
      allRef.current = list
      setAll(list)
      // An error belongs to the row it was raised on; drop it once that row has left the list
      const ids = new Set(list.filter(isDockJob).map(j => j.id))
      const stale = (k: string): boolean => {
        if (!ids.has(k)) return true
        if (!recheckErrors.current.has(k)) return false
        const row = list.find(j => j.id === k)
        return row !== undefined && !jobNeedsRecheck(row) && !row.tracked
      }
      // Decided now, from this list: the updater below runs later and must not see a half-updated set
      const gone = new Set([...Object.keys(errorsRef.current), ...recheckErrors.current].filter(stale))
      for (const k of gone) recheckErrors.current.delete(k)
      setErrors(prev => {
        const keys = Object.keys(prev)
        if (!keys.some(k => gone.has(k))) return prev
        return Object.fromEntries(keys.filter(k => !gone.has(k)).map(k => [k, prev[k]]))
      })
    }).catch(() => {})
  }, [])

  useEffect(() => {
    refresh()
    window.droidwire.jobsStatus().then(setStatus).catch(() => {})
    const offJobs = window.droidwire.onJobsChanged(refresh)
    const offQueue = window.droidwire.onQueueChanged(refresh)
    return () => { offJobs(); offQueue() }
  }, [refresh])

  const jobs = useMemo(() => all.filter(isDockJob), [all])

  // The original phone may be plugged in after launch; look again while any job is waiting for it
  const waiting = jobs.some(j => j.state !== 'completed' && !j.deviceConnected && j.deviceIdentified)
  useEffect(() => {
    if (!waiting) return
    const t = setInterval(refresh, RECHECK_MS)
    return () => clearInterval(t)
  }, [waiting, refresh])

  // A restart rejoins the queue and appears in the transfers panel like any other transfer
  const restart = useCallback(async (id: string, options?: JobRestartOptions) => {
    setErrors(prev => { const next = { ...prev }; delete next[id]; return next })
    try {
      await window.droidwire.jobsRestart(id, options)
    } catch (e) {
      setErrors(prev => ({ ...prev, [id]: cleanIpcError(e instanceof Error ? e.message : String(e)) }))
    }
    refresh()
  }, [refresh])

  // The main process is the guard: a refusal (for example the kept original is still there) is shown on the row
  const dismiss = useCallback(async (id: string) => {
    setErrors(prev => { const next = { ...prev }; delete next[id]; return next })
    try {
      await window.droidwire.jobsDismiss(id)
    } catch (e) {
      setErrors(prev => ({ ...prev, [id]: cleanIpcError(e instanceof Error ? e.message : String(e)) }))
    }
    refresh()
  }, [refresh])

  // Check again: the kept file is hashed in the main process, no phone involved. Only a row that offers it and is not
  // already tracked is sent; the answer's summary replaces the row at once and the refresh that follows (which also
  // invalidates any older list still on its way) settles the rest.
  const recheck = useCallback(async (id: string) => {
    const row = allRef.current.find(j => j.id === id)
    if (!row || row.tracked || !jobNeedsRecheck(row) || rechecking.current.has(id)) { refresh(); return }
    rechecking.current.add(id) // one request per row at a time, whoever asks
    setErrors(prev => { const next = { ...prev }; delete next[id]; return next })
    try {
      const res = await window.droidwire.jobsRecheck(id)
      const notice = recheckNotice(res)
      if (notice !== null) { recheckErrors.current.add(id); setErrors(prev => ({ ...prev, [id]: notice })) }
      if (res && res.summary && res.summary.id === id && typeof res.summary.state === 'string') {
        const next = res.summary
        allRef.current = allRef.current.map(j => (j.id === id ? next : j))
        setAll(allRef.current)
      }
    } catch (e) {
      recheckErrors.current.add(id)
      setErrors(prev => ({ ...prev, [id]: cleanIpcError(e instanceof Error ? e.message : String(e)) }))
    } finally {
      rechecking.current.delete(id)
    }
    refresh()
  }, [refresh])

  return { jobs, status, errors, restart, dismiss, recheck }
}
