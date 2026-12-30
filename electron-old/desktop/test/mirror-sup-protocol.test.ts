import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SupProtocolParser } from '../src/main/lib/mirror-sup-protocol.ts'
import type { SupEvent, SupParserLimits } from '../src/main/lib/mirror-sup-protocol.ts'
import { T, cat, enc, rng } from './fixtures/mirror-sup-fakes.ts'

const HS = (): Uint8Array => cat(T.hello(), T.started(100)) // valid prefix: HELLO + STARTED

function parseAll(chunks: Uint8Array[], limits?: Partial<SupParserLimits>): { events: SupEvent[]; parser: SupProtocolParser } {
  const parser = new SupProtocolParser(limits)
  const events: SupEvent[] = []
  for (const c of chunks) events.push(...parser.push(c))
  return { events, parser }
}

/** Merges adjacent out events so an implementation may emit one frame in several pieces. */
function norm(events: SupEvent[]): unknown[] {
  const res: unknown[] = []
  let acc: number[] | null = null
  const flushAcc = (): void => { if (acc) { res.push({ type: 'out', hex: Buffer.from(acc).toString('hex') }); acc = null } }
  for (const e of events) {
    if (e.type === 'out') { acc = ((acc ?? []) as number[]).concat(Array.from(e.data)); continue }
    flushAcc()
    res.push(e)
  }
  flushAcc()
  return res
}

function violates(bytes: Uint8Array, limits?: Partial<SupParserLimits>): boolean {
  const { events, parser } = parseAll([bytes], limits)
  const v = events.filter((e) => e.type === 'violation')
  return parser.failed && v.length === 1 && events[events.length - 1]?.type === 'violation'
}

function ok(bytes: Uint8Array, limits?: Partial<SupParserLimits>): SupEvent[] {
  const { events, parser } = parseAll([bytes], limits)
  assert.equal(parser.failed, false, `unexpected violation: ${JSON.stringify(events.filter((e) => e.type === 'violation'))}`)
  return events
}

const PAYLOAD = Uint8Array.from([0x1b, 0x5b, 0x33, 0x32, 0x6d, 0x0d, 0x0a, 0xff, 0xfe, 0x80, 0x00, 0x0a])
const FULL = cat(
  T.hello(), T.started(4242),
  T.out('hello'), T.out(PAYLOAD), T.out('OUT 5\nHELLO v1\nEND\n'),
  T.stop('command'), T.ladder('INT'), T.ladder('TERM'), T.ladder('KILL'),
  T.groupkill(), T.dropped(10, 2), T.signaled(9, 1), T.end(),
)

test('valid full transcript yields the expected typed events', () => {
  const ev = norm(ok(FULL))
  assert.deepEqual(ev.map((e) => (e as { type: string }).type), [
    'hello', 'started', 'out', 'stop', 'ladder', 'ladder', 'ladder', 'groupkill', 'dropped', 'signaled', 'end',
  ])
  const started = ev[1] as { pid: number }
  assert.equal(started.pid, 4242)
  const sig = ev[9] as { sig: number; core: boolean }
  assert.equal(sig.sig, 9)
  assert.equal(sig.core, true)
  const dropped = ev[8] as { bytes: number; chunks: number }
  assert.deepEqual([dropped.bytes, dropped.chunks], [10, 2])
  assert.deepEqual((ev[4] as { step: string }).step, 'INT')
  assert.deepEqual((ev[6] as { step: string }).step, 'KILL')
  assert.equal((ev[3] as { reason: string }).reason, 'command')
})

test('OUT payload bytes are raw: newlines, escapes, high bytes and protocol-looking text are not parsed', () => {
  const expected = Buffer.concat([Buffer.from('hello'), Buffer.from(PAYLOAD), Buffer.from('OUT 5\nHELLO v1\nEND\n')]).toString('hex')
  const out = norm(ok(FULL)).find((e) => (e as { type: string }).type === 'out') as { hex: string }
  assert.equal(out.hex, expected)
})

test('negative control: a corrupted transcript does not equal the valid parse', () => {
  const bad = cat(FULL.subarray(0, 20), enc('Z'), FULL.subarray(21))
  const { events } = parseAll([bad])
  assert.notDeepEqual(norm(events), norm(ok(FULL)))
})

