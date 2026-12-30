import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LineSanitizer } from '../src/main/lib/mirror-line-sanitizer.ts'

const all = (s: LineSanitizer, chunks: Array<string | Uint8Array>): string[] => chunks.flatMap(c => s.push(c))

test('plain lines pass through and CR from pty ONLCR is removed', () => {
  assert.deepEqual(all(new LineSanitizer(), ['INFO: 12 fps\r\nINFO: 13 fps\r\n']), ['INFO: 12 fps\n', 'INFO: 13 fps\n'])
})

test('CSI, OSC (BEL and ST), charset and two-char escapes are removed', () => {
  const s = new LineSanitizer()
  const text = '\x1b[2K\x1b[1;32mINFO: 14 fps\x1b[0m\x1b]0;title\x07\x1b]2;t2\x1b\\\x1b(B\x1b=\x1b>\n'
  assert.deepEqual(s.push(text), ['INFO: 14 fps\n'])
})

test('title escape glued to a line (seen in HW02) still yields the readiness text', () => {
  assert.deepEqual(new LineSanitizer().push('\x1b]0;Pixel 4a\x07INFO: 16 fps (+5 frames skipped)\r\n'), ['INFO: 16 fps (+5 frames skipped)\n'])
})

test('sequences split across every possible chunk boundary give the same result', () => {
  const text = '\x1b[1;32mINFO: 15 fps\x1b[0m\x1b]0;x\x07\n'
  const expected = ['INFO: 15 fps\n']
  for (let i = 1; i < text.length; i++) {
    assert.deepEqual(all(new LineSanitizer(), [text.slice(0, i), text.slice(i)]), expected, `split at ${i}`)
  }
})

test('multibyte characters split across byte chunks are decoded once', () => {
  const bytes = new TextEncoder().encode('café \u{1F600}\n')
  for (let i = 1; i < bytes.length; i++) {
    assert.deepEqual(all(new LineSanitizer(), [bytes.subarray(0, i), bytes.subarray(i)]), ['café \u{1F600}\n'])
  }
})

test('startup ^D and backspaces are removed once, only at the very start', () => {
  const s = new LineSanitizer()
  assert.deepEqual(s.push('^D\b\bscrcpy 5.0.1\r\n'), ['scrcpy 5.0.1\n'])
  // the same bytes mid-stream are ordinary text: only controls (backspaces) are removed, the caret and D stay
  assert.deepEqual(s.push('say ^D\b\b hi\n'), ['say ^D hi\n'])
})

test('startup echo split across chunks, and a non-matching start is preserved', () => {
  assert.deepEqual(all(new LineSanitizer(), ['^', 'D', '\b', '\b', 'ok\n']), ['ok\n'])
  assert.deepEqual(all(new LineSanitizer(), ['^', 'x\n']), ['^x\n'])
  assert.deepEqual(all(new LineSanitizer(), ['^D', 'z\n']), ['^Dz\n'])
  assert.deepEqual(all(new LineSanitizer(), ['^D\n']), ['^D\n'])
})

test('an overlong OSC is dropped within maxSeq and parsing resynchronises', () => {
  const s = new LineSanitizer({ maxLine: 2048, maxSeq: 64 })
  const out = s.push('\x1b]0;' + 'A'.repeat(500) + '\x07INFO: 12 fps\n')
  assert.equal(s.stats.droppedSequences, 1)
  // the tail of the dropped payload is ordinary text again, but memory stayed bounded and the line is still delivered
  assert.deepEqual(out, ['INFO: 12 fps\n']) // the dropped payload never leaks into the readiness line
})

test('an unterminated OSC or CSI cannot swallow the next line: newline ends it', () => {
  const s = new LineSanitizer()
  assert.deepEqual(s.push('\x1b]0;never ends\nINFO: 12 fps\n'), ['\n', 'INFO: 12 fps\n'])
  assert.deepEqual(new LineSanitizer().push('\x1b[12\nINFO: 13 fps\n'), ['\n', 'INFO: 13 fps\n'])
})

