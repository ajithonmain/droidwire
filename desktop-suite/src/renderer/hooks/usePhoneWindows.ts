import { useEffect, useState } from 'react'
import type { DeviceContext, PhoneWindow } from '@droidwire/shared'

/** The windows of this phone that are open on the Mac: apps, and its desktop (without `pkg`). */
export function usePhoneWindows(context: DeviceContext): PhoneWindow[] {
  const [all, setAll] = useState<PhoneWindow[]>([])
  useEffect(() => {
    // A change that arrives before the first answer is newer than it
    let heard = false
    let stopped = false
    const off = window.droidwire.onPhoneWindows(next => { heard = true; setAll(next) })
    window.droidwire.phoneWindows().then(now => { if (!heard && !stopped) setAll(now) }).catch(() => {})
    return () => { stopped = true; off() }
  }, [])
  return all.filter(w => w.serial === context.serial)
}
