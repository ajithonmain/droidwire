import { useEffect, useState } from 'react'
import type { FileNode } from '@droidwire/shared'

/** Phone path to the matching file on this Mac, or null. Undefined while it is being looked up. */
export function useMacCopies(files: FileNode[] | undefined, finished: number): Map<string, string | null> | undefined {
  const [copies, setCopies] = useState<Map<string, string | null>>()
  useEffect(() => {
    if (!files) { setCopies(undefined); return }
    let current = true
    window.droidwire.macCopies(files.map(({ path, name, size }) => ({ path, name, size })))
      .then(found => { if (current) setCopies(new Map(files.map((f, i) => [f.path, found[i]]))) })
      .catch(() => { if (current) setCopies(undefined) })
    return () => { current = false }
  }, [files, finished])
  return copies
}
