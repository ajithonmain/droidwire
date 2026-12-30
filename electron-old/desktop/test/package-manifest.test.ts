import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { SCRCPY_PIN } from '../src/main/lib/mirror-pin.ts'

// Tests for the not-yet-written scripts/lib/package-manifest.ts. Imported dynamically so each test fails on its own
// while the module is absent.

type Mod = typeof import('../scripts/lib/package-manifest.ts')
async function load(): Promise<Mod> {
  return await import('../scripts/lib/package-manifest.ts')
}

type Json = Record<string, any>
type Obj = Record<string, any>

const H1 = 'a'.repeat(64)
const H2 = 'b'.repeat(64)
const H3 = 'c'.repeat(64)

function baseline(opts: { signed?: 'adhoc' | 'developer-id' | 'none' } = {}): Json {
  const kind = opts.signed ?? 'adhoc'
  const sig = (k: string): Json => (k === 'developer-id' ? { kind: k, hardenedRuntime: true } : { kind: k })
  const clientBundled = kind === 'none' ? SCRCPY_PIN.clientSha256 : H1
  return {
    schemaVersion: 1,
    provenance: {
      appVersion: '1.5.0',
      gitCommit: '0123456789abcdef0123456789abcdef01234567',
      gitDirty: false,
      builtAt: '2026-10-26T12:00:00.000Z',
      arch: 'arm64',
      minMacOS: '12.0',
      toolchain: { node: '22.1.0', electronBuilder: '25.0.0' },
    },
    scrcpy: { version: SCRCPY_PIN.version },
    files: [
      {
        path: 'scrcpy/scrcpy',
        role: 'scrcpy-client',
        size: 1000,
        bundledSha256: clientBundled,
        upstreamSha256: SCRCPY_PIN.clientSha256,
        macho: { arch: 'arm64', minos: '12.0' },
        signature: sig(kind),
      },
      {
        path: 'scrcpy/scrcpy-server',
        role: 'scrcpy-server',
        size: 2000,
        bundledSha256: SCRCPY_PIN.serverSha256,
        upstreamSha256: SCRCPY_PIN.serverSha256,
        macho: null,
        signature: { kind: 'none' },
      },
      {
        path: 'adb',
        role: 'app-adb',
        size: 3000,
        bundledSha256: H2,
        upstreamSha256: null,
        macho: { arch: 'arm64', minos: '11.0' },
        signature: sig(kind),
      },
      {
        path: 'THIRD-PARTY-LICENSES.txt',
        role: 'notice',
        size: 10,
        bundledSha256: H3,
        upstreamSha256: null,
        macho: null,
        signature: { kind: 'none' },
      },
      {
        path: 'SCRCPY-NOTICES.txt',
        role: 'notice',
        size: 11,
        bundledSha256: H3,
        upstreamSha256: null,
        macho: null,
        signature: { kind: 'none' },
      },
    ],
  }
}

function mutated(fn: (m: Json) => void, opts?: Parameters<typeof baseline>[0]): Json {
  const m = baseline(opts)
  fn(m)
  return m
}
const file = (m: Json, role: string): Json => (m.files as Json[]).find((f) => f.role === role) as Json
const client = (m: Json): Json => file(m, 'scrcpy-client')
const server = (m: Json): Json => file(m, 'scrcpy-server')
const adbFile = (m: Json): Json => file(m, 'app-adb')
const notice = (m: Json): Json => file(m, 'notice')

async function codes(raw: unknown, overrides?: Obj): Promise<string[]> {
  const mod = await load()
  const r = mod.validatePackageManifest(raw, mod.defaultExpectations(overrides))
  assert.equal(r.ok, r.errors.length === 0)
  return r.errors.map((e) => e.code)
}
async function assertOnly(raw: unknown, code: string, overrides?: Obj): Promise<void> {
  const c = await codes(raw, overrides)
  assert.ok(c.includes(code), `expected ${code}, got ${JSON.stringify(c)}`)
  assert.deepEqual([...new Set(c)], [code], `unexpected extra codes: ${JSON.stringify(c)}`)
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o as Obj)) deepFreeze(v)
    Object.freeze(o)
  }
  return o
}

describe('defaultExpectations', () => {
  test('defaults', async () => {
    const mod = await load()
    assert.deepEqual(mod.defaultExpectations(), {
      minMacOSFloor: '12.0',
      arch: 'arm64',
      scrcpy: { version: SCRCPY_PIN.version, clientSha256: SCRCPY_PIN.clientSha256, serverSha256: SCRCPY_PIN.serverSha256 },
      helperDir: 'scrcpy',
      appAdbPath: 'adb',
      requiredNotices: ['THIRD-PARTY-LICENSES.txt', 'SCRCPY-NOTICES.txt'],
      requireClean: false,
      requireSigned: 'none',
    })
  })
  test('overrides shallow-merge', async () => {
    const mod = await load()
    const e = mod.defaultExpectations({ requireClean: true, helperDir: 'h' })
    assert.equal(e.requireClean, true)
    assert.equal(e.helperDir, 'h')
    assert.equal(e.appAdbPath, 'adb')
  })
})

