import { useCallback, useEffect, useRef, useState } from 'react'
import type { DeviceContext } from '@droidwire/shared'

/**
 * Reads something from the phone, again every `every` milliseconds while the window is visible. The first read never waits
 * for that: macOS calls a window hidden while it opens or is covered. An answer for a phone that
 * is no longer selected is dropped. A new `changed` reads again and keeps the old
 * answer on screen meanwhile. `value` is undefined until the first answer.
 */
export function usePhone<T>(ctx: DeviceContext | null, read: (ctx: DeviceContext) => Promise<T>, every = 0, changed = 0) {
  const [value, setValue] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const turn = useRef(0)
  const reader = useRef(read)
  reader.current = read
  const serial = ctx?.serial
  const transport = ctx?.transport

  const reload = useCallback(async () => {
    const mine = ++turn.current
    if (!serial || !transport) return
    try {
      const next = await reader.current({ serial, transport })
      if (mine === turn.current) { setValue(next); setError(null) }
    } catch (e) {
      if (mine === turn.current) setError(e instanceof Error ? e.message : String(e))
    }
  }, [serial, transport])

  useEffect(() => {
    setValue(undefined)
    setError(null)
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let first = true
    const step = async (): Promise<void> => {
      if (first || !document.hidden) await reload()
      first = false
      if (!stopped && every) timer = setTimeout(() => void step(), every)
    }
    void step()
    return () => { stopped = true; turn.current++; clearTimeout(timer) }
  }, [reload, every])

  const first = useRef(changed)
  useEffect(() => {
    if (first.current !== changed) { first.current = changed; void reload() }
  }, [changed, reload])

  return { value, error, reload }
}
