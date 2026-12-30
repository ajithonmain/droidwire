// The one scrcpy build Droidwire accepts. A helper is usable only if both files hash to exactly these values and the
// client reports exactly this version; anything else (Homebrew, a newer release, a replaced file) is refused.
// Source of the values: official release v5.0.1, scrcpy-macos-aarch64 tarball and scrcpy-server.
export const SCRCPY_PIN = {
  version: '5.0.1',
  clientSha256: 'ca282908e7ffa81e849276eefeced14f2f38ead9c51527e91a17d63a0526aecc',
  serverSha256: '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536',
} as const

/** Directory under Resources/ holding the helper; the server sits beside the client. */
export const HELPER_DIR_NAME = 'scrcpy'
export const CLIENT_FILE_NAME = 'scrcpy'
export const SERVER_FILE_NAME = 'scrcpy-server'
