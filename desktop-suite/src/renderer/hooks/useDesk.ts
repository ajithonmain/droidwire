import { useEffect, useState } from 'react'
import type { DeskMenu, DeskState } from '@droidwire/shared'

/** The phone's desktop while it is open: its apps and windows. */
export function useDesk(): DeskState | null {
  const [desk, setDesk] = useState<DeskState | null>(null)
  useEffect(() => {
    let heard = false
    let stopped = false
    const off = window.droidwire.onDesk(next => { heard = true; setDesk(next) })
    window.droidwire.deskState().then(now => { if (!heard && !stopped) setDesk(now) }).catch(() => {})
    return () => { stopped = true; off() }
  }, [])
  return desk
}

/** What is open above the taskbar. */
export function useDeskMenu(): DeskMenu | null {
  const [menu, setMenu] = useState<DeskMenu | null>(null)
  useEffect(() => window.droidwire.onDeskMenu(setMenu), [])
  return menu
}
