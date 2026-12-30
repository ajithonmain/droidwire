// Wave 19 structural tests: electron cannot load under the test runner, so ipc/mirror.ts and index.ts are checked as
// text. Comments are stripped before forbidden tokens are searched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main')

/** Removes // and block comments while leaving string, template and regex-free code intact. */
function stripComments(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++
    } else if (c === '/' && n === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
    } else if (c === '\'' || c === '"' || c === '`') {
      const quote = c
      out += c
      i++
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') { out += src[i]; i++ }
        out += src[i]
        i++
      }
      out += quote
      i++
    } else {
      out += c
      i++
    }
  }
  return out
}

const ipc = stripComments(fs.readFileSync(path.join(MAIN, 'ipc', 'mirror.ts'), 'utf8'))
const index = stripComments(fs.readFileSync(path.join(MAIN, 'index.ts'), 'utf8'))

/** Returns the text between the parenthesis that opens at `open` and its match. */
function balanced(src: string, open: number): string {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      i++
      while (i < src.length && src[i] !== ch) { if (src[i] === '\\') i++; i++ }
    } else if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return src.slice(open + 1, i) }
  }
  throw new Error('unbalanced')
}

function handlerCalls(src: string): { channel: string; body: string }[] {
  const found: { channel: string; body: string }[] = []
  const re = /\bhandle\(\s*'([^']+)'/g
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const open = src.indexOf('(', m.index)
    found.push({ channel: m[1], body: balanced(src, open) })
  }
  return found
}

function exportedNames(src: string): string[] {
  const names: string[] = []
  const re = /\bexport\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g
  for (let m = re.exec(src); m; m = re.exec(src)) names.push(m[1])
  return names
}

function functionBody(src: string, name: string): string {
  const m = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src)
  assert.ok(m, `function ${name} exists`)
  const brace = src.indexOf('{', balancedEnd(src, src.indexOf('(', m.index)))
  let depth = 0
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(brace + 1, i) }
  }
  throw new Error('unbalanced body')
}

function balancedEnd(src: string, open: number): number {
  return open + balanced(src, open).length + 1
}

// ---------------------------------------------------------------------------------------------------------------
// ipc/mirror.ts
// ---------------------------------------------------------------------------------------------------------------

test('ipc/mirror.ts registers exactly the five mirror channels, each once', () => {
  const channels = handlerCalls(ipc).map(h => h.channel)
  assert.deepEqual([...channels].sort(), ['mirror:nav', 'mirror:start', 'mirror:status', 'mirror:stop', 'phone:capabilities'])
})

test('ipc/mirror.ts exports registerMirrorHandlers, shutdownMirror and stopMirrorOnLastWindow', () => {
  const names = exportedNames(ipc)
  for (const n of ['registerMirrorHandlers', 'shutdownMirror', 'stopMirrorOnLastWindow']) {
    assert.ok(names.includes(n), `exports ${n}`)
  }
})

test('ipc/mirror.ts has no process spawning and does not import child_process', () => {
  assert.ok(!/\bchild_process\b/.test(ipc))
  assert.ok(!/\bexecFile(?:Sync)?\b/.test(ipc))
  assert.ok(!/\bexec(?:Sync)?\s*\(/.test(ipc))
  assert.ok(!/\bfork\s*\(/.test(ipc))
  // The only spawn permitted is a dependency name handed to the manager from a library module; a direct call is not.
  assert.ok(!/\bspawn(?:Sync)?\s*\(/.test(ipc), 'no direct spawn call')
  assert.ok(!/import[^;]*\bspawn\b[^;]*from/.test(ipc), 'spawn is not imported here')
})

test('ipc/mirror.ts never assigns to process.env', () => {
  assert.ok(!/\bprocess\.env(?:\s*\.\s*[\w$]+|\s*\[[^\]]*\])?\s*(?:[-+*/|&?]{0,2}=)(?!=)/.test(ipc), 'no assignment to process.env or a member of it')
  assert.ok(!/Object\.assign\(\s*process\.env/.test(ipc))
  assert.ok(!/\bdelete\s+process\.env/.test(ipc))
  assert.ok(!/\bprocess\.env\s*=/.test(ipc))
})

test('ipc/mirror.ts decides the mode with decideSupervisorMode and passes packaged: app.isPackaged', () => {
  assert.ok(/import\s*\{[^}]*\bdecideSupervisorMode\b[^}]*\}\s*from\s*'\.\.\/lib\/mirror-sup-dev\.ts'/.test(ipc), 'imports decideSupervisorMode from lib/mirror-sup-dev.ts')
  const m = /\bdecideSupervisorMode\(/.exec(ipc)
  assert.ok(m, 'calls decideSupervisorMode')
  const args = balanced(ipc, ipc.indexOf('(', m.index))
  assert.ok(/\bpackaged\s*:\s*app\.isPackaged\b/.test(args), 'packaged: app.isPackaged')
  assert.ok(/\benv\s*:\s*process\.env\b/.test(args), 'env: process.env')
  assert.ok(/\bfs\s*:\s*nodeSupDevFs\(\)/.test(args), 'fs: nodeSupDevFs()')
  assert.ok(/import\s*\{[^}]*\bnodeSupDevFs\b[^}]*\}\s*from\s*'\.\.\/lib\/mirror-sup-dev\.ts'/.test(ipc), 'imports nodeSupDevFs from lib/mirror-sup-dev.ts')
})