describe('baseline validity', () => {
  test('adhoc baseline valid', async () => {
    assert.deepEqual(await codes(baseline()), [])
  })
  test('developer-id baseline valid under requireSigned developer-id', async () => {
    assert.deepEqual(await codes(baseline({ signed: 'developer-id' }), { requireSigned: 'developer-id' }), [])
  })
  test('unsigned baseline valid (client bundled === upstream)', async () => {
    assert.deepEqual(await codes(baseline({ signed: 'none' })), [])
  })
  test('adhoc baseline valid under requireSigned any', async () => {
    assert.deepEqual(await codes(baseline(), { requireSigned: 'any' }), [])
  })
  test('client with different bundled hash and signed is valid', async () => {
    assert.deepEqual(await codes(mutated((m) => { client(m).bundledSha256 = H3 })), [])
  })
  test('ok flag true and errors empty', async () => {
    const mod = await load()
    const r = mod.validatePackageManifest(baseline(), mod.defaultExpectations())
    assert.equal(r.ok, true)
    assert.deepEqual(r.errors, [])
  })
})

describe('schema', () => {
  test('wrong schemaVersion', async () => {
    await assertOnly(mutated((m) => { m.schemaVersion = 2 }), 'schema')
  })
  test('missing top-level key', async () => {
    assert.ok((await codes(mutated((m) => { delete m.scrcpy }))).includes('schema'))
  })
  test('unknown top-level key', async () => {
    await assertOnly(mutated((m) => { m.extra = 1 }), 'schema')
  })
  test('unknown provenance key', async () => {
    await assertOnly(mutated((m) => { m.provenance.extra = 1 }), 'schema')
  })
  test('unknown toolchain key', async () => {
    await assertOnly(mutated((m) => { m.provenance.toolchain.extra = 1 }), 'schema')
  })
  test('unknown scrcpy key', async () => {
    await assertOnly(mutated((m) => { m.scrcpy.extra = 1 }), 'schema')
  })
  test('unknown file entry key', async () => {
    await assertOnly(mutated((m) => { client(m).extra = 1 }), 'schema')
  })
  test('unknown signature key', async () => {
    await assertOnly(mutated((m) => { client(m).signature.extra = 1 }), 'schema')
  })
  test('missing file-entry key', async () => {
    assert.ok((await codes(mutated((m) => { delete notice(m).size }))).includes('schema'))
  })
  test('constructor key counts as unknown', async () => {
    const m = baseline()
    const bad = JSON.parse('{"constructor": 1}')
    Object.assign(m, bad)
    assert.ok((await codes(m)).includes('schema'))
  })
  test('own __proto__ key counts as unknown', async () => {
    const m = JSON.parse(JSON.stringify(baseline()).replace('{"schemaVersion"', '{"__proto__":{"x":1},"schemaVersion"'))
    assert.ok(Object.keys(m).includes('__proto__'))
    assert.ok((await codes(m)).includes('schema'))
  })
  test('own __proto__ key in file entry', async () => {
    const m = baseline()
    m.files[0] = JSON.parse(JSON.stringify(m.files[0]).replace('{"path"', '{"__proto__":{"a":1},"path"'))
    assert.ok((await codes(m)).includes('schema'))
  })
  test('files not an array', async () => {
    assert.ok((await codes(mutated((m) => { m.files = {} }))).includes('schema'))
  })
  test('files empty', async () => {
    assert.ok((await codes(mutated((m) => { m.files = [] }))).includes('schema'))
  })
  test('file entry not an object', async () => {
    assert.ok((await codes(mutated((m) => { m.files.push('x') }))).includes('schema'))
  })
  test('gitDirty wrong type', async () => {
    assert.ok((await codes(mutated((m) => { m.provenance.gitDirty = 'no' }))).includes('schema'))
  })
  test('scrcpy.version wrong type', async () => {
    assert.ok((await codes(mutated((m) => { m.scrcpy.version = 5 }))).includes('schema'))
  })
  for (const bad of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '10', null]) {
    test(`size ${String(bad)} rejected`, async () => {
      assert.ok((await codes(mutated((m) => { notice(m).size = bad }))).includes('schema'))
    })
  }
  test('size 0 accepted', async () => {
    assert.deepEqual(await codes(mutated((m) => { notice(m).size = 0 })), [])
  })
  test('role not in enum', async () => {
    assert.ok((await codes(mutated((m) => { notice(m).role = 'bogus' }))).includes('schema'))
  })
  test('macho bad arch enum', async () => {
    assert.ok((await codes(mutated((m) => { client(m).macho.arch = 'ppc' }))).includes('schema'))
  })
  for (const bad of ['12', '12.', 'a.b', '12.0.0.1', '', 12, '12.0-beta']) {
    test(`macho minos ${JSON.stringify(bad)} rejected`, async () => {
      assert.ok((await codes(mutated((m) => { client(m).macho.minos = bad }))).includes('schema'))
    })
  }
  test('macho extra key', async () => {
    assert.ok((await codes(mutated((m) => { client(m).macho.extra = 1 }))).includes('schema'))
  })
  test('macho undefined/missing for client is not accepted', async () => {
    assert.ok((await codes(mutated((m) => { client(m).macho = null }))).length > 0)
  })
  test('signature kind bad', async () => {
    assert.ok((await codes(mutated((m) => { client(m).signature.kind = 'weird' }))).includes('schema'))
  })
  test('hardenedRuntime wrong type', async () => {
    assert.ok((await codes(mutated((m) => { client(m).signature = { kind: 'developer-id', hardenedRuntime: 'yes' } }))).includes('schema'))
  })
  test('upstream non-null on app-adb => schema', async () => {
    assert.ok((await codes(mutated((m) => { adbFile(m).upstreamSha256 = H1 }))).includes('schema'))
  })
  test('upstream non-null on notice => schema', async () => {
    assert.ok((await codes(mutated((m) => { notice(m).upstreamSha256 = H1 }))).includes('schema'))
  })
  test('macho non-null on server => schema', async () => {
    assert.ok((await codes(mutated((m) => { server(m).macho = { arch: 'arm64', minos: '12.0' } }))).includes('schema'))
  })
  test('macho non-null on notice => schema', async () => {
    assert.ok((await codes(mutated((m) => { notice(m).macho = { arch: 'arm64', minos: '12.0' } }))).includes('schema'))
  })
})

