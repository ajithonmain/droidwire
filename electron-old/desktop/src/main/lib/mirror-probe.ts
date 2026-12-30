import path from 'node:path'
import type { Capability, CapabilityId, CapabilitySnapshot, DeviceIdentity } from '@droidwire/shared'
import type { HelperAvailability, HelperPaths } from './mirror-deps.ts'
import { CLIENT_FILE_NAME, HELPER_DIR_NAME, SCRCPY_PIN, SERVER_FILE_NAME } from './mirror-pin.ts'

export interface HelperLookup {
  /** app.isPackaged. A packaged app only ever considers its own Resources directory. */
  packaged: boolean
  resourcesDir?: string
  env: Record<string, string | undefined>
}

/**
 * Candidate helper directories. Packaged: Resources/scrcpy only, never an environment override, PATH, Homebrew or any
 * user-writable location. Development: DROIDWIRE_SCRCPY_DIR (a directory holding both files) first, then Resources.
 * Even a development candidate must hash to the pin, so an override cannot smuggle in another build.
 */
export function helperCandidates(lookup: HelperLookup): HelperPaths[] {
  const dirs: string[] = []
  if (!lookup.packaged && lookup.env.DROIDWIRE_SCRCPY_DIR && path.isAbsolute(lookup.env.DROIDWIRE_SCRCPY_DIR)) {
    dirs.push(lookup.env.DROIDWIRE_SCRCPY_DIR)
  }
  if (lookup.resourcesDir) dirs.push(path.join(lookup.resourcesDir, HELPER_DIR_NAME))
  return dirs.map(d => ({ clientPath: path.join(d, CLIENT_FILE_NAME), serverPath: path.join(d, SERVER_FILE_NAME) }))
}

export interface ProbeDeps {
  exists(p: string): boolean
  isExecutable(p: string): boolean
  sha256File(p: string): Promise<string>
  /** Runs `<client> --version` with a minimal environment and returns its stdout. Never touches adb or a phone. */
  runVersion(clientPath: string): Promise<string>
}

/** First line of `scrcpy --version` is "scrcpy <version> <url>". */
export function parseVersion(output: string): string | null {
  const m = /^scrcpy (\d+\.\d+(?:\.\d+)?)\b/.exec(output.trimStart())
  return m ? m[1] : null
}

export async function probeHelper(lookup: HelperLookup, deps: ProbeDeps): Promise<HelperAvailability> {
  const candidates = helperCandidates(lookup)
  const found = candidates.find(c => deps.exists(c.clientPath) && deps.exists(c.serverPath))
  if (!found) return { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper is not included in this build.' }
  if (!deps.isExecutable(found.clientPath)) {
    return { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper cannot be run (it is not executable).' }
  }
  try {
    if ((await deps.sha256File(found.clientPath)) !== SCRCPY_PIN.clientSha256) {
      return { ok: false, code: 'HELPER_VERSION', reason: 'The mirror helper does not match the version Droidwire was tested with.' }
    }
    if ((await deps.sha256File(found.serverPath)) !== SCRCPY_PIN.serverSha256) {
      return { ok: false, code: 'HELPER_VERSION', reason: 'The mirror helper server file does not match the version Droidwire was tested with.' }
    }
    const version = parseVersion(await deps.runVersion(found.clientPath))
    if (version !== SCRCPY_PIN.version) {
      return { ok: false, code: 'HELPER_VERSION', reason: 'The mirror helper reports an unexpected version.' }
    }
    return { ok: true, helper: found, version }
  } catch {
    return { ok: false, code: 'HELPER_MISSING', reason: 'The mirror helper could not be checked.' }
  }
}

const LATER = 'Not available in this release yet.'

/**
 * Honest capabilities. A verified helper makes mirror unknown, not available: readiness is derived from source and has
 * not been observed on a phone, so nothing may claim it works. Gated options stay unavailable with no evidence.
 */
export function buildCapabilities(
  availability: HelperAvailability,
  device: DeviceIdentity | null,
  now: number,
): CapabilitySnapshot {
  const entry = (id: CapabilityId, state: Capability['state'], reason: string, evidence: Capability['evidence']): Capability =>
    ({ id, state, reason, evidence })
  const mirror: Capability = availability.ok
    ? entry('mirror', 'unknown', `Mirror helper verified (scrcpy ${availability.version}). Not yet proven on a connected phone.`, 'assumed')
    : entry('mirror', 'unavailable', availability.reason, 'probed')
  return {
    generatedAt: now,
    helperVersion: availability.ok ? availability.version : null,
    helperServerVerified: availability.ok ? true : availability.code === 'HELPER_VERSION' ? false : null,
    device,
    capabilities: [
      mirror,
      entry('mirror.audio', 'unavailable', LATER, 'none'),
      entry('mirror.clipboard', 'unavailable', LATER, 'none'),
      entry('mirror.screenOff', 'unavailable', LATER, 'none'),
      entry('mirror.alwaysOnTop', 'unavailable', LATER, 'none'),
      entry('mirror.record', 'unavailable', LATER, 'none'),
      entry('controls.media', 'unknown', 'Not probed yet.', 'none'),
      entry('controls.navigation', 'unknown', 'Not probed yet.', 'none'),
      entry('apps.launch', 'unknown', 'Not probed yet.', 'none'),
    ],
  }
}

/**
 * Capabilities for the development supervisor preview. Only the mirror entry differs from buildCapabilities: a verified
 * helper is experimental (assumed, not claimed as working on this phone). With `interactive` the preview also advertises
 * scrcpy's native control channel through `controls.navigation` (experimental/assumed); without it the preview is
 * view-only and every other entry stays as it was.
 */
export const INTERACTIVE_SHORTCUTS_TEXT =
  'Back: left Option+B, left Option+Backspace or right-click. Home: left Option+H or middle-click. Recents: left Option+S or 4th mouse button. Left Command works in place of left Option. From the pinned scrcpy 5.0.1 help; not yet verified on this phone.'

export function buildDevPreviewCapabilities(
  availability: HelperAvailability,
  device: DeviceIdentity | null,
  now: number,
  options: { interactive?: boolean } = {},
): CapabilitySnapshot {
  const base = buildCapabilities(availability, device, now)
  if (!availability.ok) return base
  const interactive = options.interactive === true
  return {
    ...base,
    capabilities: base.capabilities.map(c => {
      if (c.id === 'mirror') {
        return {
          id: 'mirror' as const,
          state: 'experimental' as const,
          reason: interactive
            ? `Development preview of the interactive mirror (scrcpy ${availability.version}). Click, drag, scroll and type in the mirror window. Stopping can take several seconds and ends by force.`
            : `Development preview of the view-only mirror (scrcpy ${availability.version}). Stopping can take several seconds and ends by force.`,
          evidence: 'assumed' as const,
        }
      }
      if (interactive && c.id === 'controls.navigation') {
        return { id: c.id, state: 'experimental' as const, reason: INTERACTIVE_SHORTCUTS_TEXT, evidence: 'assumed' as const }
      }
      return c
    }),
  }
}
