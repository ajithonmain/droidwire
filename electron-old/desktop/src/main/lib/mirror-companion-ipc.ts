import type { MirrorNavAction, PhoneResult } from '@droidwire/shared'

// Sender validation and the single request shape for the companion bar's one IPC channel. Pure: the caller supplies the
// facts about the sender. The renderer never names a session: main holds the binding.

export const COMPANION_NAV_CHANNEL = 'companion:nav'

const ACTIONS: readonly MirrorNavAction[] = ['back', 'home', 'recents']

export function parseCompanionAction(raw: unknown): MirrorNavAction | null {
  return typeof raw === 'string' && (ACTIONS as readonly string[]).includes(raw) ? (raw as MirrorNavAction) : null
}

export interface CompanionSenderFacts {
  /** webContents id of the sender and of the companion window; null when no companion window exists. */
  senderId: number
  companionId: number | null
  /** The sending frame is the page's main frame (not an iframe). */
  isMainFrame: boolean
  frameUrl: string
  /** The exact URLs the companion page may be served from. */
  allowedUrls: readonly string[]
}

export function isValidCompanionSender(f: CompanionSenderFacts): boolean {
  if (f.companionId === null || f.senderId !== f.companionId || !f.isMainFrame) return false
  return f.allowedUrls.includes(f.frameUrl)
}

type Fail = PhoneResult<never>
const fail = (code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'UNIMPLEMENTED', message: string): Fail => ({ ok: false, error: { code, message } })

export interface CompanionNavDeps {
  validSender(): boolean
  boundSessionId(): string | null
  nav(sessionId: string, action: MirrorNavAction): Promise<PhoneResult<{ action: MirrorNavAction }>>
}

/** The handler body: sender check first, then a strict action, then the main-held session. */
export async function handleCompanionNav(rawAction: unknown, extraArgs: number, d: CompanionNavDeps): Promise<PhoneResult<{ action: MirrorNavAction }>> {
  if (!d.validSender()) return fail('INVALID_REQUEST', 'That request was not understood.')
  const action = parseCompanionAction(rawAction)
  if (action === null || extraArgs !== 0) return fail('INVALID_REQUEST', 'That request was not understood.')
  const id = d.boundSessionId()
  if (id === null) return fail('NOT_FOUND', 'The mirror is not running.')
  return d.nav(id, action)
}
