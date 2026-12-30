import type { DeviceContext, FileNode, StorageInfo } from '@droidwire/shared'
import type { Page } from '../lib/suite'

/** What every page can ask the window to do. */
export interface PageProps {
  context: DeviceContext
  storage: StorageInfo | null
  go: (page: Page) => void
  openFolder: (path: string) => void
  /** Queues downloads; a name that is taken on the Mac gets a number instead of replacing anything. */
  save: (files: FileNode[]) => Promise<void>
  openOnMac: (file: FileNode) => void
  tell: (message: string, kind?: 'info' | 'success' | 'error') => void
  /** Goes up whenever a transfer finishes, so pages can look at the Mac again. */
  finished: number
}
