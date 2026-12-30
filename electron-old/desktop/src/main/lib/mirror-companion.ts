import type { WinEnd, WinHandle, WinSample } from './mirror-win-helper.ts'
import { placeBar } from './mirror-win-place.ts'
import type { DisplayInfo, Rect } from './mirror-win-place.ts'

// Lifecycle and visibility policy for the companion bar. It owns at most one dwwin helper, always for the exact
// (session id, pid) pair the mirror manager reports as running and owned. The pid comes from the supervisor's STARTED
// frame via manager.ownedTarget(); nothing is ever searched for. Every sample re-reads the target, so a stopped session,
// a swapped session or a changed pid tears the helper down before its bounds are used. Hidden is the default: any
// sample that is not one clear, on-screen, non-fullscreen window of the right owner while that owner or Droidwire is
// frontmost hides the bar. No electron import: the window, the displays and the helper are injected.

export interface CompanionBar {
  /** Show (creating on first use) the bar at `rect` without taking focus. */
  show(rect: Rect): void
  hide(): void
  /** Destroy the window; a later show() creates a new one. */
  destroy(): void
}

export type CompanionState = 'idle' | 'tracking' | 'blocked' | 'shutdown'

export interface CompanionDeps {
  target(): { sessionId: string; pid: number } | null
  /** Starts a verified helper for the pid; throws when the helper is not usable. */
  startHelper(pid: number): WinHandle
  bar: CompanionBar
  displays(): DisplayInfo[]
  /** pid of the Droidwire main process; the bar stays visible while Droidwire is frontmost. */
  ownPid: number
  log?(message: string): void
}

export interface Companion {
  /** Call after every mirror status publish (and at start): reconciles the helper with the manager's target. */
  reconcile(): void
  /** The session id the bar is bound to right now, held only in main; null unless tracking a still-valid target. */
  boundSessionId(): string | null
  state(): CompanionState
  /** Bounded stop of the helper and destruction of the bar. Idempotent. */
  shutdown(): Promise<void>
  /** Synchronous last resort for exit paths: SIGKILL the own helper and destroy the bar. */
  killNow(): void
}

interface Bound {
  sessionId: string
  pid: number
  handle: WinHandle
  /** The window number the helper bound to; the first one seen is kept and any other one ends the binding for this session. */
  windowId: number | null
}

