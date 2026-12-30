#!/usr/bin/env node
// Generate (or verify, or remove) hardware-test fixtures. Nothing is generated
// unless you run this; nothing it creates is committed (see .gitignore).
//
//   node scripts/gen-fixtures.mjs                         all sets into $TMPDIR/droidwire-fixtures
//   node scripts/gen-fixtures.mjs --sets large300,names   only some sets
//   node scripts/gen-fixtures.mjs --out ~/droidwire-fixtures-run1 --small-count 500
//   node scripts/gen-fixtures.mjs --verify <dir> [--manifest <fixtures-dir>/manifest.json]
//                                                         hash a folder (e.g. a pulled copy) against the manifest
//   node scripts/gen-fixtures.mjs --clean                 delete the fixture folder
//
// Sets: large300 (300 MB), large2g (2 GB), small (many tiny files in nested folders), names (spaces, Unicode,
// emoji, shell metacharacters), longpath (deep folder chain with 200-character components).
import fs from 'node:fs'
import path from 'node:path'
import { ALL_SETS, assertFixtureDir, defaultFixtureDir, generateFixtures, removeFixtures, verifyAgainstManifest } from './lib/fixtures.ts'

const argv = process.argv.slice(2)
const arg = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
const flag = name => argv.includes(`--${name}`)

try {
  const out = assertFixtureDir(arg('out') ?? defaultFixtureDir())
  if (flag('clean')) {
    removeFixtures(out)
    console.log(`Removed ${out}`)
  } else if (arg('verify')) {
    const manifestPath = arg('manifest') ?? path.join(out, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const r = verifyAgainstManifest(path.resolve(arg('verify')), manifest)
    console.log(`ok ${r.ok}/${manifest.items.length}  missing ${r.missing.length}  mismatched ${r.mismatched.length}  extra ${r.extra.length}`)
    for (const [label, list] of [['missing', r.missing], ['mismatched', r.mismatched], ['extra', r.extra]]) for (const p of list.slice(0, 20)) console.log(`  ${label}: ${p}`)
    process.exit(r.missing.length || r.mismatched.length ? 1 : 0)
  } else {
    const sets = arg('sets') ? arg('sets').split(',').map(s => s.trim()) : [...ALL_SETS]
    for (const s of sets) if (!ALL_SETS.includes(s)) throw new Error(`Unknown set "${s}". Choose from ${ALL_SETS.join(', ')}`)
    const t0 = Date.now()
    const m = generateFixtures({ dir: out, sets, smallCount: arg('small-count') ? Number(arg('small-count')) : undefined })
    const total = m.items.reduce((s, i) => s + i.bytes, 0)
    console.log(`Wrote ${m.items.length} files (${(total / 1048576).toFixed(1)} MB) to ${out} in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    console.log(`Manifest: ${path.join(out, 'manifest.json')}`)
    console.log('\nPush to a dedicated phone folder, then pull back and verify:')
    console.log(`  adb -s <serial> push "${out}/." /sdcard/DroidwireFixtures/`)
    console.log(`  node scripts/gen-fixtures.mjs --verify <pulled-folder> --out "${out}"`)
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(2)
}
