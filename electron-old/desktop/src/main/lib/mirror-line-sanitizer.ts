// Streaming, bounded sanitizer for text coming out of a pty (promoted from the HW03 model; tests in test/mirror-line-sanitizer.test.ts).
//
// Guarantees:
//  - memory is bounded: one partial line (maxLine) plus one partial escape sequence (maxSeq), whatever the input;
//  - escape sequences split across chunks are handled; an unterminated or overlong sequence is dropped and parsing
//    resynchronises, and a newline always ends a broken sequence so a readiness line is never swallowed;
//  - the "^D" plus backspaces that `script` echoes once at the very start of the stream (stdin is /dev/null) is removed
//    only at the start, never in the middle of output;
//  - output is line text terminated by "\n"; CR and other C0/C1 controls are removed.

export interface SanitizerLimits {
  maxLine: number
  maxSeq: number
}

export const DEFAULT_SANITIZER_LIMITS: SanitizerLimits = { maxLine: 2048, maxSeq: 256 }

export interface SanitizerStats {
  truncatedLines: number
  droppedSequences: number
}

type Mode = 'text' | 'esc' | 'csi' | 'osc' | 'oscEsc' | 'str' | 'strEsc' | 'charset' | 'skip' | 'skipEsc'

export class LineSanitizer {
  private readonly limits: SanitizerLimits
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private mode: Mode = 'text'
  private seqLen = 0
  private skipCsi = false
  private line = ''
  private discarding = false
  // startup "^D\b\b" detection: 0 = decided, 1 = expecting "^", 2 = expecting "D", 3 = expecting backspaces
  private startup: 0 | 1 | 2 | 3 = 1
  private startupHeld = ''
  private backspaces = 0
  readonly stats: SanitizerStats = { truncatedLines: 0, droppedSequences: 0 }

  constructor(limits: SanitizerLimits = DEFAULT_SANITIZER_LIMITS) {
    this.limits = limits
  }

  /** Feeds bytes or text; returns the completed lines (each ends with "\n"). */
  push(chunk: Uint8Array | string): string[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    const out: string[] = []
    for (const ch of text) this.step(ch, out)
    return out
  }

  /** End of stream: releases a pending partial line (without a newline) and resets all state. */
  flush(): string[] {
    const tail = this.decoder.decode()
    const out: string[] = []
    for (const ch of tail) this.step(ch, out)
    if (this.startup !== 0) this.flushStartup(out)
    if (this.line.length > 0 && !this.discarding) out.push(this.line)
    this.line = ''
    this.discarding = false
    this.mode = 'text'
    this.seqLen = 0
    return out
  }

  /** Text of the partial line not yet terminated (already sanitized). For diagnostics only. */
  pending(): string {
    return this.line
  }

  private step(ch: string, out: string[]): void {
    if (this.startup !== 0 && this.mode === 'text') {
      if (this.startupStep(ch, out)) return
    }
    this.core(ch, out)
  }

  /** Returns true when the character was consumed by the startup matcher. */
  private startupStep(ch: string, out: string[]): boolean {
    if (this.startup === 1) {
      if (ch === '^') { this.startup = 2; this.startupHeld = ch; return true }
      this.startup = 0
      return false
    }
    if (this.startup === 2) {
      if (ch === 'D') { this.startup = 3; this.startupHeld += ch; return true }
      this.flushStartup(out)
      return false
    }
    // startup === 3: one or more backspaces complete the echo
    if (ch === '\b') { this.backspaces++; this.startupHeld += ch; return true }
    if (this.backspaces > 0) {
      this.startup = 0
      this.startupHeld = ''
      return false // the echo is dropped; this character is ordinary output
    }
    this.flushStartup(out)
    return false
  }

  private flushStartup(out: string[]): void {
    const held = this.startupHeld
    this.startup = 0
    this.startupHeld = ''
    this.backspaces = 0
    for (const h of held) this.core(h, out)
  }