test('ESC at end of stream and 8-bit C1 introducers are bounded and harmless', () => {
  const s = new LineSanitizer()
  assert.deepEqual(s.push('abc\x1b'), [])
  assert.equal(s.pending(), 'abc')
  assert.deepEqual(s.push('\nnext\n'), ['abc\n', 'next\n']) // a dangling ESC does not hold the line open
  assert.deepEqual(s.push('\x9b31mINFO: 12 fps\n'), ['INFO: 12 fps\n'])
  assert.deepEqual(new LineSanitizer().push('\x9d0;t\x9cok\n'), ['ok\n'])
})

test('DCS/APC style strings end at ST and never leak', () => {
  assert.deepEqual(new LineSanitizer().push('\x1bPsecret\x1b\\\x1b_apc\x1b\\done\n'), ['done\n'])
})

test('a flood with no newline keeps memory at maxLine and counts one truncation per line', () => {
  const s = new LineSanitizer({ maxLine: 100, maxSeq: 64 })
  for (let i = 0; i < 1000; i++) s.push('x'.repeat(1000))
  assert.equal(s.pending().length, 100)
  assert.equal(s.stats.truncatedLines, 1)
  assert.deepEqual(s.push('\nnext\n'), ['next\n'])
  assert.equal(s.stats.truncatedLines, 1)
})

test('truncated line is dropped entirely, the following line is intact', () => {
  const s = new LineSanitizer({ maxLine: 10, maxSeq: 64 })
  assert.deepEqual(s.push('0123456789ABCDEF\nOK\n'), ['OK\n'])
})

test('binary garbage and control bytes never throw and never emit controls', () => {
  const s = new LineSanitizer()
  const bytes = new Uint8Array(65536)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 7) & 0xff
  const lines = s.push(bytes).concat(s.push('\n'))
  for (const l of lines) assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(l), 'no control characters survive')
})

test('throughput: 8 MiB of mixed escape-heavy output completes quickly (linear)', () => {
  const s = new LineSanitizer()
  const unit = '\x1b[0m\x1b]0;t\x07INFO: 12 fps\r\n'
  const chunk = unit.repeat(2000)
  const t0 = Date.now()
  let n = 0
  for (let i = 0; i < 150; i++) n += s.push(chunk).length
  assert.equal(n, 300000)
  assert.ok(Date.now() - t0 < 1500)
})

test('overlong CSI and string payloads are skipped to their terminator, not leaked', () => {
  const s = new LineSanitizer({ maxLine: 2048, maxSeq: 16 })
  assert.deepEqual(s.push('\x1b[' + '1;'.repeat(100) + 'mINFO: 12 fps\n'), ['INFO: 12 fps\n'])
  assert.deepEqual(s.push('\x1bP' + 'q'.repeat(100) + '\x1b\\INFO: 13 fps\n'), ['INFO: 13 fps\n'])
})

test('every pair of split points gives the same result for a multi-sequence line', () => {
  const text = '\x1b[1;32mINFO:\x1b]0;t\x07 14 fps\x1b[0m\r\n'
  for (let i = 1; i < text.length; i++) for (let j = i; j < text.length; j++) {
    assert.deepEqual(all(new LineSanitizer(), [text.slice(0, i), text.slice(i, j), text.slice(j)]), ['INFO: 14 fps\n'], `${i},${j}`)
  }
})

test('flush releases a final line without newline and pending multibyte bytes, once', () => {
  const s = new LineSanitizer()
  assert.deepEqual(s.push('INFO: 12 fps'), [])
  assert.deepEqual(s.flush(), ['INFO: 12 fps'])
  assert.deepEqual(s.flush(), [])
  const t = new LineSanitizer()
  t.push(new TextEncoder().encode('ok\u00e9').subarray(0, 3))
  assert.deepEqual(t.flush(), ['ok\uFFFD'])
})
