import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { darkTheme, lightTheme } from '../src/renderer/lib/theme.ts'
import {
  presentChecksumStatus,
  RETAINED_ORIGINAL_WARNING,
  DISCARD_NOTE_TEXT,
  RECHECK_NEEDED_TEXT,
  CHECKING_LABEL,
  CHECKING_STATUS_TEXT,
  CHECK_AGAIN_LABEL,
  RECHECK_DEFAULT_MESSAGES,
  isRecheckInFlight,
  recheckNotice,
  isDockJob,
  jobNeedsRecheck,
  jobRestartable,
  jobChecksumStatusProps,
  jobHasRetainedOriginal,
  scrubHashes,
  RESTARTABLE_STATES,
  type ChecksumOutcome,
  type ChecksumPhase,
  type ChecksumPolicy,
  type ChecksumStatusProps,
} from '../src/renderer/lib/checksumStatus.ts'

const POLICIES: ChecksumPolicy[] = ['off', 'best-effort', 'required']
const OUTCOMES: ChecksumOutcome[] = ['verified', 'staging-verified', 'unavailable', 'failed', 'skipped', 'mismatch', 'not-run']
const PHASES: ChecksumPhase[] = ['staging', 'published']

const props = (over: Partial<ChecksumStatusProps> = {}): ChecksumStatusProps => ({
  policy: 'required',
  outcome: 'verified',
  phase: 'published',
  needsRecheck: false,
  retainedOriginal: false,
  ...over,
})

test('verified claim exists only for verified + published, across the full input space', () => {
  for (const policy of POLICIES)
    for (const outcome of OUTCOMES)
      for (const phase of PHASES)
        for (const needsRecheck of [false, true])
          for (const retainedOriginal of [false, true]) {
            const v = presentChecksumStatus({ policy, outcome, phase, needsRecheck, retainedOriginal })
            const text = `${v.label} ${v.description} ${v.announcement}`
            const expected = policy !== 'off' && outcome === 'verified' && phase === 'published' && !needsRecheck
            assert.equal(v.verified, expected, JSON.stringify({ policy, outcome, phase, needsRecheck }))
            assert.equal(v.kind === 'verified', expected)
            if (!expected) assert.doesNotMatch(text, /verified by checksum|Checksum verified/i, JSON.stringify({ policy, outcome, phase }))
            assert.equal(v.retainedWarning !== null, retainedOriginal)
            assert.ok(v.glyph.length > 0 && v.label.length > 0 && v.description.length > 0)
          }
})

test('verified published is the one success presentation', () => {
  const v = presentChecksumStatus(props())
  assert.equal(v.kind, 'verified')
  assert.equal(v.tone, 'success')
  assert.equal(v.label, 'Checksum verified')
})

test('staging results stay copy-check pending and never say verified', () => {
  for (const outcome of ['verified', 'staging-verified'] as const) {
    const v = presentChecksumStatus(props({ outcome, phase: 'staging' }))
    assert.equal(v.kind, 'copy-check-pending')
    assert.equal(v.verified, false)
    assert.doesNotMatch(v.label, /verified/i)
    assert.match(v.description, /not been checked yet/)
  }
})

test('best-effort unavailable/failed/skipped is Checksum unavailable, never verified, no size/copied claim; required is could-not-verify', () => {
  for (const outcome of ['unavailable', 'failed', 'skipped'] as const) {
    const be = presentChecksumStatus(props({ policy: 'best-effort', outcome, phase: 'published' }))
    assert.equal(be.kind, 'checksum-unavailable')
    assert.equal(be.verified, false)
    assert.match(be.description, /has not passed a checksum check/)
    assert.equal(be.label, 'Checksum unavailable')
    assert.doesNotMatch(`${be.label} ${be.description}`, /size|copied|completed|done/i)
    const req = presentChecksumStatus(props({ policy: 'required', outcome }))
    assert.equal(req.kind, 'could-not-verify')
    assert.equal(req.tone, 'danger')
  }
})

test('mismatch is never downgraded, even with recheck flag or best-effort', () => {
  for (const policy of ['best-effort', 'required'] as const)
    for (const needsRecheck of [false, true]) {
      const v = presentChecksumStatus(props({ policy, outcome: 'mismatch', needsRecheck }))
      assert.equal(v.kind, 'mismatch')
      assert.match(v.description, /Do not use/)
    }
})

test('pending/requeued shows no old evidence; recheck flag with no run is inconsistent', () => {
  const v = presentChecksumStatus(props({ outcome: 'not-run', phase: 'staging' }))
  assert.equal(v.kind, 'pending')
  assert.match(v.description, /Earlier results are not shown/)
  assert.equal(presentChecksumStatus(props({ outcome: 'not-run', needsRecheck: true })).kind, 'unverified')
})

