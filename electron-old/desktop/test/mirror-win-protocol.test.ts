import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WinProtocolParser } from '../src/main/lib/mirror-win-protocol.ts'
import type { WinEvent } from '../src/main/lib/mirror-win-protocol.ts'

const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
const HELLO = '{"v":2,"k":"hello"}\n'
const WIN = (x: string, y: string, w: string, h: string, on = 'true', fs = 'false', front = '123'): string =>
  `{"v":2,"k":"win","id":7,"x":${x},"y":${y},"w":${w},"h":${h},"on":${on},"fs":${fs},"front":${front},"aux":0}\n`

function run(...chunks: string[]): { events: WinEvent[]; parser: WinProtocolParser } {
  const parser = new WinProtocolParser()
  const events: WinEvent[] = []
  for (const c of chunks) events.push(...parser.push(enc(c)))
  return { events, parser }
}
function violation(text: string): string {
  const { events, parser } = run(text)
  const v = events.filter((e) => e.type === 'violation')
  assert.equal(v.length, 1, `expected one violation for ${JSON.stringify(text)}, got ${JSON.stringify(events)}`)
  assert.equal(parser.failed, true)
  assert.equal(events[events.length - 1].type, 'violation')
  return (v[0] as { reason: string }).reason
}

test('accepts hello then win, none, ambiguous, gone', () => {
  const { events, parser } = run(HELLO + WIN('-5', '10', '400', '300') + '{"v":2,"k":"none"}\n{"v":2,"k":"ambiguous","n":3}\n{"v":2,"k":"gone"}\n')
  assert.deepEqual(events, [
    { type: 'hello' },
    { type: 'win', windowId: 7, bounds: { x: -5, y: 10, w: 400, h: 300 }, onScreen: true, fullscreen: false, frontPid: 123, aux: 0 },
    { type: 'none' },
    { type: 'ambiguous', count: 3 },
    { type: 'gone' },
  ])
  assert.equal(parser.failed, false)
})

test('front null is accepted and flags map', () => {
  const { events } = run(HELLO + WIN('0', '0', '1440', '900', 'false', 'true', 'null'))
  assert.deepEqual(events[1], { type: 'win', windowId: 7, bounds: { x: 0, y: 0, w: 1440, h: 900 }, onScreen: false, fullscreen: true, frontPid: null, aux: 0 })
})

test('byte-at-a-time delivery equals one-shot delivery', () => {
  const text = HELLO + WIN('1', '2', '400', '300') + '{"v":2,"k":"none"}\n'
  const parser = new WinProtocolParser()
  const events: WinEvent[] = []
  for (const b of enc(text)) events.push(...parser.push(Uint8Array.of(b)))
  assert.deepEqual(events, run(text).events)
})

test('first line must be hello', () => {
  assert.match(violation('{"v":2,"k":"none"}\n'), /hello/)
  assert.match(violation(WIN('1', '2', '400', '300')), /hello/)
})

test('rejects malformed, reordered, padded and extra-key lines', () => {
  const bad = [
    '{"v":3,"k":"none"}', '{"v":2,"k":"none"} ', ' {"v":2,"k":"none"}', '{"v":2,"k":"NONE"}', '{"k":"none","v":2}',
    '{"v":2,"k":"none","extra":1}', '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false}',
    '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"on":1,"fs":false,"front":1,"aux":0}', '{"v":2,"k":"win","id":7,"x":01,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","id":7,"x":1.5,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}', '{"v":2,"k":"win","id":7,"x":+1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","id":7,"x":1e3,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}', '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":-400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":-1,"aux":0}', '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":"1","aux":0}',
    '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"title":"x","on":true,"fs":false,"front":1,"aux":0}', 'null', '[]', 'garbage', '',
    '{"v":2,"k":"ambiguous","n":"2"}', '{"v":2,"k":"ambiguous"}',
    // version 1 lines and v2 lines with a missing, reordered, zero, huge or signed id / aux are rejected
    '{"v":1,"k":"none"}', '{"v":1,"k":"win","x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1}',
    '{"v":2,"k":"win","x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","x":1,"id":7,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","id":-7,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","id":1000000000,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}',
    '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":-1}',
    '{"v":2,"k":"win","id":7,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":100}',
    '{"v":2,"k":"refused","n":1}', '{"v":2,"k":"lost","id":7}', '{"v":2,"k":"REFUSED"}',
  ]
  for (const line of bad) violation(HELLO + line + '\n')
})

