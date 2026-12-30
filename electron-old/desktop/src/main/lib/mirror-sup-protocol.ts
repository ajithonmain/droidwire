// Incremental, bounded parser for the dwsup event stream (native/mirror-sup).
// Pure: no I/O, never throws, fails closed.

export type SupEvent =
  | { type: 'hello' }
  | { type: 'started'; pid: number }
  | { type: 'out'; data: Uint8Array }
  | { type: 'stop'; reason: string }
  | { type: 'ladder'; step: 'INT' | 'TERM' | 'KILL' }
  | { type: 'groupkill' }
  | { type: 'dropped'; bytes: number; chunks: number }
  | { type: 'exited'; code: number }
  | { type: 'signaled'; sig: number; core: boolean }
  | { type: 'uncertain'; reason: string }
  | { type: 'refused'; reason: string }
  | { type: 'end' }
  | { type: 'violation'; reason: string }

export interface SupParserLimits {
  maxLine: number
  maxOut: number
  maxBuffered: number
}

export const DEFAULT_SUP_LIMITS: SupParserLimits = { maxLine: 256, maxOut: 4096, maxBuffered: 8192 }

const NUMBER = /^(?:0|[1-9][0-9]*)$/
const TOKEN = /^[A-Za-z0-9_]{1,32}$/
const LADDER_ORDER = { INT: 1, TERM: 2, KILL: 3 } as const

function toInt(text: string): number | null {
  if (!NUMBER.test(text) || text.length > 16) return null
  const n = Number(text)
  return Number.isSafeInteger(n) ? n : null
}

function kv(parts: string[], keys: string[]): string[] | null {
  if (parts.length !== keys.length) return null
  const out: string[] = []
  for (let i = 0; i < keys.length; i++) {
    const p = parts[i]
    if (!p.startsWith(`${keys[i]}=`)) return null
    out.push(p.slice(keys[i].length + 1))
  }
  return out
}

export class SupProtocolParser {
  private readonly limits: SupParserLimits
  private line: number[] = []
  private payload: Uint8Array | null = null
  private payloadFill = 0
  private failedFlag = false
  private reported = false
  private helloSeen = false
  private started = false
  private stopSeen = false
  private ladderRank = 0
  private outcome = false
  private ended = false
  private refused = false

  constructor(limits: Partial<SupParserLimits> = {}) {
    this.limits = { ...DEFAULT_SUP_LIMITS, ...limits }
  }

  get failed(): boolean { return this.failedFlag }
  get bufferedBytes(): number { return this.line.length + this.payloadFill }

  push(chunk: Uint8Array): SupEvent[] {
    if (this.failedFlag) return []
    const out: SupEvent[] = []
    try {
      let i = 0
      while (i < chunk.length) {
        if (this.ended) return this.fail(out, 'data after END')
        if (this.payload) {
          const take = Math.min(this.payload.length - this.payloadFill, chunk.length - i)
          this.payload.set(chunk.subarray(i, i + take), this.payloadFill)
          this.payloadFill += take
          i += take
          if (this.payloadFill === this.payload.length) {
            const data = this.payload
            this.payload = null
            this.payloadFill = 0
            out.push({ type: 'out', data })
          }
          continue
        }
        const b = chunk[i++]
        if (b === 0x0a) {
          const text = this.decodeLine()
          this.line = []
          if (text === null) return this.fail(out, 'non-ASCII or control byte in a line')
          const err = this.handleLine(text, out)
          if (err) return this.fail(out, err)
          continue
        }
        if (this.line.length >= this.limits.maxLine) return this.fail(out, 'line too long')
        this.line.push(b)
      }
      return out
    } catch {
      return this.fail(out, 'internal parser error')
    }
  }

  /**
   * End of stream. Returns one violation when the stream stopped inside a line or inside an OUT payload, so a
   * truncated tail is never mistaken for a clean end. Idempotent; never throws.
   */
  finish(): SupEvent[] {
    if (this.failedFlag) return []
    if (this.line.length > 0 || this.payload) return this.fail([], 'truncated stream')
    return []
  }

  private fail(out: SupEvent[], reason: string): SupEvent[] {
    this.failedFlag = true
    this.line = []
    this.payload = null
    this.payloadFill = 0
    if (!this.reported) {
      this.reported = true
      out.push({ type: 'violation', reason })
    }
    return out
  }

