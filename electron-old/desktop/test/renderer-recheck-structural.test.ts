import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Wave 45: the renderer reaches the recheck only through one hook method and one App prop. Electron and React cannot
// run under the test runner, so the wiring is checked as text (comments stripped); behaviour is covered by the inert
// drivers and checksum-status.test.ts.

const R = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer')
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
const read = (...p: string[]): string => strip(fs.readFileSync(path.join(R, ...p), 'utf8'))
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') || e.name.endsWith('.tsx') ? [path.join(d, e.name)] : []))

test('App passes exactly the hook method to the dock, once', () => {
  const app = read('App.tsx')
  assert.equal((app.match(/onRecheck=\{recovered\.recheck\}/g) ?? []).length, 1)
  assert.equal((app.match(/jobsRecheck/g) ?? []).length, 0, 'App never calls the API itself')
  assert.match(app, /onRestart=\{recovered\.restart\}/); assert.match(app, /onDiscard=\{recovered\.dismiss\}/)
})

test('only the hook calls window.droidwire.jobsRecheck, once, and the dock never touches the API', () => {
  const users = walk(R).filter(f => /jobsRecheck/.test(strip(fs.readFileSync(f, 'utf8')))).map(f => path.relative(R, f))
  assert.deepEqual(users, [path.join('hooks', 'useRecoveredJobs.ts')])
  const hook = read('hooks', 'useRecoveredJobs.ts')
  assert.equal((hook.match(/window\.droidwire\.jobsRecheck\(id\)/g) ?? []).length, 1)
  assert.match(hook, /!jobNeedsRecheck\(row\)/); assert.match(hook, /row\.tracked/)
  assert.doesNotMatch(read('components', 'TransferDock.tsx'), /window\.droidwire/)
})

test('the hook subscribes to the existing update events only once each (no duplicate listeners)', () => {
  const hook = read('hooks', 'useRecoveredJobs.ts')
  assert.equal((hook.match(/onJobsChanged\(/g) ?? []).length, 1)
  assert.equal((hook.match(/onQueueChanged\(/g) ?? []).length, 1)
})

test('no action offers force, adopt, delete or a source re-read; the recheck copy says it needs no phone', () => {
  const dock = read('components', 'TransferDock.tsx') + read('lib', 'checksumStatus.ts')
  assert.doesNotMatch(dock, /jobsForce|jobsAdopt|adoptFile|deleteOriginal|statRemote|listFiles/)
  assert.match(read('lib', 'checksumStatus.ts'), /needs no phone/)
})