test('needsRecheck produces check-needed with no verified claim', () => {
  const v = presentChecksumStatus(props({ outcome: 'staging-verified', phase: 'staging', needsRecheck: true }))
  assert.equal(v.kind, 'check-needed')
  assert.equal(v.verified, false)
  assert.equal(presentChecksumStatus(props({ outcome: 'unavailable', needsRecheck: true })).kind, 'check-needed')
})

test('policy off shows no checksum claim; off with evidence is inconsistent', () => {
  assert.equal(presentChecksumStatus(props({ policy: 'off', outcome: 'not-run' })).kind, 'not-requested')
  for (const outcome of OUTCOMES.filter((o) => o !== 'not-run'))
    assert.equal(presentChecksumStatus(props({ policy: 'off', outcome })).kind, 'unverified', outcome)
  assert.equal(presentChecksumStatus(props({ policy: 'off', outcome: 'not-run', needsRecheck: true })).kind, 'unverified')
})

test('inconsistent pairs fall back: verified+recheck, staging-verified+published', () => {
  assert.equal(presentChecksumStatus(props({ needsRecheck: true })).kind, 'unverified')
  assert.equal(presentChecksumStatus(props({ outcome: 'staging-verified', phase: 'published' })).kind, 'unverified')
})

test('unknown, partial and hostile input shows the unverified fallback without throwing', () => {
  const bad: unknown[] = [
    undefined,
    null,
    42,
    'verified',
    [],
    {},
    props({ policy: 'strict' as never }),
    props({ outcome: 'ok' as never }),
    props({ phase: 'done' as never }),
    props({ needsRecheck: 'no' as never }),
    props({ retainedOriginal: 1 as never }),
    { ...props(), retainedOriginal: undefined },
    { ...props(), digest: 'a'.repeat(64) },
  ]
  for (const input of bad) {
    const v = presentChecksumStatus(input)
    if (typeof input === 'object' && input !== null && 'digest' in input) {
      // extra unexpected fields are ignored; the valid core still maps normally and the digest never leaks.
      assert.equal(v.kind, 'verified')
      assert.doesNotMatch(JSON.stringify(v), /aaaaaaaa/)
      continue
    }
    assert.equal(v.kind, 'unverified', String(JSON.stringify(input)))
    assert.equal(v.verified, false)
    assert.equal(v.tone, 'warning')
    assert.match(v.label, /Not verified/)
  }
})

test('retained original warning is explicit, a non-action, and kept on every status', () => {
  for (const outcome of OUTCOMES) {
    const v = presentChecksumStatus(props({ outcome, retainedOriginal: true }))
    assert.equal(v.retainedWarning, RETAINED_ORIGINAL_WARNING)
    assert.ok(v.announcement.includes(RETAINED_ORIGINAL_WARNING))
  }
  assert.doesNotMatch(RETAINED_ORIGINAL_WARNING, /check again|delete it|click/i)
})

test('no label offers a Check again action', () => {
  for (const policy of POLICIES)
    for (const outcome of OUTCOMES)
      for (const needsRecheck of [false, true]) {
        const v = presentChecksumStatus(props({ policy, outcome, needsRecheck, phase: 'staging' }))
        assert.doesNotMatch(v.announcement, /check again|retry|run a check/i)
      }
})

test('no state claims copied/completed/size checked from these props', () => {
  for (const policy of POLICIES)
    for (const outcome of OUTCOMES)
      for (const phase of PHASES)
        for (const needsRecheck of [false, true]) {
          const v = presentChecksumStatus(props({ policy, outcome, phase, needsRecheck }))
          assert.doesNotMatch(`${v.label} ${v.description}`, /size|completed|done|copied and|saved successfully/i, v.kind)
        }
})

test('retained warning wording: concrete, no future-policy promise; fallback keeps it when flag is valid', () => {
  assert.equal(RETAINED_ORIGINAL_WARNING, 'The original file is still kept.')
  assert.doesNotMatch(RETAINED_ORIGINAL_WARNING, /will|automatic|never|always/i)
  const v = presentChecksumStatus({ policy: 'bogus', outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: true })
  assert.equal(v.kind, 'unverified')
  assert.equal(v.retainedWarning, RETAINED_ORIGINAL_WARNING)
})

test('malformed retained flag values never produce a warning or a verified claim', () => {
  for (const retainedOriginal of ['true', 'false', 0, 1, null, undefined, {}, []]) {
    const v = presentChecksumStatus({ ...props(), retainedOriginal })
    assert.equal(v.kind, 'unverified')
    assert.equal(v.retainedWarning, null)
    assert.equal(v.verified, false)
  }
})