describe('provenance', () => {
  for (const bad of ['1.5', 'v1.5.0', '1.5.0.1', '', '1.5.0-', '1.5.0 beta', '1.5.0+x']) {
    test(`appVersion ${JSON.stringify(bad)}`, async () => {
      await assertOnly(mutated((m) => { m.provenance.appVersion = bad }), 'provenance')
    })
  }
  for (const good of ['1.5.0', '0.0.1', '1.5.0-beta.1', '10.20.30-rc-1']) {
    test(`appVersion ${good} ok`, async () => {
      assert.deepEqual(await codes(mutated((m) => { m.provenance.appVersion = good })), [])
    })
  }
  for (const bad of ['0123', 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), '0123456789ABCDEF0123456789abcdef01234567']) {
    test(`gitCommit ${bad.slice(0, 12)}...`, async () => {
      await assertOnly(mutated((m) => { m.provenance.gitCommit = bad }), 'provenance')
    })
  }
  for (const bad of ['2026-10-26', '2026-10-26T12:00:00Z', '2026-10-26T12:00:00.000+00:00', 'garbage', '2026-02-30T12:00:00.000Z', '']) {
    test(`builtAt ${JSON.stringify(bad)}`, async () => {
      await assertOnly(mutated((m) => { m.provenance.builtAt = bad }), 'provenance')
    })
  }
  test('arch not arm64 => arch', async () => {
    await assertOnly(mutated((m) => { m.provenance.arch = 'x86_64' }), 'arch')
  })
  test('minMacOS differs from floor', async () => {
    await assertOnly(mutated((m) => { m.provenance.minMacOS = '13.0' }), 'provenance')
  })
  test('minMacOS compared to overridden floor', async () => {
    await assertOnly(baseline(), 'provenance', { minMacOSFloor: '13.0' })
  })
  test('gitDirty true allowed when not requireClean', async () => {
    assert.deepEqual(await codes(mutated((m) => { m.provenance.gitDirty = true })), [])
  })
  test('gitDirty true with requireClean', async () => {
    await assertOnly(mutated((m) => { m.provenance.gitDirty = true }), 'provenance', { requireClean: true })
  })
  test('gitDirty false with requireClean ok', async () => {
    assert.deepEqual(await codes(baseline(), { requireClean: true }), [])
  })
  for (const key of ['node', 'electronBuilder']) {
    for (const [label, bad] of [['empty', ''], ['too long', 'x'.repeat(65)], ['control char', 'a\nb'], ['nul', 'a\u0000b']] as const) {
      test(`toolchain.${key} ${label}`, async () => {
        await assertOnly(mutated((m) => { m.provenance.toolchain[key] = bad }), 'provenance')
      })
    }
    test(`toolchain.${key} 64 chars ok`, async () => {
      assert.deepEqual(await codes(mutated((m) => { m.provenance.toolchain[key] = 'x'.repeat(64) })), [])
    })
  }
})

describe('version', () => {
  test('scrcpy version mismatch', async () => {
    await assertOnly(mutated((m) => { m.scrcpy.version = '9.9.9' }), 'version')
  })
  test('expected override', async () => {
    await assertOnly(baseline(), 'version', { scrcpy: { version: '6.0.0', clientSha256: SCRCPY_PIN.clientSha256, serverSha256: SCRCPY_PIN.serverSha256 } })
  })
})