export function createCompanion(deps: CompanionDeps): Companion {
  let bound: Bound | null = null
  let blockedKey: string | null = null
  let isShutdown = false
  // handles whose stop ladder is still running: shutdown waits for them and killNow kills them
  const stopping = new Set<WinHandle>()
  const log = (m: string): void => { try { deps.log?.(m) } catch { /* logging never breaks the lifecycle */ } }
  const keyOf = (t: { sessionId: string; pid: number }): string => `${t.sessionId}:${t.pid}`
  const sameTarget = (b: Bound, t: { sessionId: string; pid: number } | null): boolean => t !== null && t.sessionId === b.sessionId && t.pid === b.pid

  const hide = (): void => { try { deps.bar.hide() } catch { /* a failing window never keeps the bar visible state in doubt: destroy below */ } }

  function teardown(why: string): Promise<WinEnd | null> {
    const b = bound
    bound = null
    if (b) { lastDecision = null; log(`[companion] bar destroyed: ${why}`) }
    hide()
    try { deps.bar.destroy() } catch { /* already gone */ }
    if (!b) return Promise.resolve(null)
    stopping.add(b.handle)
    return b.handle.stop().catch(() => null).finally(() => { stopping.delete(b.handle) })
  }

  // The last visibility decision, logged only when it changes: a hide always names its reason, so a bar that goes missing
  // in a real run can be attributed (window state, unrelated frontmost app, placement) without sampling every tick.
  let lastDecision: string | null = null
  function decide(decision: string, rect: Rect | null): void {
    let shown = rect !== null
    if (rect) {
      try { deps.bar.show(rect) } catch { shown = false; decision = 'window show failed'; hide() }
    } else hide()
    if (decision !== lastDecision) {
      lastDecision = decision
      log(`[companion] bar ${shown ? 'shown' : 'hidden'}: ${decision}`)
    }
  }

  function onSample(b: Bound, s: WinSample): void {
    if (bound !== b || isShutdown) return
    // the session must still be exactly the one this helper was started for
    if (!sameTarget(b, deps.target())) { void teardown('target changed or gone'); return }
    // a refused or lost binding is final for this session: the bar is destroyed and the same session is never rebound
    if (s.kind === 'ambiguous' || s.kind === 'refused' || s.kind === 'lost') { refuse(b, s.kind === 'ambiguous' ? `window ambiguous (${s.count})` : s.kind === 'refused' ? 'window refused' : 'bound window lost'); return }
    // after binding the helper never reports none; if it does (window list failure) the binding is not trusted any more
    if (s.kind === 'none' && b.windowId !== null) { refuse(b, 'window vanished'); return }
    if (s.kind !== 'win') { decide(`sample ${s.kind}`, null); return }
    if (b.windowId === null) b.windowId = s.windowId
    else if (b.windowId !== s.windowId) { refuse(b, 'window id changed'); return }
    if (!s.onScreen || s.fullscreen) { decide(`window ${!s.onScreen ? 'off-screen' : 'fullscreen'}`, null); return }
    // fail closed when the frontmost app is unknown or unrelated: no bar floating over other apps
    if (s.frontPid === null || (s.frontPid !== b.pid && s.frontPid !== deps.ownPid)) {
      decide(`front ${s.frontPid === null ? 'unknown' : 'unrelated'} (front=${s.frontPid} mirror=${b.pid} own=${deps.ownPid})`, null)
      return
    }
    let rect: Rect | null
    try { rect = placeBar(s.bounds, deps.displays()) } catch { rect = null }
    if (!rect) { decide('placement unavailable', null); return }
    decide(`front ${s.frontPid === b.pid ? 'mirror' : 'droidwire'}`, rect)
  }

  function refuse(b: Bound, why: string): void {
    blockedKey = keyOf(b)
    log(`[companion] bar hidden: ${why}; binding refused for this session`)
    void teardown(why)
  }

  function onEnd(b: Bound, end: WinEnd): void {
    if (bound !== b) return
    bound = null
    hide()
    try { deps.bar.destroy() } catch { /* already gone */ }
    if (end.reason !== 'stopped') {
      // any end the controller did not ask for blocks this exact session (also `gone` while the target is still reported),
      // so a helper that exits at once is not restarted on every status publish
      blockedKey = keyOf(b)
      log(`[companion] helper ended (${end.reason}${end.detail ? `: ${end.detail.slice(0, 80)}` : ''}); bar stays hidden for this session`)
    }
  }

  function reconcile(): void {
    if (isShutdown) return
    const t = deps.target()
    if (bound && !sameTarget(bound, t)) void teardown('target changed or gone')
    if (!t) { blockedKey = null; return }
    if (bound || blockedKey === keyOf(t)) return
    let handle: WinHandle
    try { handle = deps.startHelper(t.pid) } catch (err) {
      blockedKey = keyOf(t)
      log(`[companion] helper not started: ${err instanceof Error ? err.message : 'unknown error'}`)
      return
    }
    const b: Bound = { sessionId: t.sessionId, pid: t.pid, handle, windowId: null }
    lastDecision = null
    bound = b
    handle.onSample(s => onSample(b, s))
    handle.onEnd(e => onEnd(b, e))
  }

  return {
    reconcile,
    boundSessionId() {
      if (!bound || isShutdown) return null
      return sameTarget(bound, deps.target()) ? bound.sessionId : null
    },
    state() { return isShutdown ? 'shutdown' : bound ? 'tracking' : blockedKey !== null ? 'blocked' : 'idle' },
    async shutdown() {
      isShutdown = true
      const pending = [...stopping]
      await teardown('shutdown')
      await Promise.all(pending.map(h => h.stop().catch(() => null)))
    },
    killNow() {
      isShutdown = true
      const b = bound
      bound = null
      try { deps.bar.destroy() } catch { /* already gone */ }
      b?.handle.killNow()
      for (const h of stopping) h.killNow()
    },
  }
}