test('outcome events carry typed values', () => {
  assert.deepEqual(ok(cat(HS(), T.exited(7))).filter((e) => e.type === 'exited'), [{ type: 'exited', code: 7 }])
  assert.deepEqual(ok(cat(HS(), T.signaled(15, 0))).filter((e) => e.type === 'signaled'), [{ type: 'signaled', sig: 15, core: false }])
  assert.deepEqual(ok(cat(HS(), T.uncertain('waitfail'))).filter((e) => e.type === 'uncertain'), [{ type: 'uncertain', reason: 'waitfail' }])
  assert.deepEqual(ok(cat(T.hello(), T.refused('cancelled'), T.end())).filter((e) => e.type === 'refused'), [{ type: 'refused', reason: 'cancelled' }])
})

test('byte-by-byte feeding equals one-shot parsing', () => {
  const oneShot = norm(parseAll([FULL]).events)
  const bytes = Array.from(FULL, (b) => Uint8Array.of(b))
  const { events, parser } = parseAll(bytes)
  assert.equal(parser.failed, false)
  assert.deepEqual(norm(events), oneShot)
})

test('random chunk splits (seeded) equal one-shot parsing and respect the buffer bound', () => {
  const oneShot = norm(parseAll([FULL]).events)
  const r = rng(12345)
  for (let i = 0; i < 300; i++) {
    const parser = new SupProtocolParser()
    const events: SupEvent[] = []
    let at = 0
    while (at < FULL.length) {
      const n = 1 + Math.floor(r() * 40)
      events.push(...parser.push(FULL.slice(at, at + n)))
      assert.ok(parser.bufferedBytes <= 8192)
      at += n
    }
    assert.equal(parser.failed, false)
    assert.deepEqual(norm(events), oneShot, `split run ${i}`)
  }
})

test('one chunk may hold many frames and a trailing partial frame completes later', () => {
  const parser = new SupProtocolParser()
  const first = parser.push(cat(T.hello(), T.started(5), T.out('abc'), enc('OUT 4\nab')))
  assert.deepEqual(first.filter((e) => e.type !== 'out').map((e) => e.type), ['hello', 'started'])
  const second = parser.push(enc('cd'))
  assert.equal(parser.failed, false)
  const all = norm([...first, ...second]) as { type: string; hex?: string }[]
  const outs = all.filter((e) => e.type === 'out').map((e) => e.hex).join('')
  assert.equal(outs, Buffer.from('abcabcd').toString('hex'))
})

test('bufferedBytes reflects a held partial payload and returns to zero when complete', () => {
  const parser = new SupProtocolParser()
  parser.push(cat(T.hello(), T.started(5), enc('OUT 10\n12345')))
  assert.ok(parser.bufferedBytes > 0 && parser.bufferedBytes <= 8192)
  parser.push(enc('67890'))
  assert.equal(parser.failed, false)
  assert.equal(parser.bufferedBytes, 0)
})

// ---- hostile lengths ----

for (const bad of ['0', '-1', '4097', '99999999999999999999', '01', ' 5', '5 ', '0x10', '+5', '5.0', '1e3', '', 'abc', '00', '9007199254740993']) {
  test(`OUT length ${JSON.stringify(bad)} is a violation`, () => {
    assert.ok(violates(cat(HS(), enc(`OUT ${bad}\n`), enc('xxxxx'))), bad)
  })
}

test('OUT length boundaries: 1 and maxOut (4096) are valid, with exact payload', () => {
  const evs = ok(cat(HS(), enc('OUT 1\nA'), T.out(new Uint8Array(4096).fill(0x42))))
  const total = evs.filter((e) => e.type === 'out').reduce((n, e) => n + (e as { data: Uint8Array }).data.length, 0)
  assert.equal(total, 4097)
})

test('custom limits: maxOut and maxLine boundaries', () => {
  assert.equal(violates(cat(HS(), T.out(new Uint8Array(17).fill(1))), { maxOut: 16 }), true)
  ok(cat(HS(), T.out(new Uint8Array(16).fill(1))), { maxOut: 16 })
  // 'STARTED pid=1234567' is 19 bytes before its newline
  ok(cat(T.hello(), enc('STARTED pid=1234567\n')), { maxLine: 19 })
  assert.equal(violates(cat(T.hello(), enc('STARTED pid=1234567\n')), { maxLine: 18 }), true)
})