describe('isSafeBundlePath', () => {
  const unsafe: unknown[] = [
    '../x', 'a/../b', '/abs', 'a//b', './a', 'a/./b', 'a\\b', 'a/b/', '', 'C:/x', 'c:x', 'a\u0000b', 'a\nb', 'a\tb', 'é', 'a/é',
    'a%2e%2e/b', 'a%20b', '~/x', 'a/~/x', '~', '...', 'a/....', '.', '..', 'a/..', 'a/.', 'x'.repeat(256), 'a/' + 'x'.repeat(101),
    'x'.repeat(101), '\uff0e\uff0e/x', 'a\u2215b', 'a\x7fb', null, undefined, 5, {}, [], ['a'],
  ]
  for (const p of unsafe) {
    test(`unsafe ${JSON.stringify(p)?.slice(0, 40)}`, async () => {
      const mod = await load()
      assert.equal(mod.isSafeBundlePath(p), false)
    })
  }
  const safe = ['scrcpy/scrcpy', 'a-b_c.d/e', 'adb', 'THIRD-PARTY-LICENSES.txt', 'x'.repeat(100), 'a/' + 'x'.repeat(100), '.hidden', 'a/.b', 'a.b']
  for (const p of safe) {
    test(`safe ${p.slice(0, 40)}`, async () => {
      const mod = await load()
      assert.equal(mod.isSafeBundlePath(p), true)
    })
  }
  test('255 total chars allowed, 256 not', async () => {
    const mod = await load()
    const seg = 'x'.repeat(100)
    const ok = [seg, seg, 'x'.repeat(53)].join('/') // 100+1+100+1+53 = 255
    assert.equal(ok.length, 255)
    assert.equal(mod.isSafeBundlePath(ok), true)
    assert.equal(mod.isSafeBundlePath(ok + 'x'), false)
  })
  test('file with unsafe path => path-unsafe only (no file-unexpected)', async () => {
    const m = mutated((x) => { x.files.push({ ...notice(x), path: '../evil' }) })
    await assertOnly(m, 'path-unsafe')
    const mod = await load()
    const r = mod.validatePackageManifest(m, mod.defaultExpectations())
    assert.equal(r.errors.filter((e) => e.code === 'path-unsafe').length, 1)
  })
  test('unsafe path replacing a required file also reports file-missing', async () => {
    const c = await codes(mutated((m) => { notice(m).path = 'a\\b' }))
    assert.ok(c.includes('path-unsafe'))
    assert.ok(c.includes('file-missing'))
    assert.ok(!c.includes('file-unexpected'))
  })
})

describe('path-duplicate', () => {
  test('exact duplicate', async () => {
    const m = mutated((x) => { x.files.push(JSON.parse(JSON.stringify(notice(x)))) })
    const c = await codes(m)
    assert.equal(c.filter((x) => x === 'path-duplicate').length, 1)
  })
  test('case-only duplicate', async () => {
    const m = mutated((x) => { x.files.push({ ...JSON.parse(JSON.stringify(server(x))), path: 'SCRCPY/Scrcpy-Server' }) })
    const c = await codes(m)
    assert.equal(c.filter((x) => x === 'path-duplicate').length, 1)
  })
  test('three colliding entries => two errors', async () => {
    const m = mutated((x) => {
      x.files.push({ ...JSON.parse(JSON.stringify(notice(x))), path: 'third-party-licenses.txt' })
      x.files.push({ ...JSON.parse(JSON.stringify(notice(x))), path: 'Third-Party-Licenses.txt' })
    })
    const mod = await load()
    const r = mod.validatePackageManifest(m, mod.defaultExpectations())
    assert.equal(r.errors.filter((e) => e.code === 'path-duplicate').length, 2)
  })
  test('duplicate error carries a path', async () => {
    const m = mutated((x) => { x.files.push(JSON.parse(JSON.stringify(notice(x)))) })
    const mod = await load()
    const r = mod.validatePackageManifest(m, mod.defaultExpectations())
    const d = r.errors.find((e) => e.code === 'path-duplicate')
    assert.ok(d && typeof d.path === 'string')
  })
})

describe('allowed files', () => {
  test('unexpected extra file', async () => {
    await assertOnly(mutated((m) => { m.files.push({ ...JSON.parse(JSON.stringify(notice(m))), path: 'extra.txt' }) }), 'file-unexpected')
  })
  test('wrong role on allowed path', async () => {
    const c = await codes(mutated((m) => { notice(m).role = 'scrcpy-server' }))
    assert.ok(c.includes('file-unexpected'))
  })
  test('client path with notice role', async () => {
    const c = await codes(mutated((m) => { client(m).role = 'notice' }))
    assert.ok(c.includes('file-unexpected'))
  })
  test('helperDir override changes allowed paths', async () => {
    const m = mutated((x) => { client(x).path = 'h/scrcpy'; server(x).path = 'h/scrcpy-server' })
    assert.deepEqual(await codes(m, { helperDir: 'h' }), [])
    assert.ok((await codes(m)).includes('file-missing'))
  })
  test('file-unexpected carries path', async () => {
    const mod = await load()
    const m = mutated((x) => { x.files.push({ ...JSON.parse(JSON.stringify(notice(x))), path: 'extra.txt' }) })
    const r = mod.validatePackageManifest(m, mod.defaultExpectations())
    assert.equal(r.errors.find((e) => e.code === 'file-unexpected')?.path, 'extra.txt')
  })
})

