import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Hardware-test fixture generator. Content is synthetic and deterministic
// (AES-CTR keystream from a fixed seed), so a file's hash is reproducible and
// no personal data is ever involved. Everything is written under one dedicated
// folder whose name must start with "droidwire-fixtures"; the generator will
// not write or delete anywhere else. Fixtures are generated on demand and are
// git-ignored, never committed.

export const FIXTURE_DIR_PREFIX = 'droidwire-fixtures'
export const MB = 1024 * 1024

export type FixtureSet = 'large300' | 'large2g' | 'small' | 'names' | 'longpath'
export const ALL_SETS: readonly FixtureSet[] = ['large300', 'large2g', 'small', 'names', 'longpath']

export interface FixtureOptions {
  dir: string
  sets: readonly FixtureSet[]
  /** Number of small files. Default 2000. */
  smallCount?: number
  /** Override large-file sizes (tests only). */
  largeBytes?: { large300?: number; large2g?: number }
}

export interface ManifestItem { path: string; bytes: number; sha256: string }
export interface Manifest { format: 1; generatedAt: string; sets: FixtureSet[]; items: ManifestItem[] }

export function defaultFixtureDir(): string {
  return path.join(os.tmpdir(), FIXTURE_DIR_PREFIX)
}

export function assertFixtureDir(dir: string): string {
  const resolved = path.resolve(dir)
  if (!path.basename(resolved).startsWith(FIXTURE_DIR_PREFIX)) {
    throw new Error(`Refusing to use ${resolved}: the folder name must start with "${FIXTURE_DIR_PREFIX}" so this tool can only touch its own files`)
  }
  if (resolved === path.parse(resolved).root || resolved === os.homedir()) throw new Error('Refusing to use a root or home folder')
  return resolved
}

/** Deterministic byte stream for (seed). */
function keystream(seed: string): crypto.Cipheriv {
  const key = crypto.createHash('sha256').update(`droidwire-fixture:${seed}`).digest()
  return crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16))
}

const CHUNK = 4 * MB

/** Write `bytes` of deterministic data; returns the sha256 of what was written. */
export function writeSyntheticFile(file: string, bytes: number, seed: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const fd = fs.openSync(file, 'w')
  const hash = crypto.createHash('sha256')
  const ks = keystream(seed)
  const zeros = Buffer.alloc(Math.min(CHUNK, Math.max(bytes, 1)))
  try {
    let left = bytes
    while (left > 0) {
      const n = Math.min(left, zeros.length)
      const block = ks.update(zeros.subarray(0, n))
      hash.update(block)
      fs.writeSync(fd, block)
      left -= n
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

export function sha256File(file: string): string {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.alloc(CHUNK)
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      hash.update(buf.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

/** Awkward but legal names. Each must also be legal on Android (ext4/f2fs: any byte but / and NUL, 255 bytes max). */
export const HOSTILE_NAMES: readonly string[] = [
  'plain.txt',
  'with space.txt',
  '  leading and trailing  .txt',
  'café ñandú.txt',
  '日本語のファイル.txt',
  'العربية.txt',
  'emoji 📷 photo 😀.jpg',
  "it's a \"quoted\" name.txt",
  'dollar $HOME and `backtick` and $(cmd).txt',
  'semi;colon & amp | pipe > redirect.txt',
  'star * question ? bracket [1].txt',
  '-dash-leading.txt',
  '.hidden-file',
  'tab\there.txt',
  `${'long-name-'.repeat(24)}.txt`.slice(0, 250),
]

export function longPathParts(): string[] {
  // 4 components of 200 chars: ~800 chars of directory, under macOS PATH_MAX (1024) with room for a file name
  return [1, 2, 3, 4].map(i => `${i}-${'d'.repeat(198)}`)
}

export function generateFixtures(opts: FixtureOptions): Manifest {
  const dir = assertFixtureDir(opts.dir)
  const sets = [...new Set(opts.sets)]
  const largeBytes = { large300: 300 * MB, large2g: 2048 * MB, ...opts.largeBytes }
  const smallCount = opts.smallCount ?? 2000

  const plan: Array<{ rel: string; bytes: number }> = []
  if (sets.includes('large300')) plan.push({ rel: 'large/fixture-300MB.bin', bytes: largeBytes.large300 })
  if (sets.includes('large2g')) plan.push({ rel: 'large/fixture-2GB.bin', bytes: largeBytes.large2g })
  if (sets.includes('small')) {
    for (let i = 0; i < smallCount; i++) {
      plan.push({ rel: path.join('small', `d${String(i % 40).padStart(2, '0')}`, `f${String(i).padStart(5, '0')}.dat`), bytes: 1 + ((i * 2654435761) % 4096) })
    }
  }
  if (sets.includes('names')) HOSTILE_NAMES.forEach((n, i) => plan.push({ rel: path.join('names', n), bytes: 100 + i }))
  if (sets.includes('longpath')) plan.push({ rel: path.join('longpath', ...longPathParts(), 'deep-file.bin'), bytes: 4096 })

  const needed = plan.reduce((s, p) => s + p.bytes, 0)
  fs.mkdirSync(dir, { recursive: true })
  const st = fs.statfsSync(dir)
  const free = Number(st.bavail) * Number(st.bsize)
  if (free < needed * 1.1 + 64 * MB) {
    throw new Error(`Not enough free space for the fixtures: need ${(needed / MB).toFixed(0)} MB plus headroom, have ${(free / MB).toFixed(0)} MB`)
  }

  const items: ManifestItem[] = plan.map(p => {
    const full = path.join(dir, p.rel)
    const sha256 = writeSyntheticFile(full, p.bytes, p.rel)
    return { path: p.rel.split(path.sep).join('/'), bytes: p.bytes, sha256 }
  })
  const manifest: Manifest = { format: 1, generatedAt: new Date().toISOString(), sets, items }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

export interface VerifyResult { ok: number; missing: string[]; mismatched: string[]; extra: string[] }

/** Compare a folder (the fixtures, or a pulled copy of them) with a manifest. */
export function verifyAgainstManifest(dir: string, manifest: Manifest): VerifyResult {
  const result: VerifyResult = { ok: 0, missing: [], mismatched: [], extra: [] }
  const known = new Set(manifest.items.map(i => i.path))
  for (const item of manifest.items) {
    const full = path.join(dir, ...item.path.split('/'))
    if (!fs.existsSync(full)) { result.missing.push(item.path); continue }
    if (fs.statSync(full).size !== item.bytes || sha256File(full) !== item.sha256) result.mismatched.push(item.path)
    else result.ok++
  }
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(d, e.name), r)
      else if (r !== 'manifest.json' && !known.has(r)) result.extra.push(r)
    }
  }
  walk(dir, '')
  return result
}

export function removeFixtures(dir: string): void {
  fs.rmSync(assertFixtureDir(dir), { recursive: true, force: true })
}
