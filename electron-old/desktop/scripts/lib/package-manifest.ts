import { SCRCPY_PIN } from '../../src/main/lib/mirror-pin.ts'

// Pure validation of the build manifest that a packaged Droidwire carries (R01). No file, process or network access:
// it judges recorded facts only. Real-file cross-checks (hashing, codesign, lipo, otool) belong to check-package.mjs.
//
// Two verification stages are kept apart. `upstreamSha256` is the digest verified when the helper was downloaded, before
// anything was staged or signed, and must equal the pin. `bundledSha256` is the file as it sits in the package after
// signing. The scrcpy server is never rewritten (it is not a Mach-O), so its bundled hash must equal the pin; the client
// may differ from its upstream hash only when the manifest says it was signed.

export type FileRole = 'app-adb' | 'scrcpy-client' | 'scrcpy-server' | 'notice'
export type MachArch = 'arm64' | 'x86_64' | 'universal'
export interface SignatureInfo { kind: 'none' | 'adhoc' | 'developer-id'; hardenedRuntime?: boolean }
export interface ManifestFile {
  path: string
  role: FileRole
  size: number
  /** Hash of the file as it sits in the package (after signing). */
  bundledSha256: string
  /** Hash verified at download/extract time, before signing. Null only for the app's own adb and for notices. */
  upstreamSha256: string | null
  macho: { arch: MachArch; minos: string } | null
  signature: SignatureInfo
}
export interface Provenance {
  appVersion: string
  gitCommit: string
  gitDirty: boolean
  builtAt: string
  arch: 'arm64'
  minMacOS: string
  toolchain: { node: string; electronBuilder: string }
}
export interface PackageManifest {
  schemaVersion: 1
  provenance: Provenance
  scrcpy: { version: string }
  files: ManifestFile[]
}
export interface PackagingExpectations {
  minMacOSFloor: string
  arch: 'arm64'
  scrcpy: { version: string; clientSha256: string; serverSha256: string }
  helperDir: string
  appAdbPath: string
  requiredNotices: string[]
  requireClean: boolean
  requireSigned: 'none' | 'any' | 'developer-id'
}
export type ManifestErrorCode =
  | 'schema' | 'provenance' | 'version' | 'path-unsafe' | 'path-duplicate' | 'file-unexpected' | 'file-missing'
  | 'adb-unexpected' | 'hash-format' | 'hash-pin-mismatch' | 'hash-rewritten-unsigned' | 'arch' | 'min-os' | 'signature'
export interface ManifestError { code: ManifestErrorCode; path?: string; message: string }
export interface ManifestValidation { ok: boolean; errors: ManifestError[] }

const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_PATH_TOTAL = 255
const MAX_SEGMENT = 100
const HEX64 = /^[0-9a-f]{64}$/
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/
const MINOS = /^\d+\.\d+(\.\d+)?$/
const ROLES: readonly string[] = ['app-adb', 'scrcpy-client', 'scrcpy-server', 'notice']
const ARCHS: readonly string[] = ['arm64', 'x86_64', 'universal']
const SIGNATURES: readonly string[] = ['none', 'adhoc', 'developer-id']

export function defaultExpectations(overrides: Partial<PackagingExpectations> = {}): PackagingExpectations {
  return {
    minMacOSFloor: '12.0',
    arch: 'arm64',
    scrcpy: { version: SCRCPY_PIN.version, clientSha256: SCRCPY_PIN.clientSha256, serverSha256: SCRCPY_PIN.serverSha256 },
    helperDir: 'scrcpy',
    appAdbPath: 'adb',
    requiredNotices: ['THIRD-PARTY-LICENSES.txt', 'SCRCPY-NOTICES.txt'],
    requireClean: false,
    requireSigned: 'none',
    ...overrides,
  }
}

/** A relative, normalized, ASCII-only POSIX path that cannot leave the Resources directory. */
export function isSafeBundlePath(p: unknown): boolean {
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_TOTAL) return false
  // Printable ASCII only: rejects NUL and control characters, non-ASCII lookalikes, and percent-encoding.
  if (!/^[\x20-\x7e]+$/.test(p) || p.includes('\\') || p.includes('%')) return false
  if (p.startsWith('/') || p.endsWith('/') || /^[A-Za-z]:/.test(p)) return false
  for (const seg of p.split('/')) {
    if (seg.length === 0 || seg.length > MAX_SEGMENT) return false
    if (/^\.+$/.test(seg)) return false
    if (seg.startsWith('~')) return false
  }
  return true
}

