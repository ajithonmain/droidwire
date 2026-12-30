import type { MirrorSessionStatus } from '@droidwire/shared'

/** Keep what we hold unless the incoming status is strictly newer. Equal generations are the same status. */
export function acceptStatus(held: MirrorSessionStatus | null, incoming: MirrorSessionStatus): MirrorSessionStatus | null {
  if (held && incoming.generation <= held.generation) return null
  return incoming
}

interface StatusApi {
  mirrorStatus(): Promise<MirrorSessionStatus>
  onMirrorStatus(callback: (status: MirrorSessionStatus) => void): () => void
}

/**
 * Subscribe first, then read the snapshot, so a status pushed between the two is not lost; the generation guard makes
 * the order safe. The returned function unsubscribes and makes any in-flight snapshot a no-op.
 */
export function watchMirrorStatus(
  api: StatusApi,
  onStatus: (status: MirrorSessionStatus) => void,
  onError: () => void,
): () => void {
  let alive = true
  let held: MirrorSessionStatus | null = null
  const apply = (incoming: MirrorSessionStatus) => {
    if (!alive) return
    const next = acceptStatus(held, incoming)
    if (!next) return
    held = next
    onStatus(next)
  }
  const unsubscribe = api.onMirrorStatus(apply)
  api.mirrorStatus().then(apply, () => { if (alive) onError() })
  return () => { alive = false; unsubscribe() }
}
