import { createHash } from 'node:crypto'
import type { TrustedIdentity } from './mirror-deps.ts'
import { safeLabel } from './mirror-args.ts'

const PLACEHOLDERS = new Set([
  'unknown', 'null', 'none', 'undefined', 'n/a', '0123456789abcdef', '1234567890abcdef', 'abcdef0123456789',
  'android', 'emulator', 'default', 'serialno', '000000000000', 'ffffffffffff',
])

/** Hardware ids that identify nothing: placeholders, too short, or one repeated character. */
export function isPlaceholderHardwareId(raw: string | null): boolean {
  if (raw === null) return true
  const id = raw.trim().toLowerCase()
  if (id.length < 6 || id.length > 64) return true
  if (PLACEHOLDERS.has(id)) return true
  if (/^(.)\1+$/.test(id)) return true
  return !/^[a-z0-9._:-]+$/.test(id)
}

/** Opaque, stable, one-way: the renderer can compare it but cannot recover or forge the hardware id from it. */
export function deviceKeyFor(hardwareId: string): string {
  return createHash('sha256').update(`droidwire-device-key:${hardwareId.trim()}`).digest('hex').slice(0, 32)
}

export interface IdentityInput {
  /** ro.serialno as read from the phone just now; null when unreadable. */
  hardwareId: string | null
  model: string
  connection: 'usb' | 'wifi'
  /** Hardware ids reported by the other attached phones; a duplicate makes this one untrustworthy. */
  otherHardwareIds: readonly string[]
}

export function deriveIdentity(input: IdentityInput): TrustedIdentity {
  const label = safeLabel(input.model)
  const hw = input.hardwareId === null ? null : input.hardwareId.trim()
  const duplicate = hw !== null && input.otherHardwareIds.some(o => o.trim().toLowerCase() === hw.toLowerCase())
  if (hw === null || isPlaceholderHardwareId(hw) || duplicate) {
    return { label, deviceKey: null, trust: 'unverified', connection: input.connection }
  }
  return { label, deviceKey: deviceKeyFor(hw), trust: 'verified', connection: input.connection }
}
