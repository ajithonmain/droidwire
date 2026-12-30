import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JobFailureCode } from '@droidwire/shared'
import { detailText, shortReason } from '../src/renderer/lib/transferText.ts'

test('every failure code has a short sentence, never raw adb output', () => {
  const codes: JobFailureCode[] = ['cancelled', 'app-quit', 'crash', 'device-disconnected', 'device-mismatch', 'device-unidentified', 'no-space', 'source-changed', 'source-missing', 'dest-appeared', 'dest-changed', 'verify-failed', 'conflict-unenforceable', 'not-started', 'io-error', 'unknown']
  for (const c of codes) {
    const t = shortReason(c, 'adb: error: failed to copy /very/long/path ... Input/output error '.repeat(10))
    assert.ok(t.length > 0 && t.length < 90, `${c}: ${t}`)
    assert.ok(!/adb|\//.test(t), `${c} leaks raw text: ${t}`)
  }
})

test('without a code the raw text is collapsed and bounded', () => {
  assert.equal(shortReason(null, '  a\n  b   c '), 'a b c')
  assert.ok(shortReason(undefined, 'x'.repeat(500)).length <= 80)
  assert.equal(shortReason(null, ''), 'Transfer failed')
  assert.ok(detailText('y'.repeat(900)).length <= 400)
})