type Rec = Record<string, unknown>

function isPlainObject(v: unknown): v is Rec {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  // Manifests come from JSON.parse, which always yields ordinary objects; null-prototype objects are rejected.
  return Object.getPrototypeOf(v) === Object.prototype
}

/** Reads an own data property without ever invoking a getter. Accessors count as absent. */
function own(obj: Rec, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key)
  return d && 'value' in d ? d.value : undefined
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

export function validatePackageManifest(raw: unknown, expected: PackagingExpectations): ManifestValidation {
  const errors: ManifestError[] = []
  const add = (code: ManifestErrorCode, message: string, path?: string): void => {
    errors.push(path === undefined ? { code, message } : { code, message, path })
  }
  try {
    validate(raw, expected, add)
  } catch {
    add('schema', 'manifest could not be inspected')
  }
  return { ok: errors.length === 0, errors }
}

export function validateManifestText(text: string, expected: PackagingExpectations): ManifestValidation {
  if (typeof text !== 'string') return { ok: false, errors: [{ code: 'schema', message: 'manifest text is not a string' }] }
  if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
    return { ok: false, errors: [{ code: 'schema', message: 'manifest text is too large' }] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, errors: [{ code: 'schema', message: 'manifest text is not valid JSON' }] }
  }
  return validatePackageManifest(parsed, expected)
}

type Add = (code: ManifestErrorCode, message: string, path?: string) => void

/** True when obj has exactly the allowed own keys; otherwise reports one schema error. */
function strictKeys(obj: Rec, allowed: readonly string[], what: string, add: Add): boolean {
  const keys = Reflect.ownKeys(obj)
  const extra = keys.filter(k => typeof k !== 'string' || !allowed.includes(k))
  const missing = allowed.filter(k => !keys.includes(k))
  if (extra.length > 0 || missing.length > 0) {
    add('schema', `${what} has unexpected or missing keys`)
    return false
  }
  return true
}

function plain(v: unknown, what: string, add: Add): Rec | null {
  if (!isPlainObject(v)) {
    add('schema', `${what} must be an object`)
    return null
  }
  return v
}

function validate(raw: unknown, exp: PackagingExpectations, add: Add): void {
  const top = plain(raw, 'manifest', add)
  if (!top) return
  strictKeys(top, ['schemaVersion', 'provenance', 'scrcpy', 'files'], 'manifest', add)
  if (own(top, 'schemaVersion') !== 1) add('schema', 'schemaVersion must be 1')

  validateProvenance(own(top, 'provenance'), exp, add)

  const scrcpy = plain(own(top, 'scrcpy'), 'scrcpy', add)
  if (scrcpy) {
    strictKeys(scrcpy, ['version'], 'scrcpy', add)
    const version = own(scrcpy, 'version')
    if (typeof version !== 'string') add('schema', 'scrcpy.version must be a string')
    else if (version !== exp.scrcpy.version) add('version', `scrcpy version ${version} is not the expected ${exp.scrcpy.version}`)
  }

  const files = own(top, 'files')
  if (!Array.isArray(files) || files.length === 0) {
    add('schema', 'files must be a non-empty array')
    return
  }
  validateFiles(files, exp, add)
}

function validateProvenance(raw: unknown, exp: PackagingExpectations, add: Add): void {
  const p = plain(raw, 'provenance', add)
  if (!p) return
  strictKeys(p, ['appVersion', 'gitCommit', 'gitDirty', 'builtAt', 'arch', 'minMacOS', 'toolchain'], 'provenance', add)
  const str = (key: string): string | null => {
    const v = own(p, key)
    if (typeof v === 'string') return v
    add('schema', `provenance.${key} must be a string`)
    return null
  }
  const appVersion = str('appVersion')
  if (appVersion !== null && !SEMVER.test(appVersion)) add('provenance', 'appVersion is not a semantic version')
  const commit = str('gitCommit')
  if (commit !== null && !/^[0-9a-f]{40}$/.test(commit)) add('provenance', 'gitCommit must be a full lowercase 40-hex commit')
  const builtAt = str('builtAt')
  if (builtAt !== null) {
    const time = new Date(builtAt)
    if (Number.isNaN(time.getTime()) || time.toISOString() !== builtAt) add('provenance', 'builtAt must be a canonical UTC ISO timestamp')
  }
  const arch = str('arch')
  if (arch !== null && arch !== 'arm64') add('arch', 'provenance arch must be arm64')
  const minMac = str('minMacOS')
  if (minMac !== null && minMac !== exp.minMacOSFloor) add('provenance', 'minMacOS does not equal the supported floor')
  const dirty = own(p, 'gitDirty')
  if (typeof dirty !== 'boolean') add('schema', 'provenance.gitDirty must be a boolean')
  else if (dirty && exp.requireClean) add('provenance', 'the build came from a dirty working tree')

  const tool = plain(own(p, 'toolchain'), 'provenance.toolchain', add)
  if (tool) {
    strictKeys(tool, ['node', 'electronBuilder'], 'provenance.toolchain', add)
    for (const key of ['node', 'electronBuilder']) {
      const v = own(tool, key)
      // eslint-disable-next-line no-control-regex
      if (typeof v !== 'string' || v.length === 0 || v.length > 64 || /[\u0000-\u001f\u007f]/.test(v)) {
        add('provenance', `toolchain.${key} must be a short plain string`)
      }
    }
  }
}