describe('adb-unexpected', () => {
  for (const p of ['scrcpy/adb', 'Adb', 'ADB', 'x/adb.exe', 'scrcpy/ADB.EXE', 'adb.exe', 'deep/dir/Adb']) {
    test(`stray adb ${p}`, async () => {
      const m = mutated((x) => { x.files.push({ ...JSON.parse(JSON.stringify(adbFile(x))), path: p, role: 'notice', macho: null, bundledSha256: H3, signature: { kind: 'none' } }) })
      const mod = await load()
      const r = mod.validatePackageManifest(m, mod.defaultExpectations())
      const own = r.errors.filter((e) => e.path === p)
      assert.ok(own.some((e) => e.code === 'adb-unexpected'), JSON.stringify(r.errors))
      assert.ok(!own.some((e) => e.code === 'file-unexpected'), JSON.stringify(r.errors))
    })
  }
  test('upstream tarball adb with app-adb role at wrong path', async () => {
    const m = mutated((x) => { adbFile(x).path = 'scrcpy/adb' })
    const c = await codes(m)
    assert.ok(c.includes('adb-unexpected'))
    assert.ok(!c.includes('file-unexpected'))
    assert.ok(c.includes('file-missing'))
  })
  test('app-adb role at another non-adb path => adb-unexpected only for it', async () => {
    const m = mutated((x) => { adbFile(x).path = 'tools/platform' })
    const c = await codes(m)
    assert.ok(c.includes('adb-unexpected'))
    assert.ok(!c.includes('file-unexpected'))
  })
  test('appAdbPath override respected', async () => {
    const m = mutated((x) => { adbFile(x).path = 'bin/adb' })
    assert.deepEqual(await codes(m, { appAdbPath: 'bin/adb' }), [])
  })
  test('adb at configured path is fine', async () => {
    assert.deepEqual(await codes(baseline()), [])
  })
})

describe('file-missing', () => {
  const cases: Array<[string, (m: Json) => void, string]> = [
    ['client', (m) => { m.files = m.files.filter((f: Json) => f.role !== 'scrcpy-client') }, 'scrcpy/scrcpy'],
    ['server', (m) => { m.files = m.files.filter((f: Json) => f.role !== 'scrcpy-server') }, 'scrcpy/scrcpy-server'],
    ['app-adb', (m) => { m.files = m.files.filter((f: Json) => f.role !== 'app-adb') }, 'adb'],
    ['notice 1', (m) => { m.files = m.files.filter((f: Json) => f.path !== 'THIRD-PARTY-LICENSES.txt') }, 'THIRD-PARTY-LICENSES.txt'],
    ['notice 2', (m) => { m.files = m.files.filter((f: Json) => f.path !== 'SCRCPY-NOTICES.txt') }, 'SCRCPY-NOTICES.txt'],
  ]
  for (const [name, fn, p] of cases) {
    test(`missing ${name}`, async () => {
      const mod = await load()
      const r = mod.validatePackageManifest(mutated(fn), mod.defaultExpectations())
      assert.deepEqual(r.errors.map((e) => e.code), ['file-missing'])
      assert.equal(r.errors[0].path, p)
    })
  }
  test('only unrelated file present => one file-missing per required file', async () => {
    const m = mutated((x) => { x.files = [notice(x)]; x.files[0].path = 'THIRD-PARTY-LICENSES.txt' })
    const mod = await load()
    const r = mod.validatePackageManifest(m, mod.defaultExpectations())
    assert.equal(r.errors.filter((e) => e.code === 'file-missing').length, 4)
  })
  test('requiredNotices override', async () => {
    await assertOnly(baseline(), 'file-missing', { requiredNotices: ['THIRD-PARTY-LICENSES.txt', 'SCRCPY-NOTICES.txt', 'MORE.txt'] })
  })
})