test('malformed needsRecheck/policy/outcome/phase casing and whitespace are rejected', () => {
  for (const [k, vals] of [
    ['policy', ['Off', ' required', 'REQUIRED', '', null, 0]],
    ['outcome', ['Verified', 'verified ', 'ok', '', null, 1]],
    ['phase', ['Published', 'publish', '', null, 2]],
    ['needsRecheck', ['false', 0, 1, null, undefined]],
  ] as const)
    for (const val of vals) {
      const v = presentChecksumStatus({ ...props(), [k]: val })
      assert.equal(v.kind, 'unverified', `${k}=${String(val)}`)
      assert.equal(v.verified, false)
    }
})

test('staging with every outcome is never verified and never success tone', () => {
  for (const policy of POLICIES)
    for (const outcome of OUTCOMES)
      for (const needsRecheck of [false, true]) {
        const v = presentChecksumStatus(props({ policy, outcome, phase: 'staging', needsRecheck }))
        assert.equal(v.verified, false)
        assert.notEqual(v.tone, 'success')
      }
})

test('throwing getters and proxies yield the fallback instead of throwing', () => {
  const hostile = { get policy(): string { throw new Error('boom') }, outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: true }
  assert.equal(presentChecksumStatus(hostile).kind, 'unverified')
  const proxy = new Proxy({}, { get() { throw new Error('boom') } })
  assert.equal(presentChecksumStatus(proxy).kind, 'unverified')
})

// --- component: render the real .tsx (bundled with esbuild, no new dependencies) ---------------------------------

interface Rendered {
  render: (p: unknown) => string
}