  private core(ch: string, out: string[]): void {
    const code = ch.codePointAt(0) ?? 0
    switch (this.mode) {
      case 'text':
        return this.text(ch, code, out)
      case 'esc':
        if (ch === '[') return this.enter('csi')
        if (ch === ']') return this.enter('osc')
        if (ch === 'P' || ch === 'X' || ch === '^' || ch === '_') return this.enter('str')
        if (ch === '(' || ch === ')' || ch === '*' || ch === '+' || ch === '#') return this.enter('charset')
        if (ch === '\n') return this.abort(out, ch, code)
        if (code === 0x1b) return // ESC ESC: stay
        this.mode = 'text' // two-character escape (ESC =, ESC >, ESC c ...)
        this.seqLen = 0
        return
      case 'charset':
        this.mode = 'text'
        this.seqLen = 0
        if (ch === '\n') this.abort(out, ch, code)
        return
      case 'csi':
        if (this.over()) return this.drop()
        if (code >= 0x40 && code <= 0x7e) { this.mode = 'text'; this.seqLen = 0; return }
        if (code >= 0x20 && code <= 0x3f) return
        return this.abort(out, ch, code) // CAN, SUB, newline, anything unexpected ends the sequence
      case 'osc':
        if (this.over()) return this.drop()
        if (code === 0x07 || code === 0x9c) { this.mode = 'text'; this.seqLen = 0; return }
        if (code === 0x1b) { this.mode = 'oscEsc'; return }
        if (ch === '\n') return this.abort(out, ch, code)
        return
      case 'oscEsc':
        if (ch === '\\') { this.mode = 'text'; this.seqLen = 0; return }
        if (ch === '\n') return this.abort(out, ch, code)
        this.mode = 'osc'
        return
      case 'str':
        if (this.over()) return this.drop()
        if (code === 0x9c) { this.mode = 'text'; this.seqLen = 0; return }
        if (code === 0x1b) { this.mode = 'strEsc'; return }
        if (ch === '\n') return this.abort(out, ch, code)
        return
      case 'skip':
        if (ch === '\n') return this.abort(out, ch, code, false)
        if (code === 0x07 || code === 0x9c) { this.mode = 'text'; return }
        if (code === 0x1b) { this.mode = 'skipEsc'; return }
        if (this.skipCsi && code >= 0x40 && code <= 0x7e) { this.mode = 'text'; return }
        return
      case 'skipEsc':
        if (ch === '\\') { this.mode = 'text'; return }
        if (ch === '\n') return this.abort(out, ch, code, false)
        this.mode = 'skip'
        return
      case 'strEsc':
        if (ch === '\\') { this.mode = 'text'; this.seqLen = 0; return }
        if (ch === '\n') return this.abort(out, ch, code)
        this.mode = 'str'
        return
    }
  }

  private enter(mode: Mode): void {
    this.mode = mode
    this.seqLen = 0
  }

  private over(): boolean {
    this.seqLen++
    return this.seqLen > this.limits.maxSeq
  }

  /** Overlong sequence: discard the rest of its payload up to its terminator or the end of the line, never as text. */
  private drop(): void {
    this.stats.droppedSequences++
    this.skipCsi = this.mode === 'csi'
    this.mode = 'skip'
    this.seqLen = 0
  }

  /** A sequence ended abnormally: count it, leave sequence mode, and treat the offending character as text. */
  private abort(out: string[], ch: string, code: number, count: boolean = true): void {
    if (count) this.stats.droppedSequences++
    this.mode = 'text'
    this.seqLen = 0
    this.text(ch, code, out)
  }

  private text(ch: string, code: number, out: string[]): void {
    if (code === 0x1b) { this.enter('esc'); return }
    if (code === 0x9b) { this.enter('csi'); return }
    if (code === 0x9d) { this.enter('osc'); return }
    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) { this.enter('str'); return }
    if (ch === '\n') {
      if (this.discarding) { this.discarding = false; this.line = ''; return }
      out.push(this.line + '\n')
      this.line = ''
      return
    }
    if (ch === '\t') { this.add(' '); return }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return // C0, DEL, C1: dropped (includes CR, BS)
    this.add(ch)
  }

  private add(ch: string): void {
    if (this.discarding) return
    if (this.line.length >= this.limits.maxLine) {
      this.discarding = true
      this.stats.truncatedLines++
      return
    }
    this.line += ch
  }
}