describe('hashes', () => {
  test('uppercase bundled hash', async () => {
    await assertOnly(mutated((m) => { notice(m).bundledSha256 = 'A'.repeat(64) }), 'hash-format')
  })
  test('short bundled hash', async () => {
    await assertOnly(mutated((m) => { notice(m).bundledSha256 = 'a'.repeat(63) }), 'hash-format')
  })
  test('non-hex bundled hash', async () => {
    await assertOnly(mutated((m) => { adbFile(m).bundledSha256 = 'g'.repeat(64) }), 'hash-format')
  })
  test('uppercase upstream hash on client', async () => {
    const c = await codes(mutated((m) => { client(m).upstreamSha256 = SCRCPY_PIN.clientSha256.toUpperCase() }))
    assert.ok(c.includes('hash-format'))
  })
  test('client upstream differs from pin', async () => {
    await assertOnly(mutated((m) => { client(m).upstreamSha256 = H3 }), 'hash-pin-mismatch')
  })
  test('server upstream differs from pin', async () => {
    await assertOnly(mutated((m) => { server(m).upstreamSha256 = H3 }), 'hash-pin-mismatch')
  })
  test('server bundled differs from pin', async () => {
    await assertOnly(mutated((m) => { server(m).bundledSha256 = H3 }), 'hash-pin-mismatch')
  })
  test('null upstream on client', async () => {
    await assertOnly(mutated((m) => { client(m).upstreamSha256 = null }), 'hash-pin-mismatch')
  })
  test('null upstream on server', async () => {
    await assertOnly(mutated((m) => { server(m).upstreamSha256 = null }), 'hash-pin-mismatch')
  })
  test('expected pins overridden', async () => {
    const c = await codes(baseline(), { scrcpy: { version: SCRCPY_PIN.version, clientSha256: H3, serverSha256: SCRCPY_PIN.serverSha256 } })
    assert.deepEqual([...new Set(c)], ['hash-pin-mismatch'])
  })
  test('unsigned client with rewritten hash', async () => {
    await assertOnly(mutated((m) => { client(m).bundledSha256 = H1 }, { signed: 'none' }), 'hash-rewritten-unsigned')
  })
  test('signed client may differ (adhoc)', async () => {
    assert.deepEqual(await codes(mutated((m) => { client(m).bundledSha256 = H1 })), [])
  })
  test('signed client may differ (developer-id)', async () => {
    assert.deepEqual(await codes(mutated((m) => { client(m).bundledSha256 = H1 }, { signed: 'developer-id' })), [])
  })
  test('signed client may equal upstream', async () => {
    assert.deepEqual(await codes(mutated((m) => { client(m).bundledSha256 = SCRCPY_PIN.clientSha256 })), [])
  })
  test('validator never requires client bundled to equal the pin', async () => {
    assert.deepEqual(await codes(mutated((m) => { client(m).bundledSha256 = H2 }), undefined), [])
  })
  test('app-adb bundled hash unconstrained beyond format', async () => {
    assert.deepEqual(await codes(mutated((m) => { adbFile(m).bundledSha256 = H1 })), [])
  })
})

describe('mach-o', () => {
  for (const arch of ['x86_64', 'universal']) {
    test(`client ${arch}`, async () => {
      await assertOnly(mutated((m) => { client(m).macho.arch = arch }), 'arch')
    })
    test(`app-adb ${arch}`, async () => {
      await assertOnly(mutated((m) => { adbFile(m).macho.arch = arch }), 'arch')
    })
  }
  for (const [minos, ok] of [['12.0', true], ['11.0', true], ['12.1', false], ['13.0', false], ['12.0.1', false], ['9.9', true], ['10.14', true], ['12.0.0', true], ['11.99', true], ['100.0', false]] as const) {
    test(`client minos ${minos} ${ok ? 'ok' : 'bad'}`, async () => {
      const c = await codes(mutated((m) => { client(m).macho.minos = minos }))
      assert.deepEqual(c, ok ? [] : ['min-os'])
    })
    test(`app-adb minos ${minos} ${ok ? 'ok' : 'bad'}`, async () => {
      const c = await codes(mutated((m) => { adbFile(m).macho.minos = minos }))
      assert.deepEqual(c, ok ? [] : ['min-os'])
    })
  }
  test('min-os uses overridden floor', async () => {
    const m = mutated((x) => { x.provenance.minMacOS = '13.0'; client(x).macho.minos = '13.0'; adbFile(x).macho.minos = '12.5' })
    assert.deepEqual(await codes(m, { minMacOSFloor: '13.0' }), [])
  })
  test('client macho null', async () => {
    const c = await codes(mutated((m) => { client(m).macho = null }))
    assert.ok(c.length > 0)
  })
  test('app-adb macho null', async () => {
    const c = await codes(mutated((m) => { adbFile(m).macho = null }))
    assert.ok(c.length > 0)
  })
})

describe('signature', () => {
  test('server must be unsigned', async () => {
    await assertOnly(mutated((m) => { server(m).signature = { kind: 'adhoc' } }), 'signature')
  })
  test('notice must be unsigned', async () => {
    await assertOnly(mutated((m) => { notice(m).signature = { kind: 'developer-id', hardenedRuntime: true } }), 'signature')
  })
  test('requireSigned none accepts any kind', async () => {
    for (const k of ['none', 'adhoc', 'developer-id']) {
      const m = mutated((x) => {
        client(x).signature = { kind: k }
        adbFile(x).signature = { kind: k }
        client(x).bundledSha256 = SCRCPY_PIN.clientSha256
      })
      assert.deepEqual(await codes(m, { requireSigned: 'none' }), [], k)
    }
  })
  test('any: client unsigned rejected', async () => {
    const c = await codes(baseline({ signed: 'none' }), { requireSigned: 'any' })
    assert.deepEqual(c.sort(), ['signature', 'signature'])
  })
  test('any: only adb unsigned', async () => {
    const mod = await load()
    const m = mutated((x) => { adbFile(x).signature = { kind: 'none' } })
    const r = mod.validatePackageManifest(m, mod.defaultExpectations({ requireSigned: 'any' }))
    assert.deepEqual(r.errors.map((e) => e.code), ['signature'])
    assert.equal(r.errors[0].path, 'adb')
  })
  test('any: developer-id accepted', async () => {
    assert.deepEqual(await codes(baseline({ signed: 'developer-id' }), { requireSigned: 'any' }), [])
  })
  test('developer-id required: adhoc rejected', async () => {
    const c = await codes(baseline(), { requireSigned: 'developer-id' })
    assert.deepEqual(c, ['signature', 'signature'])
  })
  test('developer-id required: missing hardenedRuntime', async () => {
    const m = mutated((x) => { client(x).signature = { kind: 'developer-id' } }, { signed: 'developer-id' })
    assert.deepEqual(await codes(m, { requireSigned: 'developer-id' }), ['signature'])
  })
  test('developer-id required: hardenedRuntime false', async () => {
    const m = mutated((x) => { adbFile(x).signature = { kind: 'developer-id', hardenedRuntime: false } }, { signed: 'developer-id' })
    assert.deepEqual(await codes(m, { requireSigned: 'developer-id' }), ['signature'])
  })
})