test('ipc/mirror.ts builds the controller from lib/mirror-ipc.ts', () => {
  assert.ok(/import\s*\{[^}]*\bcreateMirrorController\b[^}]*\}\s*from\s*'\.\.\/lib\/mirror-ipc\.ts'/.test(ipc))
  assert.ok(/\bcreateMirrorController\(/.test(ipc))
})

test('ipc/mirror.ts keeps the stub as the fallback: only the supervisor decision goes live', () => {
  assert.ok(/\bcreateMirrorContract\(/.test(ipc), 'the unavailable stub is still created')
  assert.ok(/\.mode\s*===\s*'supervisor'|case\s+'supervisor'\s*:/.test(ipc), 'live branch is keyed on the supervisor mode')
  assert.ok(/\blive\s*:\s*null\b/.test(ipc), 'the stub controller is built with live: null')
  // direct and refused must not be mapped to a live controller
  assert.ok(!/\.mode\s*===\s*'direct'[^\n]*live/.test(ipc))
  assert.ok(!/case\s+'(?:direct|refused)'\s*:[^\n]*\blive\s*:\s*(?!null)/.test(ipc))
})

test('ipc/mirror.ts logs the single enabled line', () => {
  const lines = ipc.split('\n').filter(l => l.includes('[mirror] development supervisor preview enabled'))
  assert.equal(lines.length, 1)
  assert.ok(/console\.(?:log|info|warn)\(/.test(lines[0]), 'logged with console')
})

test('ipc/mirror.ts hands renderer arguments only to the controller', () => {
  const calls = handlerCalls(ipc)
  const allowed: Record<string, string[]> = {
    'mirror:status': ['status'], 'mirror:start': ['start'], 'mirror:stop': ['stop'], 'mirror:nav': ['nav'], 'phone:capabilities': ['capabilities'],
  }
  for (const { channel, body } of calls) {
    const m = /^\s*'[^']+'\s*,\s*\(([^)]*)\)\s*=>\s*([\s\S]*)$/.exec(body)
    assert.ok(m, `${channel}: arrow handler`)
    const params = m[1].split(',').map(p => p.trim()).filter(Boolean)
    const rest = m[2].trim()
    const call = /^(?:void\s+)?([A-Za-z_$][\w$.]*)\.(\w+)\(([^()]*)\)\s*$/.exec(rest)
    assert.ok(call, `${channel}: the handler body is a single controller call, got: ${rest}`)
    assert.ok(allowed[channel].includes(call[2]), `${channel}: calls ${allowed[channel].join('/')}`)
    const passed = call[3].split(',').map(a => a.trim()).filter(Boolean)
    const rendererParams = params.slice(1)
    for (const a of passed) assert.ok(rendererParams.includes(a), `${channel}: argument ${a} is a renderer parameter passed straight through`)
    assert.deepEqual(passed, rendererParams, `${channel}: all renderer arguments go to the controller, in order`)
  }
})

test('ipc/mirror.ts never builds a path or an adb command from a handler parameter', () => {
  for (const { channel, body } of handlerCalls(ipc)) {
    assert.ok(!/\badb\b|\bpath\.|\bjoin\(|\bexec|\bspawn/i.test(body), `${channel}: handler body is free of adb and path use`)
  }
})

test('ipc/mirror.ts stopMirrorOnLastWindow calls the controller stopForLastWindow and cannot throw', () => {
  const body = functionBody(ipc, 'stopMirrorOnLastWindow')
  assert.ok(/\bstopForLastWindow\(/.test(body))
  assert.ok(/try\s*\{|\.catch\(|\.then\(\s*[^)]*,\s*[^)]+\)/.test(body) || /void\s+[\w$.]+\.stopForLastWindow\(\)/.test(body), 'errors are contained')
})

test('ipc/mirror.ts shutdownMirror calls the controller shutdown', () => {
  const body = functionBody(ipc, 'shutdownMirror')
  assert.ok(/\bshutdown\(/.test(body))
})

// ---------------------------------------------------------------------------------------------------------------
// index.ts
// ---------------------------------------------------------------------------------------------------------------

test('index.ts imports exactly registerMirrorHandlers, shutdownMirror and stopMirrorOnLastWindow from ipc/mirror.ts', () => {
  const m = /import\s*\{([^}]*)\}\s*from\s*'\.\/ipc\/mirror\.ts'/.exec(index)
  assert.ok(m, 'import from ./ipc/mirror.ts')
  const names = m[1].split(',').map(s => s.trim()).filter(Boolean).sort()
  assert.deepEqual(names, ['registerMirrorHandlers', 'shutdownMirror', 'stopMirrorOnLastWindow'])
})

test('index.ts has no other mirror wiring', () => {
  for (const mod of ['mirror-session', 'mirror-ipc', 'mirror-sup-dev', 'mirror-contract', 'mirror-deps', 'mirror-probe', 'mirror-runtime']) {
    assert.ok(!index.includes(mod), `index.ts does not import ${mod}`)
  }
  const ids = new Set(index.replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, "''").match(/\b[A-Za-z_$]*[Mm]irror[A-Za-z_$]*\b/g) ?? [])
  const known = new Set(['registerMirrorHandlers', 'shutdownMirror', 'stopMirrorOnLastWindow'])
  for (const id of ids) assert.ok(known.has(id), `unexpected mirror identifier in index.ts: ${id}`)
})

test('index.ts window-all-closed calls stopMirrorOnLastWindow as a void call and keeps the existing quit', () => {
  const m = /app\.on\(\s*'window-all-closed'/.exec(index)
  assert.ok(m, 'window-all-closed handler exists')
  const body = balanced(index, index.indexOf('(', m.index))
  assert.ok(/\bvoid\s+stopMirrorOnLastWindow\(\s*\)/.test(body), 'void stopMirrorOnLastWindow()')
  assert.ok(/process\.platform\s*!==\s*'darwin'/.test(body) && /app\.quit\(\)/.test(body), 'non-mac quit preserved')
  assert.ok(!/\bawait\s+stopMirrorOnLastWindow/.test(body))
  assert.equal((index.match(/stopMirrorOnLastWindow\(/g) ?? []).length, 1, 'called exactly once')
})

test('index.ts keeps shutdownMirror first in the createShutdownSequence list', () => {
  const m = /createShutdownSequence\(/.exec(index)
  assert.ok(m, 'createShutdownSequence call')
  const args = balanced(index, index.indexOf('(', m.index))
  const list = /^\s*\[([\s\S]*?)\]/.exec(args)
  assert.ok(list, 'array literal first argument')
  const items = list[1].split(',').map(s => s.trim()).filter(Boolean)
  assert.equal(items[0], 'shutdownMirror')
  assert.equal(items.filter(i => i === 'shutdownMirror').length, 1)
})

test('index.ts and ipc/mirror.ts never kill the adb server', () => {
  for (const src of [index, ipc]) {
    assert.ok(!/kill-server/.test(src))
    assert.ok(!/killServer/i.test(src))
  }
})

test('index.ts still registers the mirror handlers once', () => {
  assert.equal((index.match(/\bregisterMirrorHandlers\(\s*\)/g) ?? []).length, 1)
})
