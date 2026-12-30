import { createNodeWinSpawn, startWinHelper } from './mirror-win-helper.ts'
import type { WinHandle } from './mirror-win-helper.ts'
import { nodeWinHelperFs, validateWinHelperPath } from './mirror-win-pin.ts'

/** The real helper starter: the pin (path, mode, owner, Mach-O header and SHA-256) is checked again at every start. */
export function realCompanionStarter(helperPath: string): (pid: number) => WinHandle {
  return pid => {
    const again = validateWinHelperPath(helperPath, nodeWinHelperFs())
    if (!again.ok) throw new Error(again.reason)
    return startWinHelper(createNodeWinSpawn(), { executable: again.path, pid, intervalMs: 250, timers: { staleMs: 1000 } })
  }
}