test('overlong line without newline is a violation and never buffers beyond maxLine+1', () => {
  const parser = new SupProtocolParser()
  const events = parser.push(new Uint8Array(100000).fill(0x41))
  assert.equal(parser.failed, true)
  assert.equal(events.filter((e) => e.type === 'violation').length, 1)
  assert.ok(parser.bufferedBytes <= 257, `buffered ${parser.bufferedBytes}`)
})

test('overlong line fed in tiny pieces is flagged as soon as it exceeds maxLine', () => {
  const parser = new SupProtocolParser()
  let seen = -1
  for (let i = 0; i < 400; i++) {
    const ev = parser.push(Uint8Array.of(0x41))
    assert.ok(parser.bufferedBytes <= 257)
    if (ev.some((e) => e.type === 'violation')) { seen = i; break }
  }
  assert.ok(seen >= 0 && seen <= 256, `violation at byte ${seen}`)
  assert.equal(parser.failed, true)
})

test('a line exactly at the default maxLine limit with newline but unknown is still a violation (not a crash)', () => {
  assert.ok(violates(cat(new Uint8Array(256).fill(0x41), enc('\n'))))
})

test('huge flood of garbage is bounded and rejected quickly', () => {
  const parser = new SupProtocolParser()
  for (let i = 0; i < 200; i++) parser.push(new Uint8Array(1 << 20).fill(0x58))
  assert.equal(parser.failed, true)
  assert.ok(parser.bufferedBytes <= 8192)
})

test('huge flood of valid OUT frames stays within maxBuffered and delivers every byte', () => {
  const parser = new SupProtocolParser()
  parser.push(HS())
  const frame = T.out(new Uint8Array(4096).fill(0x61))
  let delivered = 0
  const burst = cat(...Array.from({ length: 16 }, () => frame))
  for (let i = 0; i < 128; i++) { // 128 * 16 * 4096 = 8 MiB
    for (const e of parser.push(burst)) if (e.type === 'out') delivered += e.data.length
    assert.ok(parser.bufferedBytes <= 8192)
  }
  assert.equal(parser.failed, false)
  assert.equal(delivered, 128 * 16 * 4096)
})

test('bufferedBytes never exceeds small custom maxBuffered', () => {
  const parser = new SupProtocolParser({ maxLine: 64, maxOut: 100, maxBuffered: 120 })
  parser.push(HS())
  for (let i = 0; i < 50; i++) {
    parser.push(T.out(new Uint8Array(100).fill(i)).slice(0, 60))
    assert.ok(parser.bufferedBytes <= 120)
    if (parser.failed) break
  }
})

// ---- grammar ----

const GRAMMAR_VIOLATIONS: [string, Uint8Array][] = [
  ['unknown line', cat(T.hello(), enc('BOGUS\n'))],
  ['empty line', cat(T.hello(), enc('\n'))],
  ['lowercase hello', enc('hello v1\n')],
  ['bare HELLO', enc('HELLO\n')],
  ['CRLF line ending', enc('HELLO v1\r\n')],
  ['STARTED without pid', cat(T.hello(), enc('STARTED\n'))],
  ['STARTED empty pid', cat(T.hello(), enc('STARTED pid=\n'))],
  ['STARTED non-numeric pid', cat(T.hello(), enc('STARTED pid=abc\n'))],
  ['STARTED negative pid', cat(T.hello(), enc('STARTED pid=-1\n'))],
  ['STARTED pid over MAX_SAFE_INTEGER', cat(T.hello(), enc('STARTED pid=9007199254740992\n'))],
  ['STARTED trailing junk', cat(T.hello(), enc('STARTED pid=1 extra\n'))],
  ['EXITED non-numeric', cat(HS(), enc('EXITED code=abc\n'))],
  ['EXITED negative', cat(HS(), enc('EXITED code=-1\n'))],
  ['EXITED fractional', cat(HS(), enc('EXITED code=1.5\n'))],
  ['EXITED missing code', cat(HS(), enc('EXITED\n'))],
  ['EXITED over MAX_SAFE_INTEGER', cat(HS(), enc('EXITED code=9007199254740992\n'))],
  ['SIGNALED bad core', cat(HS(), enc('SIGNALED sig=9 core=2\n'))],
  ['SIGNALED missing core', cat(HS(), enc('SIGNALED sig=9\n'))],
  ['SIGNALED missing sig', cat(HS(), enc('SIGNALED core=0\n'))],
  ['SIGNALED sig over MAX_SAFE_INTEGER', cat(HS(), enc('SIGNALED sig=9007199254740992 core=0\n'))],
  ['DROPPED missing chunks', cat(HS(), enc('DROPPED bytes=5\n'))],
  ['DROPPED bytes over MAX_SAFE_INTEGER', cat(HS(), enc('DROPPED bytes=9007199254740992 chunks=1\n'))],
  ['DROPPED negative', cat(HS(), enc('DROPPED bytes=-5 chunks=1\n'))],
  ['LADDER unknown step', cat(HS(), enc('LADDER HUP\n'))],
  ['LADDER missing step', cat(HS(), enc('LADDER\n'))],
  ['UNCERTAIN without reason', cat(HS(), enc('UNCERTAIN\n'))],
  ['REFUSED without reason', cat(T.hello(), enc('REFUSED\n'))],
  ['STOP without reason', cat(HS(), enc('STOP\n'))],
]