function loadComponent(): Rendered {
  const dir = mkdtempSync(join(tmpdir(), 'checksum-status-'))
  try {
    const entry = fileURLToPath(new URL('../src/renderer/components/ChecksumStatus.tsx', import.meta.url))
    const out = join(dir, 'bundle.cjs')
    const harness = join(dir, 'harness.tsx')
    // The harness lives beside the bundle but imports the real component by absolute path.
    const src =
      `import { createElement } from 'react'\n` +
      `import { renderToStaticMarkup } from 'react-dom/server'\n` +
      `import { ChecksumStatus } from ${JSON.stringify(entry)}\n` +
      `export const render = (p: any) => renderToStaticMarkup(createElement(ChecksumStatus, p))\n`
    buildSync({
      stdin: { contents: src, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'tsx', sourcefile: harness },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      outfile: out,
      logLevel: 'silent',
    })
    return createRequire(import.meta.url)(out) as Rendered
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('component: polite status region, text label, aria-hidden glyph, not keyboard-focusable, no alert', () => {
  const { render } = loadComponent()
  const html = render(props({ retainedOriginal: true }))
  assert.match(html, /role="status"/)
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /aria-atomic="true"/)
  assert.match(html, /<span aria-hidden="true"[^>]*>✓<\/span>/)
  assert.match(html, /Checksum verified/)
  assert.match(html, /Warning: The original file is still kept/)
  assert.match(html, /Verified by checksum on the destination\./)
  assert.ok(html.includes(RETAINED_ORIGINAL_WARNING))
  // keyboard: purely informational, so it must add no tab stop and no control (no fabricated Check again action).
  assert.doesNotMatch(html, /tabindex|<button|<a |<input|role="button"|role="alert"|aria-live="assertive"/i)
  assert.doesNotMatch(html, /check again/i)
})

test('component: every state keeps meaning in text and leaks no digest; fallback renders for bad input', () => {
  const { render } = loadComponent()
  for (const policy of POLICIES)
    for (const outcome of OUTCOMES) {
      const html = render(props({ policy, outcome, phase: 'staging' }))
      const view = presentChecksumStatus(props({ policy, outcome, phase: 'staging' }))
      assert.ok(html.includes(`data-checksum-kind="${view.kind}"`))
      assert.ok(html.includes(view.label.replace(/&/g, '&amp;')))
      assert.doesNotMatch(html, /[0-9a-f]{64}/)
    }
  const bad = render({ policy: 'x' })
  assert.match(bad, /Not verified/)
  assert.match(bad, /data-checksum-kind="unverified"/)
  assert.match(bad, /role="status"/)
})

test('component: colors come from app theme tokens, not hard-coded hex', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(fileURLToPath(new URL('../src/renderer/components/ChecksumStatus.tsx', import.meta.url)), 'utf8')
  assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/)
  assert.match(src, /useTheme\(\)/)
  // text must not take the tone colour (light success/warning fail 4.5:1); only the glyph does.
  const { render } = loadComponent()
  const text = render(props({ policy: 'best-effort', outcome: 'unavailable' }))
  assert.match(text, /font-size:12px;color:#B4B4BD/i)
  assert.match(text, /color:#F2F2F5/i)
  assert.doesNotMatch(text.replace(/<span aria-hidden="true"[^>]*>.*?<\/span>/g, ''), /#FF9F0A/i)
  // default ThemeContext is the dark theme; glyph colors must be exactly its tokens.
  assert.match(render(props({ policy: 'best-effort', outcome: 'unavailable' })), /color:#FF9F0A/i)
  assert.match(render(props()), /color:#00D84A/i)
  assert.match(render(props({ outcome: 'mismatch' })), /color:#FF3B30/i)
})

test('component: staging, retained and fallback markup stay truthful', () => {
  const { render } = loadComponent()
  const staging = render(props({ outcome: 'verified', phase: 'staging', retainedOriginal: true }))
  assert.match(staging, /Copy check pending/)
  assert.doesNotMatch(staging, /Checksum verified|Verified by checksum/)
  assert.match(staging, /Warning: The original file is still kept\./)
  const be = render(props({ policy: 'best-effort', outcome: 'skipped' }))
  assert.match(be, /Checksum unavailable/)
  assert.doesNotMatch(be, /size checked|file size|Checksum verified/i)
  const bad = render({ ...props(), retainedOriginal: 'yes' })
  assert.doesNotMatch(bad, /data-checksum-retained/)
  assert.match(bad, /Not verified/)
})

// --- wave 10: job-row helpers and TransferDock integration ---------------------------------------------------------

test('jobHasRetainedOriginal: only an exact true on the row or the summary counts', () => {
  assert.equal(jobHasRetainedOriginal({}), false)
  assert.equal(jobHasRetainedOriginal({ retainedOriginal: true }), true)
  assert.equal(jobHasRetainedOriginal({ checksum: { retainedOriginal: true } }), true)
  for (const bad of ['true', 1, 'yes', {}, [], null, undefined, false]) {
    assert.equal(jobHasRetainedOriginal({ retainedOriginal: bad }), false, String(bad))
    assert.equal(jobHasRetainedOriginal({ checksum: { retainedOriginal: bad } }), false, String(bad))
  }
  assert.equal(jobHasRetainedOriginal({ get retainedOriginal(): unknown { throw new Error('x') } }), false)
})

test('jobChecksumStatusProps: absent summary is null; flags merge once; malformed summary shows fallback', () => {
  assert.equal(jobChecksumStatusProps({}), null)
  assert.equal(jobChecksumStatusProps({ retainedOriginal: true }), null)
  assert.equal(jobChecksumStatusProps({ checksum: null }), null)
  const sum = { policy: 'required', outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: false }
  assert.equal(jobChecksumStatusProps({ checksum: sum })?.retainedOriginal, false)
  assert.equal(jobChecksumStatusProps({ checksum: sum, retainedOriginal: true })?.retainedOriginal, true)
  assert.equal(jobChecksumStatusProps({ checksum: { ...sum, retainedOriginal: true } })?.retainedOriginal, true)
  for (const junk of ['verified', 42, [], true, {}]) {
    const props = jobChecksumStatusProps({ checksum: junk })
    assert.ok(props)
    const v = presentChecksumStatus(props)
    assert.equal(v.kind, 'unverified')
    assert.equal(v.verified, false)
  }
  // an extra digest-like field never survives into the presentation
  const leak = presentChecksumStatus(jobChecksumStatusProps({ checksum: { ...sum, digest: 'f'.repeat(64) } }))
  assert.doesNotMatch(JSON.stringify(leak), /ffffffff/)
})

test('shared staging-verified + published is pending/unverified, never success', () => {
  for (const policy of ['best-effort', 'required'] as const)
    for (const needsRecheck of [false, true]) {
      const props = jobChecksumStatusProps({ checksum: { policy, outcome: 'staging-verified', phase: 'published', needsRecheck, retainedOriginal: false } })
      const v = presentChecksumStatus(props)
      assert.equal(v.verified, false)
      assert.notEqual(v.tone, 'success')
      assert.match(v.kind, /^(unverified|copy-check-pending|check-needed)$/)
    }
})

interface Dock {
  render: (p: unknown) => string
}

function loadDock(): Dock {
  const dir = mkdtempSync(join(tmpdir(), 'dock-'))
  try {
    const entry = fileURLToPath(new URL('../src/renderer/components/TransferDock.tsx', import.meta.url))
    const out = join(dir, 'bundle.cjs')
    const src =
      `import { createElement } from 'react'\n` +
      `import { renderToStaticMarkup } from 'react-dom/server'\n` +
      `import { TransferDock } from ${JSON.stringify(entry)}\n` +
      `export const render = (p: any) => renderToStaticMarkup(createElement(TransferDock, p))\n`
    buildSync({
      stdin: { contents: src, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'tsx', sourcefile: join(dir, 'h.tsx') },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      outfile: out,
      logLevel: 'silent',
      alias: { '@droidwire/shared': fileURLToPath(new URL('../src/shared/types.ts', import.meta.url)) },
    })
    return createRequire(import.meta.url)(out) as Dock
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const job = (over: Record<string, unknown> = {}) => ({
  id: 'j1', kind: 'pull', state: 'interrupted', deviceTransport: 'adb', deviceLabel: 'Pixel', deviceIdentified: true, deviceConnected: true,
  sourcePath: '/s', destPath: '/d', fileName: 'a.bin', bytesTotal: 1, bytesDone: 0, attempts: 1, failureCode: null, failureMessage: null,
  verify: 'none', createdAt: 0, updatedAt: 0, needsConfirm: null, tracked: false, ...over,
})
const dockProps = (jobs: unknown[], errors: Record<string, string> = {}) => ({
  transfers: [], unfinished: jobs, status: null, errors,
  onDismiss() {}, onCancel() {}, onPause() {}, onResume() {}, canPause: () => false, onReorder() {}, onRetry() {}, onRestart() {}, onDiscard() {}, onRecheck() {},
  onOpenDownloads() {}, onReveal() {},
})
const checksum = (over: Record<string, unknown> = {}) => ({ policy: 'required', outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: false, ...over })

function withOpenDock<T>(fn: (d: Dock) => T): T {
  const g = globalThis as { localStorage?: unknown }
  const prior = g.localStorage
  g.localStorage = { getItem: () => '1', setItem() {} }
  try { return fn(loadDock()) } finally { g.localStorage = prior }
}

test('TransferDock: legacy row has no checksum UI, keeps Restart and Discard', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ state: 'failed', failureCode: 'io-error' })])))
  assert.doesNotMatch(html, /data-checksum|role="status"|Warning:/)
  assert.match(html, />Restart</)
  assert.match(html, /aria-label="Discard this record"/)
  assert.doesNotMatch(html, /aria-disabled/)
})

