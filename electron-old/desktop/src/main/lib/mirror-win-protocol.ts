// Strict, incremental, bounded parser for the dwwin event stream (native/mirror-win/dwwin.swift). Pure: no I/O, never
// throws, fails closed. Every line must match one exact grammar (fixed key order, no whitespace, no extra keys); the
// first line must be the hello line; nothing may follow a gone line. Any deviation yields one violation event and the
// parser then ignores all further input.

export interface WinBounds {
  x: number
  y: number
  w: number
  h: number
}

export type WinEvent =
  | { type: 'hello' }
  | { type: 'win'; windowId: number; bounds: WinBounds; onScreen: boolean; fullscreen: boolean; frontPid: number | null; aux: number }
  | { type: 'none' }
  | { type: 'ambiguous'; count: number }
  | { type: 'refused' }
  | { type: 'lost' }
  | { type: 'gone' }
  | { type: 'violation'; reason: string }

export interface WinParserLimits {
  /** longest accepted line, excluding the newline */
  maxLine: number
  /** most lines accepted from a single push() call */
  maxLinesPerPush: number
}

export const DEFAULT_WIN_LIMITS: WinParserLimits = { maxLine: 160, maxLinesPerPush: 64 }

/** Coordinate sanity: generous for multi-display layouts, small enough to reject garbage. */
export const WIN_COORD_LIMIT = 100000
export const WIN_MIN_SIZE = 32
export const WIN_MAX_SIZE = 32768

const INT = '(-?(?:0|[1-9][0-9]{0,8}))'
const UINT = '((?:0|[1-9][0-9]{0,8}))'
const BOOL = '(true|false)'
const HELLO = '{"v":2,"k":"hello"}'
const NONE = '{"v":2,"k":"none"}'
const GONE = '{"v":2,"k":"gone"}'
const REFUSED = '{"v":2,"k":"refused"}'
const LOST = '{"v":2,"k":"lost"}'
const AMBIGUOUS = new RegExp(`^\\{"v":2,"k":"ambiguous","n":${UINT}\\}$`)
const WIN = new RegExp(
  `^\\{"v":2,"k":"win","id":${UINT},"x":${INT},"y":${INT},"w":${UINT},"h":${UINT},"on":${BOOL},"fs":${BOOL},"front":(?:${UINT}|null),"aux":${UINT}\\}$`,
)

function outOf(n: number, lo: number, hi: number): boolean {
  return !Number.isSafeInteger(n) || n < lo || n > hi
}

export class WinProtocolParser {
  private readonly limits: WinParserLimits
  private line: number[] = []
  private failedFlag = false
  private helloSeen = false
  private goneSeen = false
  private tooLong = false

  constructor(limits: Partial<WinParserLimits> = {}) {
    this.limits = { ...DEFAULT_WIN_LIMITS, ...limits }
  }

  get failed(): boolean { return this.failedFlag }
  get bufferedBytes(): number { return this.line.length }

  push(chunk: Uint8Array): WinEvent[] {
    if (this.failedFlag) return []
    const out: WinEvent[] = []
    let lines = 0
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i]
      if (this.goneSeen) return this.fail(out, 'data after gone')
      if (b === 0x0a) {
        lines++
        if (lines > this.limits.maxLinesPerPush) return this.fail(out, 'too many lines in one chunk')
        const bytes = this.line
        this.line = []
        if (this.tooLong) return this.fail(out, 'line too long')
        const ev = this.parseLine(bytes)
        if (ev.type === 'violation') { this.failedFlag = true; out.push(ev); return out }
        out.push(ev)
        continue
      }
      if (this.line.length >= this.limits.maxLine) { this.tooLong = true; return this.fail(out, 'line too long') }
      this.line.push(b)
    }
    return out
  }

  /** Call at stream end; true when the stream stopped cleanly on a line boundary. */
  finish(): { clean: boolean; events: WinEvent[] } {
    if (this.failedFlag) return { clean: false, events: [] }
    if (this.line.length > 0) {
      const events: WinEvent[] = []
      this.fail(events, 'truncated line at end of stream')
      return { clean: false, events }
    }
    return { clean: true, events: [] }
  }

  private fail(out: WinEvent[], reason: string): WinEvent[] {
    this.failedFlag = true
    this.line = []
    out.push({ type: 'violation', reason })
    return out
  }

  private parseLine(bytes: number[]): WinEvent {
    for (const b of bytes) if (b < 0x20 || b > 0x7e) return { type: 'violation', reason: 'non-ascii or control byte' }
    const text = String.fromCharCode(...bytes)
    if (!this.helloSeen) {
      if (text !== HELLO) return { type: 'violation', reason: 'first line is not hello' }
      this.helloSeen = true
      return { type: 'hello' }
    }
    if (text === NONE) return { type: 'none' }
    if (text === REFUSED) return { type: 'refused' }
    if (text === LOST) return { type: 'lost' }
    if (text === GONE) { this.goneSeen = true; return { type: 'gone' } }
    const amb = AMBIGUOUS.exec(text)
    if (amb) {
      const n = Number(amb[1])
      if (outOf(n, 2, 1000)) return { type: 'violation', reason: 'ambiguous count out of range' }
      return { type: 'ambiguous', count: n }
    }
    const m = WIN.exec(text)
    if (!m) return { type: 'violation', reason: 'unknown line' }
    const id = Number(m[1])
    if (outOf(id, 1, 999_999_999)) return { type: 'violation', reason: 'window id out of range' }
    const aux = Number(m[9])
    if (outOf(aux, 0, 99)) return { type: 'violation', reason: 'aux count out of range' }
    const x = Number(m[2]) + 0, y = Number(m[3]) + 0, w = Number(m[4]), h = Number(m[5])
    if (outOf(x, -WIN_COORD_LIMIT, WIN_COORD_LIMIT) || outOf(y, -WIN_COORD_LIMIT, WIN_COORD_LIMIT)) {
      return { type: 'violation', reason: 'window origin out of range' }
    }
    if (outOf(w, WIN_MIN_SIZE, WIN_MAX_SIZE) || outOf(h, WIN_MIN_SIZE, WIN_MAX_SIZE)) {
      return { type: 'violation', reason: 'window size out of range' }
    }
    const front = m[8] === undefined ? null : Number(m[8])
    if (front !== null && outOf(front, 1, 2147483647)) return { type: 'violation', reason: 'front pid out of range' }
    return { type: 'win', windowId: id, bounds: { x, y, w, h }, onScreen: m[6] === 'true', fullscreen: m[7] === 'true', frontPid: front, aux }
  }
}
