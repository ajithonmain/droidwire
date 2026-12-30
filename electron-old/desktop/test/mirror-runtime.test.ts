import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readTrustedIdentity } from '../src/main/lib/mirror-runtime.ts'

type Shell = (serial: string, command: string, opts?: { signal?: AbortSignal }) => Promise<string>

interface Call {
  serial: string
  command: string
  signal: AbortSignal | undefined
}

function fakeShell(outputs: Record<string, string>): { shell: Shell; calls: Call[] } {
  const calls: Call[] = []
  const shell: Shell = (serial, command, opts) => {
    calls.push({ serial, command, signal: opts?.signal })
    return Promise.resolve(outputs[command] ?? '')
  }
  return { shell, calls }
}

const MODEL = 'getprop ro.product.model'
const SERIALNO = 'getprop ro.serialno'

interface Deferred {
  promise: Promise<string>
  resolve(v: string): void
  reject(e: Error): void
}

function deferred(): Deferred {
  let resolve!: (v: string) => void
  let reject!: (e: Error) => void
  const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => undefined)
  return { promise, resolve, reject }
}

const tick = (): Promise<void> => new Promise<void>((r) => setImmediate(r))

test('issues exactly model then serialno getprop commands, nothing else, for the given serial', async () => {
  const { shell, calls } = fakeShell({ [MODEL]: 'Pixel 8\n', [SERIALNO]: 'R5CT123ABC\n' })
  await readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell)
  assert.deepEqual(calls.map((c) => c.command), [MODEL, SERIALNO])
  assert.ok(calls.every((c) => c.serial === 'R5CT123ABC'))
})

test('passes the same AbortSignal object in the options of every shell call', async () => {
  const { shell, calls } = fakeShell({ [MODEL]: 'Pixel 8', [SERIALNO]: 'R5CT123ABC' })
  const ac = new AbortController()
  await readTrustedIdentity('R5CT123ABC', [], ac.signal, shell)
  assert.equal(calls.length, 2)
  for (const c of calls) assert.equal(c.signal, ac.signal)
})

test('trims outputs and returns a verified usb identity with a 32-hex key that hides the hardware id', async () => {
  const { shell } = fakeShell({ [MODEL]: '  Pixel 8 \r\n', [SERIALNO]: ' R5CT123ABC \r\n' })
  const id = await readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell)
  assert.equal(id.label, 'Pixel 8')
  assert.equal(id.trust, 'verified')
  assert.equal(id.connection, 'usb')
  assert.match(id.deviceKey ?? '', /^[0-9a-f]{32}$/)
  assert.ok(!JSON.stringify(id).includes('R5CT123ABC'))
})

test('the device key is stable for the same hardware id', async () => {
  const a = await readTrustedIdentity('s1', [], new AbortController().signal, fakeShell({ [MODEL]: 'M', [SERIALNO]: 'R5CT123ABC' }).shell)
  const b = await readTrustedIdentity('s2', [], new AbortController().signal, fakeShell({ [MODEL]: 'M', [SERIALNO]: 'R5CT123ABC' }).shell)
  assert.equal(a.deviceKey, b.deviceKey)
})

for (const serial of ['192.168.1.20:5555', 'phone.local:37123', 'adb-R5CT123ABC-xYz._adb-tls-connect._tcp', 'adb-abc']) {
  test(`serial ${serial} is a wifi connection`, async () => {
    const { shell } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: 'R5CT123ABC' })
    const id = await readTrustedIdentity(serial, [], new AbortController().signal, shell)
    assert.equal(id.connection, 'wifi')
  })
}

for (const serial of ['R5CT123ABC', 'emulator-5554', '0123456789ABCDEF']) {
  test(`serial ${serial} is a usb connection`, async () => {
    const { shell } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: 'R5CT123ABC' })
    const id = await readTrustedIdentity(serial, [], new AbortController().signal, shell)
    assert.equal(id.connection, 'usb')
  })
}

test('empty serialno output is unverified with a null device key', async () => {
  const { shell } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: '  \n' })
  const id = await readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell)
  assert.equal(id.trust, 'unverified')
  assert.equal(id.deviceKey, null)
})