test('TransferDock: verified only for published; staging, staging-verified+published and fallback are not success', () => {
  const cases: Array<[Record<string, unknown>, RegExp, boolean]> = [
    [checksum(), /Checksum verified/, true],
    [checksum({ outcome: 'staging-verified', phase: 'staging' }), /Copy check pending/, false],
    [checksum({ outcome: 'staging-verified', phase: 'published' }), /Not verified/, false],
    [checksum({ policy: 'best-effort', outcome: 'unavailable' }), /Checksum unavailable/, false],
    [checksum({ outcome: 'mismatch' }), /Copy does not match/, false],
  ]
  for (const [sum, label, verified] of cases) {
    // The backend reports verified only for a completed job; the other cases are state-independent.
    const html = withOpenDock((d) => d.render(dockProps([job({ state: verified ? 'completed' : 'interrupted', checksum: sum })])))
    assert.match(html, label)
    assert.equal(/Checksum verified|Verified by checksum/.test(html), verified, JSON.stringify(sum))
    assert.doesNotMatch(html, /size checked|Check again|[0-9a-f]{64}/i)
  }
})

test('TransferDock: queued/off row with kept original shows one warning, an enabled discard and the explanatory note', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ id: 'q1', state: 'queued', retainedOriginal: true })])))
  assert.equal(html.match(/Warning: The original file is still kept\./g)?.length, 1)
  assert.doesNotMatch(html, /data-checksum-kind/)
  assert.match(html, /aria-describedby="discard-note-q1"/)
  assert.doesNotMatch(html, /aria-disabled/)
  assert.ok(html.includes(`id="discard-note-q1"`))
  assert.ok(html.includes(DISCARD_NOTE_TEXT))
  assert.doesNotMatch(html, /Adopt|Force|Delete original/i)
})

test('TransferDock: both flags set render the warning exactly once; completed row is visible without Restart', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ state: 'completed', retainedOriginal: true, checksum: checksum({ retainedOriginal: true }) })])))
  assert.equal(html.match(/The original file is still kept\./g)?.length, 1)
  assert.match(html, />Completed</)
  assert.doesNotMatch(html, />Restart</)
  assert.doesNotMatch(html, /Transfer failed/)
})