  private decodeLine(): string | null {
    let s = ''
    for (const b of this.line) {
      if (b < 0x20 || b > 0x7e) return null
      s += String.fromCharCode(b)
    }
    return s
  }

  /** Returns an error text for a violation, or null when the line was accepted. */
  private handleLine(text: string, out: SupEvent[]): string | null {
    if (this.ended) return 'data after END'
    const parts = text.split(' ')
    const head = parts[0]
    const rest = parts.slice(1)
    if (!this.helloSeen && !this.refused) {
      if (head === 'HELLO') {
        if (rest.length !== 1 || rest[0] !== 'v1') return 'unsupported HELLO'
        this.helloSeen = true
        out.push({ type: 'hello' })
        return null
      }
      if (head !== 'REFUSED') return 'stream does not start with HELLO'
    }
    switch (head) {
      case 'HELLO': return 'second HELLO'
      case 'REFUSED': {
        const v = kv(rest, ['reason'])
        if (!v || !TOKEN.test(v[0]) || this.started || this.refused) return 'bad REFUSED'
        this.refused = true
        out.push({ type: 'refused', reason: v[0] })
        return null
      }
      case 'END':
        if (rest.length !== 0 || (!this.outcome && !this.refused)) return 'END without outcome'
        this.ended = true
        out.push({ type: 'end' })
        return null
      default:
        break
    }
    if (this.refused) return 'event after REFUSED'
    switch (head) {
      case 'STARTED': {
        const v = kv(rest, ['pid'])
        const pid = v ? toInt(v[0]) : null
        if (pid === null || pid < 1 || this.started) return 'bad STARTED'
        this.started = true
        out.push({ type: 'started', pid })
        return null
      }
      default:
        break
    }
    if (!this.started) return 'event before STARTED'
    if (this.outcome && head !== 'END') return 'event after the outcome'
    switch (head) {
      case 'OUT': {
        if (rest.length !== 1) return 'bad OUT'
        const len = toInt(rest[0])
        if (len === null || len < 1 || len > this.limits.maxOut) return 'OUT length out of range'
        if (len + this.line.length > this.limits.maxBuffered) return 'OUT exceeds buffer limit'
        this.payload = new Uint8Array(len)
        this.payloadFill = 0
        return null
      }
      case 'STOP': {
        const v = kv(rest, ['reason'])
        if (!v || !TOKEN.test(v[0]) || this.stopSeen) return 'bad STOP'
        this.stopSeen = true
        out.push({ type: 'stop', reason: v[0] })
        return null
      }
      case 'LADDER': {
        const step = rest.length === 1 ? rest[0] : ''
        if (!(step in LADDER_ORDER) || !this.stopSeen) return 'bad LADDER'
        const rank = LADDER_ORDER[step as keyof typeof LADDER_ORDER]
        if (rank <= this.ladderRank) return 'LADDER out of order'
        this.ladderRank = rank
        out.push({ type: 'ladder', step: step as 'INT' | 'TERM' | 'KILL' })
        return null
      }
      case 'GROUPKILL':
        if (rest.length !== 0) return 'bad GROUPKILL'
        out.push({ type: 'groupkill' })
        return null
      case 'DROPPED': {
        const v = kv(rest, ['bytes', 'chunks'])
        const bytes = v ? toInt(v[0]) : null
        const chunks = v ? toInt(v[1]) : null
        if (bytes === null || chunks === null) return 'bad DROPPED'
        out.push({ type: 'dropped', bytes, chunks })
        return null
      }
      case 'EXITED': {
        const v = kv(rest, ['code'])
        const code = v ? toInt(v[0]) : null
        if (code === null || code > 255) return 'bad EXITED'
        this.outcome = true
        out.push({ type: 'exited', code })
        return null
      }
      case 'SIGNALED': {
        const v = kv(rest, ['sig', 'core'])
        const sig = v ? toInt(v[0]) : null
        if (sig === null || sig < 1 || sig > 127 || !v || (v[1] !== '0' && v[1] !== '1')) return 'bad SIGNALED'
        this.outcome = true
        out.push({ type: 'signaled', sig, core: v[1] === '1' })
        return null
      }
      case 'UNCERTAIN': {
        const v = kv(rest, ['reason'])
        if (!v || !TOKEN.test(v[0])) return 'bad UNCERTAIN'
        this.outcome = true
        out.push({ type: 'uncertain', reason: v[0] })
        return null
      }
      default:
        return 'unknown line'
    }
  }
}
