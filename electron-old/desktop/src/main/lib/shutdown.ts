/** Share one ordered cleanup run across repeated quit requests. One failure must not skip later cleanup. */
export function createShutdownSequence(
  steps: ReadonlyArray<() => void | Promise<void>>,
  onError: (error: unknown) => void,
): () => Promise<void> {
  let pending: Promise<void> | null = null
  return () => {
    if (!pending) {
      pending = Promise.resolve().then(async () => {
        for (const step of steps) {
          try { await step() }
          catch (error) {
            try { onError(error) } catch { /* A diagnostic failure cannot prevent remaining cleanup. */ }
          }
        }
      })
    }
    return pending
  }
}