test('TransferDock: dismiss rejection from the errors map is shown and discard stays usable when no original is kept', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ state: 'failed', failureCode: 'io-error' })], { j1: 'Could not dismiss: record is protected' })))
  assert.match(html, /Could not dismiss: record is protected/)
  assert.doesNotMatch(html, /aria-disabled/)
})

test('TransferDock: malformed checksum on a row degrades to Not verified and never throws', () => {
  for (const sum of ['verified', 7, [], { policy: 'x' }]) {
    const html = withOpenDock((d) => d.render(dockProps([job({ checksum: sum })])))
    assert.match(html, /Not verified/)
    assert.doesNotMatch(html, /Checksum verified/)
  }
})

// --- wave 39: dock truthfulness, hash scrub, restart rules, contrast ---------------------------------------

test('scrubHashes removes full-length hex in any case and leaves shorter strings alone', () => {
  const d = 'ab'.repeat(32)
  assert.equal(scrubHashes(`x ${d} y ${d.toUpperCase()}`), 'x [hash] y [hash]')
  assert.equal(scrubHashes('abcdef0123456789'), 'abcdef0123456789')
  assert.ok(!/[0-9a-f]{64}/i.test(scrubHashes('f'.repeat(130))))
})

test('RESTARTABLE_STATES mirrors the main process and excludes completed, queued and live states', () => {
  assert.deepEqual([...RESTARTABLE_STATES].sort(), ['cancelled', 'failed', 'interrupted'])
})

test('jobChecksumStatusProps: a verified summary is only honoured for a completed job', () => {
  const sum = { policy: 'required', outcome: 'verified', phase: 'published', needsRecheck: false, retainedOriginal: false }
  for (const state of ['interrupted', 'failed', 'cancelled', 'queued', 'running', 'finalizing', undefined, 5]) {
    const p = jobChecksumStatusProps({ checksum: sum, state })
    assert.equal(presentChecksumStatus(p).verified, false, String(state))
    assert.equal(presentChecksumStatus(p).kind, 'unverified', String(state))
  }
  assert.equal(presentChecksumStatus(jobChecksumStatusProps({ checksum: sum, state: 'completed' })).verified, true)
  assert.equal(sum.outcome, 'verified', 'the input summary is not mutated')
})

test('TransferDock: completed and queued rows never get Restart or count towards Restart all', () => {
  const rows = [
    job({ id: 'a', fileName: 'a.bin', state: 'failed', failureCode: 'io-error' }),
    job({ id: 'b', fileName: 'b.bin', state: 'interrupted' }),
    job({ id: 'c', fileName: 'c.bin', state: 'completed', checksum: checksum() }),
    job({ id: 'd', fileName: 'd.bin', state: 'queued' }),
  ]
  const html = withOpenDock((d) => d.render(dockProps(rows)))
  assert.match(html, /Restart all \(2\)/)
  assert.equal((html.match(/>Restart</g) ?? []).length, 2)
})

test('TransferDock: a hash in a failure message or tooltip never reaches text or attributes', () => {
  const d = 'cd'.repeat(32)
  const html = withOpenDock((x) => x.render(dockProps([job({ state: 'failed', failureCode: 'io-error', failureMessage: `bad ${d} here` }), job({ id: 'j2', fileName: 'b.bin', state: 'failed' })], { j2: `rejected ${d}` })))
  assert.doesNotMatch(html, /[0-9a-f]{64}/i)
})

test('TransferDock: needsRecheck row says Check needed, offers only Check again, success wording absent', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ checksum: checksum({ outcome: 'staging-verified', phase: 'staging', needsRecheck: true }) })])))
  assert.match(html, /Check needed/)
  assert.doesNotMatch(html, /Checksum verified/i)
  // Explanation only: Restart is withheld, no control mentions a check, and the reason is present and linked.
  assert.ok(html.includes(RECHECK_NEEDED_TEXT))
  assert.doesNotMatch(html, />Restart</)
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(adopt|force)/i)
  assert.match(html, /<button[^>]*data-recheck-action[^>]*>Check again</)
})

test('TransferDock: Restart all skips needsRecheck rows and keeps the others', () => {
  const html = withOpenDock((d) => d.render(dockProps([
    job({ id: 'a', fileName: 'a.bin', state: 'interrupted' }),
    job({ id: 'b', fileName: 'b.bin', state: 'interrupted' }),
    job({ id: 'r', fileName: 'r.bin', state: 'interrupted', checksum: checksum({ outcome: 'staging-verified', phase: 'staging', needsRecheck: true }) }),
  ])))
  assert.match(html, /Restart all \(2\)/)
})

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const ratio = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05) }

