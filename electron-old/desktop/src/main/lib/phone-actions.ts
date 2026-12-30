import { parseDeviceContext } from './ipc-validate.ts'
import { shQuote } from './shell.ts'

const KEYS = {
  playPause: 85, next: 87, previous: 88, volumeUp: 24, volumeDown: 25,
  mute: 164, home: 3, back: 4, overview: 187, wake: 224, sleep: 223,
} as const

export type PhoneAction = keyof typeof KEYS
type Shell = (serial: string, command: string) => Promise<string>

// Resolving either function below means ONLY that Android acknowledged the command: the key event was injected or
// `am start` reported success. It says nothing about playback having changed or an app being in the foreground.

function serialFor(raw: unknown): string {
  const ctx = parseDeviceContext(raw)
  if (!ctx || ctx.transport !== 'adb') throw new Error('Select an ADB phone before using phone controls')
  return ctx.serial
}

/** Text Android prints on stdout even when the adb exit status is 0. Deliberately specific: no bare "exception", "invalid" or "failed", which could appear in a class name. */
const COMMON_FAILURE = /java\.[a-z.]*\w*exception|exception occurred|security exception|permission denial|can'?t find service|inject_events|usage:|:\s*not found\s*$|(^|\n)\s*error\b/i

export function keyeventFailed(output: string): boolean {
  return COMMON_FAILURE.test(output)
}

const BENIGN_NOT_STARTED = [
  /Warning: Activity not started, its current task has been brought to the front/i,
  /Warning: Activity not started, intent has been delivered to currently running top-most instance\./i,
]

/**
 * `am start -W` failure detection. A benign "Activity not started" warning (the app was already running and was
 * brought forward) is a success; any other "Activity not started" text is not. A Status line other than ok, an
 * "Error type N" line, an Error line or a security/permission message anywhere wins over a Status: ok line.
 */
export function amStartFailed(output: string): boolean {
  if (/(^|\n)\s*Error type \d+/i.test(output)) return true
  if (/(^|\n)\s*Status:\s*(?!ok\b)\S+/i.test(output)) return true
  if (COMMON_FAILURE.test(output)) return true
  const notStarted = output.split(/\r?\n/).filter(line => /Activity not started/i.test(line))
  return notStarted.some(line => !BENIGN_NOT_STARTED.some(re => re.test(line)))
}

export async function sendPhoneAction(action: unknown, context: unknown, shell: Shell): Promise<void> {
  if (typeof action !== 'string' || !Object.hasOwn(KEYS, action)) throw new Error('Unsupported phone control')
  const serial = serialFor(context)
  const output = await shell(serial, `input keyevent ${KEYS[action as PhoneAction]}`)
  if (keyeventFailed(output)) throw new Error('The phone did not accept that control. Unlock it and try again.')
}

const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const COMPONENT_CLASS = /^\.?[A-Za-z_$][A-Za-z0-9_.$]*$/

/** The active Android user as the phone reports it. No fallback: guessing user 0 could launch into the wrong profile. */
function parseCurrentUser(output: string): number | null {
  const text = output.trim()
  return /^\d{1,5}$/.test(text) ? Number(text) : null
}

/** First line of the resolver output that is exactly `<requestedPackage>/<class>`; everything else is ignored. */
export function pickLauncherComponent(output: string, pkg: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim()
    const slash = line.indexOf('/')
    if (slash <= 0 || line.indexOf('/', slash + 1) !== -1) continue
    if (line.slice(0, slash) !== pkg) continue
    if (COMPONENT_CLASS.test(line.slice(slash + 1))) return line
  }
  return null
}

export async function launchPhoneApp(pkg: unknown, context: unknown, shell: Shell): Promise<void> {
  const serial = serialFor(context)
  if (typeof pkg !== 'string' || pkg.length > 255 || !PACKAGE.test(pkg)) throw new Error('Invalid Android package name')
  const user = parseCurrentUser(await shell(serial, 'am get-current-user'))
  if (user === null) throw new Error('Could not determine the active Android user on this phone.')
  const resolved = await shell(serial, `cmd package resolve-activity --brief --user ${user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${shQuote(pkg)}`)
  // Never execute raw resolver output: only a component of the requested package passes, and it is quoted.
  const component = pickLauncherComponent(resolved, pkg)
  if (!component) throw new Error('This package has no accessible launcher activity on this phone')
  const output = await shell(serial, `am start -W --user ${user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${shQuote(component)}`)
  if (amStartFailed(output)) throw new Error('Android could not open this app. Unlock the phone and try again.')
}
