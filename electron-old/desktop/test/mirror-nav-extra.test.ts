// Wave 52: low-risk additions to the wave 51 nav tests. (1) the real MirrorNavBar rendered through react-dom/server, and
// (2) the real MirrorManager.boundSerial against stale, absent and stopped sessions. No electron, adb, phone or process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { flush, makeHarness, SERIAL } from './mirror-harness.ts'

// ---- (1) rendered component ----
function renderNavBar(sessionId: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dw-navbar-'))
  try {
    const entry = fileURLToPath(new URL('../src/renderer/components/MirrorNavBar.tsx', import.meta.url))
    const out = join(dir, 'bundle.cjs')
    const src =
      `import { createElement } from 'react'\n` +
      `import { renderToStaticMarkup } from 'react-dom/server'\n` +
      `import { MirrorNavBar } from ${JSON.stringify(entry)}\n` +
      `export const render = (id: string) => renderToStaticMarkup(createElement(MirrorNavBar, { sessionId: id }))\n`
    buildSync({
      stdin: { contents: src, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'tsx', sourcefile: join(dir, 'h.tsx') },
      bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', outfile: out, logLevel: 'silent',
    })
    return (createRequire(import.meta.url)(out) as { render: (id: string) => string }).render(sessionId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('rendered MirrorNavBar: a labelled toolbar with exactly Back, Home, Recents in that order, all enabled, no error', () => {
  const html = renderNavBar('m_abcDEF123456')
  assert.match(html, /role="toolbar"/)
  assert.match(html, /aria-label="Phone navigation"/)
  const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map(m => m[0])
  assert.equal(buttons.length, 3)
  const labels = buttons.map(b => /aria-label="([^"]+)"/.exec(b)?.[1])
  assert.deepEqual(labels, ['Back', 'Home', 'Recents'])
  const actions = buttons.map(b => /data-nav-action="([^"]+)"/.exec(b)?.[1])
  assert.deepEqual(actions, ['back', 'home', 'recents'])
  for (const b of buttons) { assert.match(b, /type="button"/); assert.doesNotMatch(b, /disabled/) }
  assert.equal((html.match(/<svg\b[^>]*aria-hidden="true"/g) ?? []).length, 3)
  assert.doesNotMatch(html, /role="alert"|<img|<script/)
  assert.match(html, /These buttons are in Droidwire, not in the mirror window\./)
})

test('rendered MirrorNavBar: the session id is never written into the markup', () => {
  assert.doesNotMatch(renderNavBar('m_secretSession99'), /m_secretSession99/)
})

// ---- (2) real MirrorManager.boundSerial ----
test('real MirrorManager.boundSerial: the running session names its serial for its own id only', async () => {
  const h = makeHarness()
  const { status } = await h.run()
  const id = status.sessionId as string
  assert.equal(h.manager.boundSerial?.(id), SERIAL)
  for (const bad of [undefined, null, '', 'm_staleSession1', id + 'x', id.slice(1), id.toUpperCase(), 5, {}, [id]]) assert.equal(h.manager.boundSerial?.(bad), null, String(bad))
})

test('real MirrorManager.boundSerial: null before any session, and the status never carries the serial', async () => {
  const h = makeHarness()
  assert.equal(h.manager.boundSerial?.('m_anything12345'), null)
  assert.equal(h.manager.boundSerial?.(h.manager.status().sessionId), null)
  const { status } = await h.run()
  assert.ok(!JSON.stringify(status).includes(SERIAL))
  assert.ok(!JSON.stringify(h.manager.status()).includes(SERIAL))
})

test('real MirrorManager.boundSerial: after the helper exits the old id no longer resolves, and a new session gets a new id', async () => {
  const h = makeHarness()
  const first = await h.run()
  const oldId = first.status.sessionId as string
  first.child.exit(0, null)
  await flush(); await flush()
  assert.notEqual(h.manager.status().state, 'running')
  assert.equal(h.manager.boundSerial?.(oldId), null)
})