describe('error collection and purity', () => {
  test('all errors collected at once', async () => {
    const m = mutated((x) => {
      x.scrcpy.version = '0.0.0'
      x.provenance.appVersion = 'bad'
      x.provenance.arch = 'x86_64'
      client(x).macho.arch = 'x86_64'
      client(x).macho.minos = '13.0'
      server(x).signature = { kind: 'adhoc' }
      server(x).upstreamSha256 = H3
      x.files = x.files.filter((f: Json) => f.role !== 'app-adb')
      x.files.push({ ...JSON.parse(JSON.stringify(notice(x))), path: '../x' })
    })
    const c = new Set(await codes(m))
    for (const want of ['version', 'provenance', 'arch', 'min-os', 'signature', 'hash-pin-mismatch', 'file-missing', 'path-unsafe']) {
      assert.ok(c.has(want), `missing ${want} in ${JSON.stringify([...c])}`)
    }
  })
  test('two errors of the same code on different files both reported', async () => {
    const mod = await load()
    const m = mutated((x) => { client(x).macho.minos = '13.0'; adbFile(x).macho.minos = '14.0' })
    const r = mod.validatePackageManifest(m, mod.defaultExpectations())
    assert.deepEqual(r.errors.map((e) => e.code), ['min-os', 'min-os'])
    assert.deepEqual(r.errors.map((e) => e.path).sort(), ['adb', 'scrcpy/scrcpy'])
  })
  test('errors have non-empty messages', async () => {
    const mod = await load()
    const r = mod.validatePackageManifest(mutated((x) => { x.scrcpy.version = '0' }), mod.defaultExpectations())
    assert.ok(r.errors.length > 0)
    for (const e of r.errors) assert.ok(typeof e.message === 'string' && e.message.length > 0)
  })
  test('input not mutated (deep-frozen)', async () => {
    const mod = await load()
    const frozen = deepFreeze(baseline())
    const snap = JSON.stringify(frozen)
    assert.deepEqual(mod.validatePackageManifest(frozen, mod.defaultExpectations()).errors, [])
    const bad = deepFreeze(mutated((x) => { x.files.push('x'); x.provenance.arch = 'z'; client(x).macho.minos = '99.0' }))
    const snapBad = JSON.stringify(bad)
    mod.validatePackageManifest(bad, mod.defaultExpectations({ requireSigned: 'developer-id' }))
    assert.equal(JSON.stringify(frozen), snap)
    assert.equal(JSON.stringify(bad), snapBad)
  })
  test('expectations not mutated', async () => {
    const mod = await load()
    const exp = deepFreeze(mod.defaultExpectations())
    const snap = JSON.stringify(exp)
    mod.validatePackageManifest(baseline(), exp)
    assert.equal(JSON.stringify(exp), snap)
  })
  test('deterministic', async () => {
    const mod = await load()
    const m = mutated((x) => { x.scrcpy.version = '0' })
    assert.deepEqual(mod.validatePackageManifest(m, mod.defaultExpectations()), mod.validatePackageManifest(m, mod.defaultExpectations()))
  })
})

