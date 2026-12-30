/**
 * Environment for the helper. It is the parent environment plus the two paths we pin: the adb Droidwire itself uses
 * (so scrcpy and Droidwire talk to the same adb and therefore the same server) and the verified server file. Any
 * ADB_SERVER_SOCKET already in the environment is inherited by both scrcpy and our own adb calls, so they cannot diverge.
 * Variables that could redirect the helper are dropped.
 */
export function buildHelperEnv(
  base: Record<string, string | undefined>,
  adbBinary: string,
  serverPath: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base }
  delete env.SCRCPY_ICON_PATH
  delete env.ANDROID_SERIAL // selection is explicit via --serial; an inherited value must not matter
  env.ADB = adbBinary
  env.SCRCPY_SERVER_PATH = serverPath
  return env
}