test('contrast: all checksum and dock text tokens meet 4.5:1 on the surface in both themes', () => {
  for (const [name, t] of [['dark', darkTheme], ['light', lightTheme]] as const) {
    for (const key of ['textPrimary', 'textSecondary'] as const) {
      assert.match(t[key], /^#[0-9A-Fa-f]{6}$/, `${name}.${key} is a plain hex token`)
      assert.ok(ratio(t[key], t.surface) >= 4.5, `${name}.${key} ${ratio(t[key], t.surface).toFixed(2)}`)
    }
  }
})

test('ChecksumStatus uses only textPrimary/textSecondary for text; tone tokens colour decorative glyphs only', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(fileURLToPath(new URL('../src/renderer/components/ChecksumStatus.tsx', import.meta.url)), 'utf8')
  const textColours = [...src.matchAll(/color: (theme\.\w+|glyphColor)/g)].map((m) => m[1])
  const allowed = new Set(['theme.textSecondary', 'theme.textPrimary', 'glyphColor', 'theme.warning'])
  for (const c of textColours) assert.ok(allowed.has(c), c)
  assert.equal([...src.matchAll(/aria-hidden="true"[^>]*color: (glyphColor|theme\.warning)/g)].length, 3, 'every coloured glyph is aria-hidden')
})

test('TransferDock: a verified summary on an interrupted row is Not verified (never success)', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ state: 'interrupted', checksum: checksum() })])))
  assert.match(html, /Not verified/)
  assert.doesNotMatch(html, /Checksum verified/)
})

test('isDockJob: unfinished always; completed only when not verified; queued only with a kept original; tracked never', () => {
  const j = (o: Record<string, unknown>) => ({ tracked: false, ...o })
  for (const state of ['interrupted', 'failed', 'cancelled']) assert.equal(isDockJob(j({ state })), true, state)
  assert.equal(isDockJob(j({ state: 'completed' })), false)
  assert.equal(isDockJob(j({ state: 'completed', checksum: checksum() })), false, 'verified needs no attention')
  assert.equal(isDockJob(j({ state: 'completed', checksum: checksum({ policy: 'best-effort', outcome: 'unavailable' }) })), true)
  assert.equal(isDockJob(j({ state: 'completed', retainedOriginal: true })), true)
  assert.equal(isDockJob(j({ state: 'queued' })), false)
  assert.equal(isDockJob(j({ state: 'queued', retainedOriginal: true })), true)
  assert.equal(isDockJob(j({ state: 'queued', checksum: checksum() })), false)
  for (const state of ['interrupted', 'completed', 'queued', 'running']) assert.equal(isDockJob(j({ state, tracked: true, retainedOriginal: true, checksum: checksum() })), false, state)
  // the one tracked row that stays: a recheck of it is running in the main process
  assert.equal(isDockJob(j({ state: 'interrupted', tracked: true, checksum: checksum({ outcome: 'staging-verified', phase: 'staging', needsRecheck: true }) })), true)
  assert.equal(isDockJob(j({ state: 'failed', tracked: true, checksum: checksum({ needsRecheck: true }) })), false)
  assert.equal(isDockJob(j({ state: 'running', retainedOriginal: true })), false)
})

test('jobNeedsRecheck / jobRestartable: only an exact true flag blocks restart', () => {
  assert.equal(jobNeedsRecheck({ checksum: checksum({ needsRecheck: true }) }), true)
  for (const v of ['yes', 1, null, undefined, false]) assert.equal(jobNeedsRecheck({ checksum: checksum({ needsRecheck: v }) }), false)
  assert.equal(jobNeedsRecheck({}), false)
  assert.equal(jobRestartable({ state: 'interrupted', checksum: checksum({ needsRecheck: true }) }), false)
  assert.equal(jobRestartable({ state: 'interrupted', checksum: checksum() }), true)
  assert.equal(jobRestartable({ state: 'completed' }), false)
  assert.equal(jobRestartable({ state: 'queued' }), false)
})

test('TransferDock: an action error on a row with no checksum and no kept original adds an alert but no retained notice', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ id: 'e1', state: 'failed', failureCode: 'io-error' })], { e1: 'Could not discard: nope' })))
  assert.match(html, /role="alert"[^>]*>Could not discard: nope</)
  assert.doesNotMatch(html, /The original file is still kept\./)
  assert.match(html, /aria-describedby="job-error-e1"/)
})

