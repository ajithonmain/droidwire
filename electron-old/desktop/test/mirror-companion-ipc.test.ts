import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPANION_NAV_CHANNEL, handleCompanionNav, isValidCompanionSender, parseCompanionAction } from '../src/main/lib/mirror-companion-ipc.ts'
import type { CompanionSenderFacts } from '../src/main/lib/mirror-companion-ipc.ts'

const URL_OK = 'file:///app/out/renderer/companion.html'
const facts = (over: Partial<CompanionSenderFacts> = {}): CompanionSenderFacts => ({ senderId: 7, companionId: 7, isMainFrame: true, frameUrl: URL_OK, allowedUrls: [URL_OK], ...over })

test('channel name is fixed', () => { assert.equal(COMPANION_NAV_CHANNEL, 'companion:nav') })

test('only the three fixed actions parse', () => {
  for (const a of ['back', 'home', 'recents']) assert.equal(parseCompanionAction(a), a)
  for (const bad of [undefined, null, '', 'Back', 'overview', 'power', 'back ', 'home\n', 4, {}, ['back'], 'keyevent 26', '__proto__']) assert.equal(parseCompanionAction(bad), null, String(bad))
})

test('sender must be the companion web contents, its main frame and its exact page', () => {
  assert.equal(isValidCompanionSender(facts()), true)
  assert.equal(isValidCompanionSender(facts({ senderId: 8 })), false)
  assert.equal(isValidCompanionSender(facts({ companionId: null })), false)
  assert.equal(isValidCompanionSender(facts({ isMainFrame: false })), false)
  assert.equal(isValidCompanionSender(facts({ frameUrl: 'https://evil.example/companion.html' })), false)
  assert.equal(isValidCompanionSender(facts({ frameUrl: URL_OK + '?x=1' })), false)
  assert.equal(isValidCompanionSender(facts({ frameUrl: '' })), false)
  assert.equal(isValidCompanionSender(facts({ allowedUrls: [] })), false)
})

function deps(over: { valid?: boolean; id?: string | null } = {}) {
  const calls: Array<[string, string]> = []
  return {
    calls,
    d: {
      validSender: () => over.valid ?? true,
      boundSessionId: () => (over.id === undefined ? 'm_session1' : over.id),
      nav: async (id: string, action: 'back' | 'home' | 'recents') => { calls.push([id, action]); return { ok: true as const, value: { action } } },
    },
  }
}

test('valid sender and action reach nav with the main-held session id', async () => {
  const t = deps()
  const r = await handleCompanionNav('home', 0, t.d)
  assert.deepEqual(r, { ok: true, value: { action: 'home' } })
  assert.deepEqual(t.calls, [['m_session1', 'home']])
})

test('wrong sender, bad action, extra arguments and no bound session never reach nav', async () => {
  for (const [a, extra, o] of [
    ['back', 0, { valid: false }], ['reboot', 0, {}], [undefined, 0, {}], ['back', 1, {}], ['back', 0, { id: null }],
  ] as const) {
    const t = deps(o)
    const r = await handleCompanionNav(a, extra, t.d)
    assert.equal(r.ok, false)
    assert.equal(t.calls.length, 0)
  }
})

test('a session id supplied by the renderer is ignored: only one argument is accepted', async () => {
  const t = deps()
  const r = await handleCompanionNav('back', 1, t.d) // second argument present
  assert.equal(r.ok, false)
  assert.equal(t.calls.length, 0)
})