interface Entry {
  path: string
  role: FileRole
  size: number
  bundledSha256: string
  upstreamSha256: string | null
  macho: { arch: MachArch; minos: string } | null
  signature: SignatureInfo
}

/** Parses one file entry. Returns null (after reporting schema errors) when it is malformed. */
function parseEntry(raw: unknown, index: number, add: Add): Entry | null {
  const what = `files[${index}]`
  const f = plain(raw, what, add)
  if (!f) return null
  let ok = strictKeys(f, ['path', 'role', 'size', 'bundledSha256', 'upstreamSha256', 'macho', 'signature'], what, add)
  const path = own(f, 'path')
  const role = own(f, 'role')
  const size = own(f, 'size')
  const bundled = own(f, 'bundledSha256')
  const upstream = own(f, 'upstreamSha256')
  if (typeof path !== 'string') { add('schema', `${what}.path must be a string`); ok = false }
  if (typeof role !== 'string' || !ROLES.includes(role)) { add('schema', `${what}.role is not a known role`); ok = false }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) { add('schema', `${what}.size must be a non-negative safe integer`); ok = false }
  if (typeof bundled !== 'string') { add('schema', `${what}.bundledSha256 must be a string`); ok = false }
  if (upstream !== null && typeof upstream !== 'string') { add('schema', `${what}.upstreamSha256 must be a string or null`); ok = false }

  let macho: Entry['macho'] = null
  const rawMacho = own(f, 'macho')
  if (rawMacho !== null) {
    const m = plain(rawMacho, `${what}.macho`, add)
    if (!m) ok = false
    else {
      if (!strictKeys(m, ['arch', 'minos'], `${what}.macho`, add)) ok = false
      const arch = own(m, 'arch')
      const minos = own(m, 'minos')
      if (typeof arch !== 'string' || !ARCHS.includes(arch)) { add('schema', `${what}.macho.arch is not a known architecture`); ok = false }
      if (typeof minos !== 'string' || !MINOS.test(minos)) { add('schema', `${what}.macho.minos is not a version`); ok = false }
      if (ok) macho = { arch: arch as MachArch, minos: minos as string }
    }
  }

  const sig = plain(own(f, 'signature'), `${what}.signature`, add)
  let signature: SignatureInfo = { kind: 'none' }
  if (!sig) ok = false
  else {
    const hasHardened = Object.prototype.hasOwnProperty.call(sig, 'hardenedRuntime')
    if (!strictKeys(sig, hasHardened ? ['kind', 'hardenedRuntime'] : ['kind'], `${what}.signature`, add)) ok = false
    const kind = own(sig, 'kind')
    if (typeof kind !== 'string' || !SIGNATURES.includes(kind)) { add('schema', `${what}.signature.kind is not known`); ok = false }
    const hardened = own(sig, 'hardenedRuntime')
    if (hasHardened && typeof hardened !== 'boolean') { add('schema', `${what}.signature.hardenedRuntime must be a boolean`); ok = false }
    if (ok) signature = hasHardened ? { kind: kind as SignatureInfo['kind'], hardenedRuntime: hardened as boolean } : { kind: kind as SignatureInfo['kind'] }
  }
  if (!ok) return null
  return { path: path as string, role: role as FileRole, size: size as number, bundledSha256: bundled as string, upstreamSha256: upstream as string | null, macho, signature }
}