test('TransferDock: a queued row is labelled Queued, never failed', () => {
  const html = withOpenDock((d) => d.render(dockProps([job({ id: 'q2', state: 'queued', retainedOriginal: true })])))
  assert.match(html, />Queued</)
  assert.doesNotMatch(html, /Transfer failed/)
})

// --- wave 45: Check again --------------------------------------------------------------------------------------

const recheckRow = (over: Record<string, unknown> = {}) => job({ id: 'r1', checksum: checksum({ outcome: 'staging-verified', phase: 'staging', needsRecheck: true }), ...over })

test('recheckNotice: nothing for answers that changed the record; text otherwise, with defaults and hostile shapes', () => {
  assert.equal(recheckNotice({ status: 'completed', message: null, summary: null }), null)
  assert.equal(recheckNotice({ status: 'mismatch', message: 'ignored' }), null)
  assert.equal(recheckNotice({ status: 'unavailable', message: 'Busy right now.' }), 'Busy right now.')
  assert.equal(recheckNotice({ status: 'failed', message: null }), RECHECK_DEFAULT_MESSAGES.failed)
  assert.equal(recheckNotice({ status: 'cancelled', message: '  ' }), RECHECK_DEFAULT_MESSAGES.cancelled)
  assert.equal(recheckNotice({ status: 'unavailable' }), RECHECK_DEFAULT_MESSAGES.unavailable)
  for (const bad of [null, undefined, 5, 'x', {}, { status: 'weird' }, { status: 'failed', message: 7 }]) assert.equal(typeof recheckNotice(bad), 'string', String(bad))
  assert.equal(recheckNotice(Object.create(null, { status: { get() { throw new Error('x') } } })), RECHECK_DEFAULT_MESSAGES.failed)
})

test('isRecheckInFlight: only interrupted + tracked + needsRecheck', () => {
  const sum = checksum({ outcome: 'staging-verified', phase: 'staging', needsRecheck: true })
  assert.equal(isRecheckInFlight({ state: 'interrupted', tracked: true, checksum: sum }), true)
  assert.equal(isRecheckInFlight({ state: 'interrupted', tracked: false, checksum: sum }), false)
  assert.equal(isRecheckInFlight({ state: 'queued', tracked: true, checksum: sum }), false)
  assert.equal(isRecheckInFlight({ state: 'interrupted', tracked: true, checksum: checksum() }), false)
})

test('TransferDock: a needsRecheck row offers Check again and still hides Restart, with no force/adopt/delete action', () => {
  const html = withOpenDock((d) => d.render(dockProps([recheckRow()])))
  assert.match(html, new RegExp(`data-recheck-action[^>]*>${CHECK_AGAIN_LABEL}<`))
  assert.doesNotMatch(html, />Restart</)
  assert.match(html, /aria-describedby="recheck-needed-r1"/)
  assert.doesNotMatch(html, /aria-disabled="true"[^>]*data-recheck-action|data-recheck-action[^>]*aria-disabled/)
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(adopt|force|delete original|re-?read)/i)
  assert.ok(html.includes('Use Check again') || html.includes('Use Check&#x27;'), 'the note points at the action')
  assert.equal((html.match(/data-recheck-action/g) ?? []).length, 1)
})

test('TransferDock: rows without a recheck offer no Check again (legacy, verified, best-effort, queued retained)', () => {
  for (const j of [job(), job({ state: 'completed', checksum: checksum() }), job({ checksum: checksum({ policy: 'best-effort', outcome: 'unavailable' }) }), job({ state: 'queued', retainedOriginal: true })]) {
    assert.doesNotMatch(withOpenDock((d) => d.render(dockProps([j]))), /data-recheck-action|Check again/)
  }
})

test('TransferDock: a recheck in flight shows Checking kept file, aria-busy, a polite status, a disabled-by-aria Discard and no Restart', () => {
  const html = withOpenDock((d) => d.render(dockProps([recheckRow({ tracked: true })])))
  assert.match(html, new RegExp(`aria-disabled="true"[^>]*aria-busy="true"[^>]*aria-describedby="recheck-status-r1"[^>]*data-recheck-action[^>]*>${CHECKING_LABEL}<`))
  assert.match(html, new RegExp(`id="recheck-status-r1" role="status" data-recheck-status[^>]*>${CHECKING_STATUS_TEXT}<`))
  assert.doesNotMatch(html, /<button[^>]*data-recheck-action[^>]*disabled=""/)
  assert.match(html, /aria-label="Discard this record"[^>]*aria-disabled="true"/)
  assert.doesNotMatch(html, />Restart</)
})

test('recheckNotice caps a long message', () => {
  assert.equal((recheckNotice({ status: 'failed', message: 'x'.repeat(900) }) as string).length, 300)
})
