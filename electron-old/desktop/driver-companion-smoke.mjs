// Companion bar visual smoke: bundles test/smoke/companion-smoke-main.ts into out/main/ and runs it under Electron with a
// throwaway profile. Needs `npm run build` (for out/preload and out/renderer) and native/mirror-win/build.sh.
// Usage: node driver-companion-smoke.mjs <out-dir>
import { buildSync } from 'esbuild'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.resolve(process.argv[2] ?? path.join(tmpdir(), 'droidwire-companion-smoke'))
mkdirSync(outDir, { recursive: true })
const dwwin = path.resolve(here, '..', 'native', '.out', 'mirror-win', 'dwwin')
const bundle = path.join(here, 'out', 'main', 'smoke-companion.cjs')
buildSync({
  entryPoints: [path.join(here, 'test', 'smoke', 'companion-smoke-main.ts')], bundle: true, platform: 'node', format: 'cjs',
  outfile: bundle, external: ['electron'], logLevel: 'error', alias: { '@droidwire/shared': path.resolve(here, '..', 'shared', 'types.ts') },
})
const fixture = path.join(outDir, 'win-fixture')
execFileSync('swiftc', ['-O', '-o', fixture, path.join(here, 'test', 'fixtures', 'mirror-win-window.swift')])
const layers = path.join(outDir, 'cg-layers')
execFileSync('swiftc', ['-O', '-o', layers, path.join(here, 'test', 'smoke', 'cg-layers.swift')])
const electronBin = createRequire(import.meta.url)('electron')
const profile = mkdtempSync(path.join(tmpdir(), 'dw-companion-profile-'))
const json = path.join(outDir, 'smoke.json')
const png = path.join(outDir, 'bar.png')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const r = spawnSync(electronBin, [bundle, `--user-data-dir=${profile}`, fixture, dwwin, layers, json, png], { env, encoding: 'utf8', timeout: 60000 })
rmSync(profile, { recursive: true, force: true })
rmSync(bundle, { force: true })
rmSync(fixture, { force: true })
rmSync(layers, { force: true })
console.log(`exit ${r.status}`, (r.stderr ?? '').slice(0, 800))
try { console.log(readFileSync(json, 'utf8')) } catch { console.log('no result file', r.stderr?.slice(0, 500)) }
