import { app, BrowserWindow } from 'electron'
import { broadcast, handle } from './common.ts'
import { adbDeviceRows } from '../adb-transport.ts'
import { MirrorManager } from '../mirror-session.ts'
import { createMirrorContract } from '../lib/mirror-contract.ts'
import type { HelperAvailability } from '../lib/mirror-deps.ts'
import { createMirrorController } from '../lib/mirror-ipc.ts'
import type { LiveMirrorParts, MirrorController } from '../lib/mirror-ipc.ts'
import { probeHelper } from '../lib/mirror-probe.ts'
import type { HelperLookup } from '../lib/mirror-probe.ts'
import { createMirrorDeps, realProbeDeps } from '../lib/mirror-runtime.ts'
import { decideSupervisorMode, nodeSupDevFs } from '../lib/mirror-sup-dev.ts'
import { sendPhoneAction } from '../lib/phone-actions.ts'
import type { PhoneAction } from '../lib/phone-actions.ts'
import { adbShell } from '../adb-transport.ts'
import type { MirrorNavAction } from '@droidwire/shared'
import { installLastRealWindowGuard } from '../lib/mirror-window-policy.ts'
import { createCompanion } from '../lib/mirror-companion.ts'
import type { Companion } from '../lib/mirror-companion.ts'
import { COMPANION_NAV_CHANNEL, handleCompanionNav, isValidCompanionSender } from '../lib/mirror-companion-ipc.ts'
import { realCompanionStarter } from '../lib/mirror-companion-runtime.ts'
import { decideCompanion, nodeWinHelperFs } from '../lib/mirror-win-pin.ts'
import { createCompanionWindowHandle, displaysInfo } from '../companion-window.ts'
import { setAuxiliaryWindowPredicate } from '../windows.ts'
import type { CompanionWindowHandle } from '../companion-window.ts'

// Fixed mapping from the three allowed navigation actions to the existing key-event table (BACK 4, HOME 3, APP_SWITCH 187).
const NAV_KEY: Record<MirrorNavAction, PhoneAction> = { back: 'back', home: 'home', recents: 'overview' }

// The mirror IPC surface. Production, packaged, unflagged, direct and refused configurations get the unavailable stub
// (mirror:start answers UNIMPLEMENTED). Only an explicit development flag plus a validated supervisor path builds the
// real manager, which is view-only unless the separate development control flag is also set. Environment variables are only read here, never written, and every
// renderer argument goes straight to the controller, which validates it.

// Module-level state used while the controller is built below at module load: these declarations must stay above
// buildController() (a `let` read before its declaration is a TDZ error that crashes the app at startup).
let companion: Companion | null = null
let companionWindow: CompanionWindowHandle | null = null
let liveManager: LiveMirrorParts['manager'] | null = null

// Status publishes also reconcile the development companion bar (when enabled). Late-bound: the companion needs the manager.
let onStatusPublished: (() => void) | null = null