describe('hostile input never throws', () => {
  const hostile: Array<[string, () => unknown]> = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['array', () => []],
    ['array of manifest', () => [baseline()]],
    ['string', () => 'x'],
    ['number', () => 5],
    ['boolean', () => true],
    ['function', () => () => 1],
    ['empty object', () => ({})],
    ['null-proto with fields', () => Object.assign(Object.create(null), baseline())],
    ['null-proto nested', () => { const m = baseline(); m.provenance = Object.assign(Object.create(null), m.provenance); return m }],
    ['__proto__ object', () => JSON.parse('{"__proto__": {"schemaVersion": 1}}')],
    ['__proto__ nested files', () => JSON.parse('{"schemaVersion":1,"files":[{"__proto__":{"path":"x"}}],"provenance":{"__proto__":{}},"scrcpy":{"__proto__":{}}}')],
    ['files with null entries', () => mutated((m) => { m.files = [null, undefined, 5, [], 'x'] })],
    ['provenance null', () => mutated((m) => { m.provenance = null })],
    ['toolchain array', () => mutated((m) => { m.provenance.toolchain = [] })],
    ['scrcpy string', () => mutated((m) => { m.scrcpy = 'x' })],
    ['macho string', () => mutated((m) => { client(m).macho = 'x' })],
    ['signature null', () => mutated((m) => { client(m).signature = null })],
    ['path object', () => mutated((m) => { notice(m).path = {} })],
    ['sparse files', () => mutated((m) => { m.files = new Array(3) })],
    ['huge size', () => mutated((m) => { notice(m).size = 1e308 })],
    ['symbol', () => Symbol('x')],
    ['bigint', () => 10n],
  ]
  for (const [name, make] of hostile) {
    test(name, async () => {
      const mod = await load()
      const r = mod.validatePackageManifest(make(), mod.defaultExpectations())
      assert.equal(r.ok, false)
      assert.ok(r.errors.length > 0)
      assert.equal(r.ok, r.errors.length === 0)
      assert.ok(r.errors.some((e) => e.code === 'schema') || name === 'path object' || name === 'macho string')
    })
  }
  test('throwing getter on input does not escape', async () => {
    const mod = await load()
    const m = baseline()
    Object.defineProperty(m, 'files', { enumerable: true, get() { throw new Error('boom') } })
    let r: { ok: boolean } | undefined
    assert.doesNotThrow(() => { r = mod.validatePackageManifest(m, mod.defaultExpectations()) })
    assert.equal(r?.ok, false)
  })
  test('isSafeBundlePath never throws on hostile values', async () => {
    const mod = await load()
    for (const v of [Symbol('x'), 10n, () => 1, Object.create(null), new Date(), NaN]) {
      assert.equal(mod.isSafeBundlePath(v), false)
    }
  })
})

describe('validateManifestText', () => {
  test('valid JSON text', async () => {
    const mod = await load()
    const r = mod.validateManifestText(JSON.stringify(baseline()), mod.defaultExpectations())
    assert.deepEqual(r, { ok: true, errors: [] })
  })
  test('pretty-printed valid JSON', async () => {
    const mod = await load()
    assert.equal(mod.validateManifestText(JSON.stringify(baseline(), null, 2), mod.defaultExpectations()).ok, true)
  })
  for (const bad of ['', '{', 'not json', '{"a":1,}', 'undefined', "{'a':1}"]) {
    test(`invalid JSON ${JSON.stringify(bad)}`, async () => {
      const mod = await load()
      const r = mod.validateManifestText(bad, mod.defaultExpectations())
      assert.equal(r.ok, false)
      assert.deepEqual(r.errors.map((e) => e.code), ['schema'])
    })
  }
  for (const [label, v] of [['null', null], ['number', 5], ['undefined', undefined], ['object', {}], ['array', []], ['Buffer', Buffer.from('{}')]] as const) {
    test(`non-string ${label}`, async () => {
      const mod = await load()
      const r = mod.validateManifestText(v as unknown as string, mod.defaultExpectations())
      assert.equal(r.ok, false)
      assert.deepEqual(r.errors.map((e) => e.code), ['schema'])
    })
  }
  test('oversize (> 1 MiB) rejected even when valid JSON', async () => {
    const mod = await load()
    const m = baseline()
    m.provenance.toolchain.node = 'x'
    const text = JSON.stringify(m) + ' '.repeat(1024 * 1024)
    assert.ok(text.length > 1024 * 1024)
    const r = mod.validateManifestText(text, mod.defaultExpectations())
    assert.equal(r.ok, false)
    assert.deepEqual(r.errors.map((e) => e.code), ['schema'])
  })
  test('exactly 1 MiB of valid JSON is not rejected for size', async () => {
    const mod = await load()
    const base = JSON.stringify(baseline())
    const text = base + ' '.repeat(1024 * 1024 - base.length)
    assert.equal(text.length, 1024 * 1024)
    assert.equal(mod.validateManifestText(text, mod.defaultExpectations()).ok, true)
  })
  test('valid JSON with semantic error reports that error', async () => {
    const mod = await load()
    const r = mod.validateManifestText(JSON.stringify(mutated((m) => { m.scrcpy.version = '0' })), mod.defaultExpectations())
    assert.deepEqual(r.errors.map((e) => e.code), ['version'])
  })
  test('text with __proto__ key', async () => {
    const mod = await load()
    const text = JSON.stringify(baseline()).replace('{"schemaVersion"', '{"__proto__":{"polluted":1},"schemaVersion"')
    const r = mod.validateManifestText(text, mod.defaultExpectations())
    assert.equal(r.ok, false)
    assert.ok(r.errors.some((e) => e.code === 'schema'))
    assert.equal(({} as Obj).polluted, undefined)
  })
  test('JSON null / array / scalar texts', async () => {
    const mod = await load()
    for (const t of ['null', '[]', '5', '"x"', 'true']) {
      const r = mod.validateManifestText(t, mod.defaultExpectations())
      assert.deepEqual(r.errors.map((e) => e.code), ['schema'], t)
    }
  })
})