for (const [name, bytes] of GRAMMAR_VIOLATIONS) {
  test(`grammar violation: ${name}`, () => {
    assert.ok(violates(bytes))
  })
}

test('MAX_SAFE_INTEGER itself is accepted for pid', () => {
  const ev = ok(cat(T.hello(), enc('STARTED pid=9007199254740991\n')))
  assert.equal((ev.find((e) => e.type === 'started') as { pid: number }).pid, 9007199254740991)
})

test('out-of-order events are violations', () => {
  const cases: [string, Uint8Array][] = [
    ['OUT before STARTED', cat(T.hello(), T.out('x'))],
    ['EXITED before STARTED', cat(T.hello(), T.exited(0))],
    ['SIGNALED before STARTED', cat(T.hello(), T.signaled(9))],
    ['UNCERTAIN before STARTED', cat(T.hello(), T.uncertain())],
    ['LADDER before STARTED', cat(T.hello(), T.ladder('INT'))],
    ['STARTED before HELLO', T.started(5)],
    ['OUT before HELLO', T.out('x')],
    ['END before anything after STARTED', cat(HS(), T.end())],
    ['second STARTED', cat(HS(), T.started(6))],
    ['second outcome', cat(HS(), T.exited(0), T.exited(1))],
    ['EXITED then SIGNALED', cat(HS(), T.exited(0), T.signaled(9))],
  ]
  for (const [name, bytes] of cases) assert.ok(violates(bytes), name)
})

test('REFUSED directly after HELLO is valid; with END it ends the stream', () => {
  const ev = ok(cat(T.hello(), T.refused('path'), T.end()))
  assert.deepEqual(ev.map((e) => e.type), ['hello', 'refused', 'end'])
})

test('second HELLO is a violation, also split across chunks', () => {
  assert.ok(violates(cat(T.hello(), T.hello())))
  const parser = new SupProtocolParser()
  parser.push(enc('HELLO v1\nHEL'))
  const ev = parser.push(enc('LO v1\n'))
  assert.ok(ev.some((e) => e.type === 'violation'))
})

test('anything after END is a violation', () => {
  const base = cat(HS(), T.exited(0), T.end())
  assert.equal(violates(cat(base, T.end())), true)
  assert.equal(violates(cat(base, T.hello())), true)
  assert.equal(violates(cat(base, T.out('x'))), true)
  assert.equal(violates(cat(base, enc('\n'))), true)
  ok(base) // negative control: the clean transcript is fine
})

test('events before a violation in the same chunk are still delivered, in order', () => {
  const events = parseAll([cat(T.hello(), T.started(3), enc('BOGUS\n'), T.exited(0))]).events
  assert.deepEqual(events.map((e) => e.type), ['hello', 'started', 'violation'])
})

test('violation carries a non-empty reason string', () => {
  const ev = parseAll([enc('BOGUS\n')]).events
  assert.equal(ev.length, 1)
  assert.equal(ev[0]?.type, 'violation')
  assert.ok(typeof (ev[0] as { reason: string }).reason === 'string' && (ev[0] as { reason: string }).reason.length > 0)
})

// ---- fail closed ----

test('fail closed: exactly one violation, then nothing, ever', () => {
  const parser = new SupProtocolParser()
  const first = parser.push(enc('BOGUS\n'))
  assert.deepEqual(first.map((e) => e.type), ['violation'])
  assert.equal(parser.failed, true)
  for (const chunk of [FULL, T.hello(), enc('HELLO v1\n'), new Uint8Array(0), enc('x'), T.end()]) {
    assert.deepEqual(parser.push(chunk), [])
    assert.equal(parser.failed, true)
  }
  assert.ok(parser.bufferedBytes <= 8192)
})

