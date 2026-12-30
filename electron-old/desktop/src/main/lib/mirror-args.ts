import type { MirrorOptions } from '@droidwire/shared'

const QUALITY = {
  low: { size: '1024', bitRate: '2M', fps: '30' },
  balanced: { size: '1600', bitRate: '6M', fps: '60' },
  high: { size: '1920', bitRate: '12M', fps: '60' },
} as const

/** Options that belong to later gates. Requesting one is refused, never silently downgraded. */
export function unsupportedOption(options: MirrorOptions): string | null {
  for (const key of ['audio', 'clipboard', 'screenOff', 'alwaysOnTop', 'record'] as const) {
    if (options[key]) return key
  }
  return null
}

/** Printable ASCII only, bounded: the label ends up in an OS window title and must not carry control characters. */
export function safeLabel(label: string): string {
  const cleaned = label.replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40)
  return cleaned || 'Phone'
}

/**
 * Core separate-window mirror only: video and control, no audio, no clipboard synchronisation, no recording.
 * argv is passed without a shell. --serial uses the = form so a serial can never be read as another option, and the
 * title carries the model label plus a short session suffix, never the connection serial.
 */
export function buildMirrorArgs(serial: string, label: string, sessionId: string, options: MirrorOptions): string[] {
  const q = QUALITY[options.quality]
  const suffix = sessionId.replace(/[^A-Za-z0-9]/g, '').slice(-4)
  return [
    `--serial=${serial}`,
    `--window-title=Droidwire - ${safeLabel(label)}${suffix ? ` ${suffix}` : ''}`,
    `--max-size=${q.size}`,
    `--video-bit-rate=${q.bitRate}`,
    `--max-fps=${q.fps}`,
    '--no-audio',
    '--no-clipboard-autosync',
    '--print-fps',
  ]
}

/**
 * Readiness evidence for the pinned scrcpy 5.0.1: with --print-fps its fps counter logs "<n> fps" once per second
 * from the count of frames the client actually rendered (app/src/fps_counter.c). A positive count means at least one
 * decoded frame reached the screen. A zero count, "FPS counter started", the server's Device line and spawn are not
 * evidence. Derived from source only; not yet observed on hardware.
 */
export function isReadyLine(line: string): boolean {
  return /^(?:\[client\] )?INFO: ([1-9]\d*) fps(?: \(\+\d+ frames skipped\))?\s*$/.test(line.trim())
}