for (const placeholder of ['unknown', '0123456789ABCDEF']) {
  test(`placeholder hardware id ${placeholder} is unverified`, async () => {
    const { shell } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: placeholder })
    const id = await readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell)
    assert.equal(id.trust, 'unverified')
    assert.equal(id.deviceKey, null)
  })
}

test('a hardware id also reported by another phone is unverified, case-insensitively', async () => {
  const { shell } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: 'R5CT123ABC' })
  const id = await readTrustedIdentity('R5CT123ABC', ['other1', 'r5ct123abc'], new AbortController().signal, shell)
  assert.equal(id.trust, 'unverified')
  assert.equal(id.deviceKey, null)
})

test('an unrelated other hardware id leaves the identity verified', async () => {
  const { shell } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: 'R5CT123ABC' })
  const id = await readTrustedIdentity('R5CT123ABC', ['ZZZ999YYY'], new AbortController().signal, shell)
  assert.equal(id.trust, 'verified')
})

test('an already aborted signal rejects without issuing any shell command', async () => {
  const { shell, calls } = fakeShell({ [MODEL]: 'Pixel', [SERIALNO]: 'R5CT123ABC' })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(readTrustedIdentity('R5CT123ABC', [], ac.signal, shell))
  assert.equal(calls.length, 0)
})

test('aborting while the first shell call is pending rejects and never issues the second command', async () => {
  const calls: string[] = []
  const first = deferred()
  const shell: Shell = (_s, command) => {
    calls.push(command)
    return first.promise
  }
  const ac = new AbortController()
  const p = readTrustedIdentity('R5CT123ABC', [], ac.signal, shell)
  const outcome = p.then(() => 'resolved', () => 'rejected')
  await tick()
  assert.deepEqual(calls, [MODEL])
  ac.abort()
  first.resolve('Pixel')
  assert.equal(await outcome, 'rejected')
  assert.deepEqual(calls, [MODEL])
})

test('aborting while the last read is pending rejects instead of returning an identity', async () => {
  const second = deferred()
  const shell: Shell = (_s, command) => (command === MODEL ? Promise.resolve('Pixel') : second.promise)
  const ac = new AbortController()
  const p = readTrustedIdentity('R5CT123ABC', [], ac.signal, shell)
  const outcome = p.then(() => 'resolved', () => 'rejected')
  await tick()
  ac.abort()
  second.resolve('R5CT123ABC')
  assert.equal(await outcome, 'rejected')
})

test('a shell that resolves after abort (ignoring the signal) still yields a rejection', async () => {
  const ac = new AbortController()
  const shell: Shell = (_s, command) => {
    if (command === SERIALNO) ac.abort()
    return Promise.resolve(command === MODEL ? 'Pixel' : 'R5CT123ABC')
  }
  await assert.rejects(readTrustedIdentity('R5CT123ABC', [], ac.signal, shell))
})

test('a rejecting shell propagates as a rejection', async () => {
  const shell: Shell = () => Promise.reject(new Error('device offline'))
  await assert.rejects(readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell), /device offline/)
})

test('a shell that rejects on the second read propagates the rejection', async () => {
  const shell: Shell = (_s, command) => (command === MODEL ? Promise.resolve('Pixel') : Promise.reject(new Error('gone')))
  await assert.rejects(readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell), /gone/)
})

test('the injected shell is the only effect: no real adb is invoked (a throwing shell is what rejects)', async () => {
  let calls = 0
  const shell: Shell = () => { calls++; return Promise.reject(new Error('fake only')) }
  await assert.rejects(readTrustedIdentity('R5CT123ABC', [], new AbortController().signal, shell), /fake only/)
  assert.equal(calls, 1)
})

test('aborting while the first shell call never settles still rejects (does not hang on a shell that ignores the signal)', async () => {
  const shell: Shell = () => new Promise<string>(() => undefined)
  const ac = new AbortController()
  const p = readTrustedIdentity('R5CT123ABC', [], ac.signal, shell)
  const outcome = p.then(() => 'resolved', () => 'rejected')
  await tick()
  ac.abort()
  const winner = await Promise.race([outcome, new Promise<string>((r) => setTimeout(() => r('hung'), 200))])
  assert.equal(winner, 'rejected')
})