function validateFiles(files: unknown[], exp: PackagingExpectations, add: Add): void {
  const clientPath = `${exp.helperDir}/scrcpy`
  const serverPath = `${exp.helperDir}/scrcpy-server`
  const allowed = new Map<string, FileRole>([
    [clientPath, 'scrcpy-client'],
    [serverPath, 'scrcpy-server'],
    [exp.appAdbPath, 'app-adb'],
  ])
  for (const n of exp.requiredNotices) allowed.set(n, 'notice')
  // A required file counts as present when an entry names its path with the right role, even if that entry is
  // otherwise malformed, so one defect is reported once instead of cascading into "missing".
  const present = new Set<string>()
  const seen = new Set<string>()

  for (let i = 0; i < files.length; i++) {
    if (!(i in files)) {
      add('schema', `files[${i}] is missing`)
      continue
    }
    const entry = parseEntry(files[i], i, add)
    const rawEntry = isPlainObject(files[i]) ? (files[i] as Rec) : null
    const rawPath = rawEntry ? own(rawEntry, 'path') : undefined
    const rawRole = rawEntry ? own(rawEntry, 'role') : undefined
    if (typeof rawPath === 'string' && allowed.get(rawPath) === rawRole) present.add(rawPath)
    if (!entry) continue

    if (!isSafeBundlePath(entry.path)) {
      add('path-unsafe', 'path is not a safe relative bundle path', entry.path)
      continue
    }
    const lower = entry.path.toLowerCase()
    if (seen.has(lower)) add('path-duplicate', 'path appears more than once (case-insensitively)', entry.path)
    seen.add(lower)

    const base = lower.slice(lower.lastIndexOf('/') + 1)
    const isAdbName = base === 'adb' || base === 'adb.exe'
    if ((isAdbName && entry.path !== exp.appAdbPath) || (entry.role === 'app-adb' && entry.path !== exp.appAdbPath)) {
      add('adb-unexpected', 'only the app\'s own adb may be bundled', entry.path)
      continue
    }
    if (allowed.get(entry.path) !== entry.role) {
      add('file-unexpected', 'file is not part of the expected package contents', entry.path)
      continue
    }
    checkEntry(entry, exp, add)
  }

  for (const [path, role] of allowed) {
    if (!present.has(path)) add('file-missing', `required ${role} is missing`, path)
  }
}

function checkEntry(e: Entry, exp: PackagingExpectations, add: Add): void {
  const hashOk = (value: string | null): boolean => value === null || HEX64.test(value)
  if (!HEX64.test(e.bundledSha256) || !hashOk(e.upstreamSha256)) {
    add('hash-format', 'hashes must be 64 lowercase hex characters', e.path)
  }
  const isMachO = e.role === 'scrcpy-client' || e.role === 'app-adb'

  if (e.role === 'app-adb' || e.role === 'notice') {
    if (e.upstreamSha256 !== null) add('schema', 'upstreamSha256 must be null for this role', e.path)
  } else if (HEX64.test(e.bundledSha256) && hashOk(e.upstreamSha256)) {
    const pin = e.role === 'scrcpy-client' ? exp.scrcpy.clientSha256 : exp.scrcpy.serverSha256
    if (e.upstreamSha256 !== pin) add('hash-pin-mismatch', 'upstream hash does not equal the pinned hash', e.path)
    else if (e.role === 'scrcpy-server' && e.bundledSha256 !== pin) {
      add('hash-pin-mismatch', 'the server is never rewritten, so its bundled hash must equal the pin', e.path)
    } else if (e.role === 'scrcpy-client' && e.bundledSha256 !== e.upstreamSha256 && e.signature.kind === 'none') {
      add('hash-rewritten-unsigned', 'the client hash changed but the manifest records no signature', e.path)
    }
  }

  if (isMachO) {
    if (!e.macho) {
      add('schema', 'a Mach-O file must record its architecture and minimum macOS', e.path)
    } else {
      if (e.macho.arch !== exp.arch) add('arch', `architecture ${e.macho.arch} is not ${exp.arch}`, e.path)
      if (cmpVersion(e.macho.minos, exp.minMacOSFloor) > 0) add('min-os', `minimum macOS ${e.macho.minos} exceeds ${exp.minMacOSFloor}`, e.path)
    }
    if (exp.requireSigned === 'any' && e.signature.kind === 'none') add('signature', 'the file must be signed', e.path)
    if (exp.requireSigned === 'developer-id' && (e.signature.kind !== 'developer-id' || e.signature.hardenedRuntime !== true)) {
      add('signature', 'the file needs a Developer ID signature with hardened runtime', e.path)
    }
  } else {
    if (e.macho !== null) add('schema', 'only Mach-O files record architecture and minimum macOS', e.path)
    if (e.signature.kind !== 'none') add('signature', 'this file is never signed individually', e.path)
  }
}