test('not failed before the first violation (negative control)', () => {
  const parser = new SupProtocolParser()
  parser.push(T.hello())
  assert.equal(parser.failed, false)
})

test('a violation mid-OUT-payload cannot happen but a violation after a partial frame still closes cleanly', () => {
  const parser = new SupProtocolParser()
  parser.push(cat(HS(), enc('OUT 10\nabc')))
  assert.equal(parser.failed, false)
  const ev = parser.push(enc('defghij' + 'BOGUS\n'))
  assert.equal(parser.failed, true)
  assert.equal(ev.filter((e) => e.type === 'violation').length, 1)
})

// ---- copy semantics ----

test('out data is a copy: mutating the input chunk afterwards changes nothing', () => {
  const chunk = cat(HS(), T.out('secret-bytes'))
  const parser = new SupProtocolParser()
  const events = parser.push(chunk)
  const before = Buffer.concat(events.filter((e) => e.type === 'out').map((e) => Buffer.from((e as { data: Uint8Array }).data))).toString()
  chunk.fill(0)
  const after = Buffer.concat(events.filter((e) => e.type === 'out').map((e) => Buffer.from((e as { data: Uint8Array }).data))).toString()
  assert.equal(before, 'secret-bytes')
  assert.equal(after, 'secret-bytes')
})

test('out data is a copy for payload split across pushes, and does not share the input buffer', () => {
  const parser = new SupProtocolParser()
  parser.push(HS())
  const c1 = enc('OUT 6\nabc')
  const c2 = enc('def')
  const ev = [...parser.push(c1), ...parser.push(c2)]
  c1.fill(0x7a)
  c2.fill(0x7a)
  const text = Buffer.concat(ev.filter((e) => e.type === 'out').map((e) => Buffer.from((e as { data: Uint8Array }).data))).toString()
  assert.equal(text, 'abcdef')
  for (const e of ev) if (e.type === 'out') assert.notEqual(e.data.buffer, c1.buffer)
})

test('Buffer input (a Uint8Array subclass) is accepted', () => {
  const parser = new SupProtocolParser()
  const ev = parser.push(Buffer.from(cat(HS())))
  assert.deepEqual(ev.map((e) => e.type), ['hello', 'started'])
})

// ---- never throws ----

test('fuzz: 2000 seeded random inputs never throw, stay bounded and fail closed', () => {
  const r = rng(987654321)
  const pieces = [T.hello(), T.started(7), T.out('hi'), T.exited(0), T.end(), enc('OUT 99999\n'), enc('STARTED pid=\n'), enc('\n'), enc('\r\n'), enc('OUT 3\n')]
  for (let i = 0; i < 2000; i++) {
    const limits = i % 5 === 0 ? { maxLine: 32, maxOut: 64, maxBuffered: 100 } : undefined
    const parser = new SupProtocolParser(limits)
    const maxBuf = limits ? 100 : 8192
    let violations = 0
    let after = 0
    const steps = 1 + Math.floor(r() * 6)
    for (let s = 0; s < steps; s++) {
      let chunk: Uint8Array
      const mode = r()
      if (mode < 0.4) {
        chunk = Uint8Array.from({ length: Math.floor(r() * 300) }, () => Math.floor(r() * 256))
      } else if (mode < 0.8) {
        chunk = cat(...Array.from({ length: Math.floor(r() * 6) }, () => pieces[Math.floor(r() * pieces.length)] as Uint8Array))
        if (chunk.length > 0 && r() < 0.5) chunk[Math.floor(r() * chunk.length)] = Math.floor(r() * 256)
      } else {
        chunk = FULL.slice(Math.floor(r() * 40), Math.floor(r() * FULL.length))
      }
      let ev: SupEvent[] = []
      assert.doesNotThrow(() => { ev = parser.push(chunk) }, `case ${i}`)
      for (const e of ev) {
        if (parser.failed && e.type !== 'violation' && violations > 0) after++
        if (e.type === 'violation') violations++
      }
      assert.ok(parser.bufferedBytes <= maxBuf, `case ${i} buffered ${parser.bufferedBytes}`)
    }
    assert.ok(violations <= 1, `case ${i} violations ${violations}`)
    assert.equal(after, 0)
    if (violations === 1) assert.equal(parser.failed, true)
  }
})