test('rejects invalid bounds', () => {
  assert.match(violation(HELLO + WIN('0', '0', '0', '300')), /size/)
  assert.match(violation(HELLO + WIN('0', '0', '31', '300')), /size/)
  assert.match(violation(HELLO + WIN('0', '0', '400', '32769')), /size/)
  assert.match(violation(HELLO + WIN('100001', '0', '400', '300')), /origin/)
  assert.match(violation(HELLO + WIN('0', '-100001', '400', '300')), /origin/)
  assert.match(violation(HELLO + WIN('999999999999', '0', '400', '300')), /unknown/)
  assert.match(violation(HELLO + '{"v":2,"k":"ambiguous","n":1}\n'), /count/)
  assert.match(violation(HELLO + '{"v":2,"k":"ambiguous","n":0}\n'), /count/)
  assert.match(violation(HELLO + WIN('0', '0', '400', '300', 'true', 'false', '0')), /front/)
})

test('accepts boundary bounds', () => {
  const { events, parser } = run(HELLO + WIN('-100000', '100000', '32', '32768'))
  assert.equal(parser.failed, false)
  assert.deepEqual((events[1] as { bounds: unknown }).bounds, { x: -100000, y: 100000, w: 32, h: 32768 })
})

test('non-ascii, control and NUL bytes fail', () => {
  assert.match(violation(HELLO + '{"v":2,"k":"none"\u0000}\n'), /control|non-ascii/)
  assert.match(violation(HELLO + '{"v":2,"k":"none"}\r\n'), /control|non-ascii/)
  assert.match(violation(HELLO + '{"v":2,"k":"nonee"}é\n'), /control|non-ascii/)
})

test('oversized line fails without buffering unbounded input', () => {
  const parser = new WinProtocolParser({ maxLine: 64 })
  const events = parser.push(enc(HELLO + 'x'.repeat(10000)))
  assert.equal(events[events.length - 1].type, 'violation')
  assert.ok(parser.bufferedBytes <= 64)
  assert.deepEqual(parser.push(enc('more')), [])
})

test('flood of lines in one chunk fails', () => {
  const parser = new WinProtocolParser({ maxLinesPerPush: 4 })
  const events = parser.push(enc(HELLO + '{"v":2,"k":"none"}\n'.repeat(10)))
  assert.equal(events.filter((e) => e.type === 'none').length, 3)
  assert.equal(events[events.length - 1].type, 'violation')
})

test('data after gone fails, and a failed parser stays failed', () => {
  assert.match(violation(HELLO + '{"v":2,"k":"gone"}\n{"v":2,"k":"none"}\n'), /after gone/)
  const { parser } = run('junk\n')
  assert.deepEqual(parser.push(enc(HELLO)), [])
})

test('finish reports truncation', () => {
  const p = new WinProtocolParser()
  p.push(enc(HELLO + '{"v":2,"k":"no'))
  const r = p.finish()
  assert.equal(r.clean, false)
  assert.equal(r.events[0].type, 'violation')
  const q = new WinProtocolParser()
  q.push(enc(HELLO))
  assert.deepEqual(q.finish(), { clean: true, events: [] })
})

test('negative zero origin is normalised to zero', () => {
  const { events } = run(HELLO + WIN('-0', '-0', '400', '300'))
  const b = (events[1] as { bounds: { x: number; y: number } }).bounds
  assert.ok(Object.is(b.x, 0) && Object.is(b.y, 0))
})

test('window id 0 and out-of-range ids are violations; refused and lost are accepted as events', () => {
  assert.match(violation(HELLO + '{"v":2,"k":"win","id":0,"x":1,"y":2,"w":400,"h":300,"on":true,"fs":false,"front":1,"aux":0}\n'), /id/)
  const p = new WinProtocolParser()
  const ev = p.push(new TextEncoder().encode(HELLO + '{"v":2,"k":"refused"}\n{"v":2,"k":"lost"}\n'))
  assert.deepEqual(ev, [{ type: 'hello' }, { type: 'refused' }, { type: 'lost' }])
})