function buildLive(interactive: boolean): LiveMirrorParts {
  let availability: HelperAvailability = { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper has not been checked yet.' }
  const lookup: HelperLookup = { packaged: app.isPackaged, resourcesDir: process.resourcesPath, env: process.env }
  const deps = createMirrorDeps({
    lookup,
    publish: status => { broadcast('mirror-status', status); try { onStatusPublished?.() } catch { /* the bar never breaks status delivery */ } },
    // The controller refuses to start while more than one phone is ready, so there is no other phone to compare with.
    otherHardwareIds: () => [],
    availability: () => availability,
    devSupervisor: { packaged: app.isPackaged, env: process.env },
  })
  const manager = new MirrorManager(deps)
  liveManager = manager
  return {
    manager,
    interactive,
    sendKey: interactive ? (serial, action) => sendPhoneAction(NAV_KEY[action], { transport: 'adb', serial }, adbShell) : undefined,
    availability: () => availability,
    async refreshProbe() {
      availability = await probeHelper(lookup, realProbeDeps())
      manager.refreshAvailability()
    },
    listDevices: () => adbDeviceRows(),
    async readIdentity(serial) {
      const id = await deps.resolveIdentity(serial, AbortSignal.timeout(10_000))
      return { label: id.label, deviceKey: id.deviceKey, trust: id.trust }
    },
  }
}

function buildController(): MirrorController {
  const decision = decideSupervisorMode({ packaged: app.isPackaged, env: process.env, fs: nodeSupDevFs() })
  const stub = createMirrorContract(status => broadcast('mirror-status', status))
  if (decision.mode === 'supervisor') {
    console.log(`[mirror] development supervisor preview enabled (${decision.interactive ? 'interactive' : 'view-only'})`)
    return createMirrorController({ stub, live: buildLive(decision.interactive), now: () => Date.now() })
  }
  if (decision.mode === 'refused') console.warn(`[mirror] ${decision.reason}`)
  return createMirrorController({ stub, live: null, now: () => Date.now() })
}

const controller = buildController()

// Development-only companion bar: needs the supervisor, the interactive flag and its own flag plus a pinned dwwin.
// Anything else leaves companion null and changes nothing.

function setupCompanion(): void {
  const sup = decideSupervisorMode({ packaged: app.isPackaged, env: process.env, fs: nodeSupDevFs() })
  if (sup.mode !== 'supervisor') return
  const decision = decideCompanion({ packaged: app.isPackaged, interactive: sup.interactive, env: process.env, fs: nodeWinHelperFs() })
  if (decision.mode === 'refused') { console.warn(`[mirror] ${decision.reason}`); return }
  if (decision.mode !== 'on') return
  const helperPath = decision.helperPath
  const win = createCompanionWindowHandle()
  companionWindow = win
  const manager = liveManager
  if (!manager) return
  companion = createCompanion({
    target: () => manager.ownedTarget?.() ?? null,
    startHelper: realCompanionStarter(helperPath),
    bar: win,
    displays: displaysInfo,
    ownPid: process.pid,
    log: m => console.log(m),
  })
  const c = companion
  onStatusPublished = () => c.reconcile()
  process.on('exit', () => c.killNow())
  console.log('[mirror] development companion bar enabled')
}

export function registerMirrorHandlers(): void {
  handle('mirror:status', (_e) => controller.status())
  handle('mirror:start', (_e, options, ctx, expectedDeviceKey) => controller.start(options, ctx, expectedDeviceKey))
  handle('mirror:stop', (_e, sessionId) => controller.stop(sessionId))
  handle('mirror:nav', (_e, sessionId, action) => controller.nav(sessionId, action))
  handle('phone:capabilities', (_e, ctx) => controller.capabilities(ctx))
  setupCompanion()
  if (companion && companionWindow) {
    const c = companion
    const w = companionWindow
    handle(COMPANION_NAV_CHANNEL, (e, action, ...rest) => handleCompanionNav(action, rest.length, {
      validSender: () => isValidCompanionSender({
        senderId: e.sender.id, companionId: w.webContentsId(),
        isMainFrame: e.senderFrame !== null && e.senderFrame === e.sender.mainFrame,
        frameUrl: e.senderFrame?.url ?? '', allowedUrls: w.allowedUrls(),
      }),
      boundSessionId: () => c.boundSessionId(),
      nav: (id, a) => controller.nav(id, a),
    }))
    // The bar window must not keep the app alive or the mirror running after the last real window closed.
    setAuxiliaryWindowPredicate(x => w.isCompanionWindow(x))
    installLastRealWindowGuard(app, () => BrowserWindow.getAllWindows(), x => w.isCompanionWindow(x), () => { void controller.stopForLastWindow() })
  }
}

/** Called from before-quit, first in the shutdown sequence: stops the owned session, idempotent and bounded. */
export async function shutdownMirror(): Promise<void> {
  try { await companion?.shutdown() } catch { /* the bar never blocks the mirror shutdown */ }
  return controller.shutdown()
}

/** Called when the last window closes: stops the owned session without ending the app or the controller. */
export function stopMirrorOnLastWindow(): void {
  void controller.stopForLastWindow()
}
