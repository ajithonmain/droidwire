import type { MirrorOptions } from '@droidwire/shared'
import { assertBoolean } from './ipc-validate.ts'

export function parseMirrorOptions(raw: unknown): MirrorOptions {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid mirror options')
  const r = raw as Record<string, unknown>
  if (r.quality !== 'low' && r.quality !== 'balanced' && r.quality !== 'high') throw new Error('Invalid mirror quality')
  return { quality: r.quality, audio: assertBoolean(r.audio, 'audio'), clipboard: assertBoolean(r.clipboard, 'clipboard'),
    screenOff: assertBoolean(r.screenOff, 'screenOff'), alwaysOnTop: assertBoolean(r.alwaysOnTop, 'alwaysOnTop'), record: assertBoolean(r.record, 'record') }
}
