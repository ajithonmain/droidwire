import { test } from 'node:test'
import assert from 'node:assert/strict'
import { launchPhoneApp, sendPhoneAction } from '../src/main/lib/phone-actions.ts'

const ctx = { transport: 'adb', serial: 'PHONE_A' }

test('phone controls require an explicit ADB device and reject arbitrary shell input', async () => {
  const calls: string[] = []
  const shell = async (serial: string, command: string) => { calls.push(`${serial}:${command}`); return '' }
  for (const invalid of ['playPause; reboot', '__proto__', 'constructor', null, 85]) {
    await assert.rejects(sendPhoneAction(invalid, ctx, shell), /Unsupported/)
  }
  await assert.rejects(sendPhoneAction('home', undefined, shell), /Select/)
  await assert.rejects(sendPhoneAction('home', { transport: 'mtp', serial: 'PHONE_A' }, shell), /Select/)
  assert.equal(calls.length, 0)
  await sendPhoneAction('playPause', ctx, shell)
  assert.deepEqual(calls, ['PHONE_A:input keyevent 85'])
})

test('app launch stays bound to the requested phone and resolves a launcher first', async () => {
  const calls: [string, string][] = []
  // EDITED: the flow now begins with `am get-current-user`, so there are three calls (user, resolve, start).
  await launchPhoneApp('com.example.app', ctx, async (serial, command) => {
    calls.push([serial, command])
    if (calls.length === 1) return '0\n'
    return calls.length === 2 ? 'priority=0\ncom.example.app/.MainActivity\n' : 'Status: ok\n'
  })
  assert.equal(calls.length, 3)
  assert.ok(calls.every(([serial]) => serial === 'PHONE_A'))
  assert.match(calls[2][1], /-n 'com.example.app\/\.MainActivity'$/)
})

test('nonlaunchable apps and hostile resolver output cannot launch another package or shell command', async () => {
  for (const output of ['No activity found', 'com.other.app/.Main', 'com.example.app/.Main;reboot']) {
    // EDITED: first call is get-current-user (must return an integer), second is resolve-activity; no third call.
    let calls = 0
    await assert.rejects(launchPhoneApp('com.example.app', ctx, async () => { calls++; return calls === 1 ? '0' : output }), /no accessible launcher/)
    assert.equal(calls, 2)
  }
  for (const pkg of ['com.example;reboot', '-x', '', null]) {
    await assert.rejects(launchPhoneApp(pkg, ctx, async () => { assert.fail('must not invoke adb') }), /Invalid/)
  }
})

test('am errors are reported even when adb exits successfully', async () => {
  for (const output of ['Error: Activity not started', 'java.lang.SecurityException', 'Status: timeout']) {
    let calls = 0
    // EDITED: call 1 is get-current-user, call 2 is resolve-activity, call 3 is am start.
    await assert.rejects(launchPhoneApp('com.example.app', ctx, async () => {
      calls++
      return calls === 1 ? '0' : calls === 2 ? 'com.example.app/.Main' : output
    }), /could not open/)
  }
})

// ---------------------------------------------------------------------------------------------
// New specification tests (A1-A7)
// ---------------------------------------------------------------------------------------------

type Shell = (serial: string, command: string) => Promise<string>

const KEYCODES: Record<string, number> = {
  playPause: 85, next: 87, previous: 88, volumeUp: 24, volumeDown: 25, mute: 164,
  home: 3, back: 4, overview: 187, wake: 224, sleep: 223,
}

function recorder(handler: (n: number, serial: string, command: string) => string | Promise<string>): { shell: Shell; calls: [string, string][] } {
  const calls: [string, string][] = []
  const shell: Shell = async (serial, command) => {
    calls.push([serial, command])
    return handler(calls.length, serial, command)
  }
  return { shell, calls }
}

/** user output, resolve output, start output, in call order. */
function launchRec(userOut: string, resolveOut: string, startOut: string): ReturnType<typeof recorder> {
  return recorder((n) => (n === 1 ? userOut : n === 2 ? resolveOut : startOut))
}

async function rejectionMessage(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  assert.fail('expected a rejection')
}

function assertSafe(message: string, forbidden: string[]): void {
  assert.ok(message.length > 0, 'message must not be empty')
  for (const f of forbidden) if (f) assert.ok(!message.includes(f), `message leaks ${JSON.stringify(f)}: ${message}`)
}

const COMPONENT_LINE = 'com.example.app/.Main'
const OK_START = 'Starting: Intent { act=android.intent.action.MAIN cmp=com.example.app/.Main }\nStatus: ok\nLaunchState: COLD\nActivity: com.example.app/.Main\nTotalTime: 300\nWaitTime: 305\nComplete'

// ---- A1 validation ----

test('A1 sendPhoneAction rejects every invalid action with zero shell calls and no leak', async () => {
  const { shell, calls } = recorder(() => '')
  const invalid: unknown[] = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', null, undefined, 85, [], ['home'], {}, { toString: () => 'home' }, 'playPause; reboot', 'home\n', '', 'HOME', ' home']
  for (const a of invalid) {
    const msg = await rejectionMessage(sendPhoneAction(a, ctx, shell))
    assertSafe(msg, ['PHONE_A', 'reboot'])
  }
  assert.equal(calls.length, 0)
})

test('A1 sendPhoneAction rejects every invalid context with zero shell calls and no leak', async () => {
  const { shell, calls } = recorder(() => '')
  const invalid: unknown[] = [
    undefined, null, 'x', 5, [], {}, { transport: 'mtp', serial: 'A' }, { transport: 'adb', serial: '' },
    { transport: 'adb' }, { transport: 'adb', serial: 5 }, { transport: 'adb', serial: 'AB\u0000CD' },
    { transport: 'adb', serial: 'S'.repeat(257) }, { transport: 'ADB', serial: 'A' },
  ]
  for (const c of invalid) {
    const msg = await rejectionMessage(sendPhoneAction('home', c, shell))
    assertSafe(msg, ['AB\u0000CD', 'S'.repeat(257)])
  }
  assert.equal(calls.length, 0)
})

test('A1 sendPhoneAction accepts a 256 character serial', async () => {
  const serial = 'S'.repeat(256)
  const { shell, calls } = recorder(() => '')
  await sendPhoneAction('home', { transport: 'adb', serial }, shell)
  assert.deepEqual(calls, [[serial, 'input keyevent 3']])
})

test('A1 launchPhoneApp rejects every invalid package with zero shell calls and no leak', async () => {
  const { shell, calls } = recorder(() => '0')
  const invalid: unknown[] = [
    '', 'a', '.a.b', 'a..b', 'a.b.', '1a.b', 'a.1b', 'com.example.app; reboot', "com.example.app'",
    'com.example.app\n', 'com.exa mple.app', 'x'.repeat(300), 123, null, undefined, {}, ['com.example.app'],
    'com.example.app\u0000', 'com.exam-ple.app', '_a.b', 'a._b',
  ]
  for (const p of invalid) {
    const msg = await rejectionMessage(launchPhoneApp(p, ctx, shell))
    // Short inputs like 'a' are substrings of any English message, so only check inputs long enough to be meaningful.
    assertSafe(msg, typeof p === 'string' && p.length >= 8 ? [p] : [])
    assertSafe(msg, ['PHONE_A'])
  }
  assert.equal(calls.length, 0)
})

test('A1 launchPhoneApp accepts valid dotted package names (boundary lengths included)', async () => {
  const long = 'a.' + 'b'.repeat(253) // 255 chars
  assert.equal(long.length, 255)
  for (const pkg of ['com.example.app', 'a.b', 'com.Example_1.app2', 'a.b_c', long]) {
    const { shell } = launchRec('0', `${pkg}/.Main`, 'Status: ok')
    await launchPhoneApp(pkg, ctx, shell)
  }
  const tooLong = 'a.' + 'b'.repeat(254)
  const { shell, calls } = recorder(() => '0')
  await assert.rejects(launchPhoneApp(tooLong, ctx, shell))
  assert.equal(calls.length, 0)
})

test('A1 launchPhoneApp rejects invalid contexts with zero shell calls and no leak', async () => {
  const { shell, calls } = recorder(() => '0')
  for (const c of [undefined, null, 'x', { transport: 'mtp', serial: 'A' }, { transport: 'adb', serial: '' }, { transport: 'adb', serial: 'A\u0000B' }]) {
    const msg = await rejectionMessage(launchPhoneApp('com.example.app', c, shell))
    assertSafe(msg, ['com.example.app'])
  }
  assert.equal(calls.length, 0)
})

// ---- A2 keyevent ----

test('A2 every action issues exactly `input keyevent <code>` on the selected serial', async () => {
  for (const [action, code] of Object.entries(KEYCODES)) {
    const { shell, calls } = recorder(() => '')
    await sendPhoneAction(action, ctx, shell)
    assert.deepEqual(calls, [['PHONE_A', `input keyevent ${code}`]], action)
  }
})

test('A2 benign keyevent output resolves to undefined (resolving means Android ACKNOWLEDGED the command, not that playback or foreground changed)', async () => {
  for (const out of ['', '\n', '   ']) {
    const { shell } = recorder(() => out)
    const value: unknown = await sendPhoneAction('playPause', ctx, shell)
    assert.equal(value, undefined)
  }
})

test('A2 keyevent failure output rejects with a user-safe message even though the adb exit status was 0', async () => {
  const outputs = [
    'java.lang.SecurityException: Injecting input events requires the caller to have the INJECT_EVENTS permission.',
    'Exception occurred while executing',
    'Error: Unknown option',
    "cmd: Can't find service: input",
    'Permission Denial: not allowed to send',
    'input: not found',
    'Usage: input [<source>] <command> [<arg>...]',
  ]
  for (const out of outputs) {
    const { shell } = recorder(() => out)
    const msg = await rejectionMessage(sendPhoneAction('home', ctx, shell))
    assertSafe(msg, [out, 'SecurityException', 'INJECT_EVENTS', 'PHONE_A', 'input keyevent', 'Usage:'])
  }
})

test('A2 a shell (adb) rejection propagates as a rejection', async () => {
  const shell: Shell = async () => { throw new Error('adb: device offline') }
  await assert.rejects(sendPhoneAction('home', ctx, shell))
})

// ---- A3 launch command sequence ----

for (const user of ['0', '10']) {
  test(`A3 launch issues get-current-user, resolve-activity and am start in order with the same user ${user}`, async () => {
    const { shell, calls } = launchRec(`${user}\n`, 'priority=0\ncom.example.app/.Main\n', OK_START)
    await launchPhoneApp('com.example.app', ctx, shell)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls.map((c) => c[0]), ['PHONE_A', 'PHONE_A', 'PHONE_A'])
    assert.equal(calls[0][1], 'am get-current-user')
    assert.equal(
      calls[1][1],
      `cmd package resolve-activity --brief --user ${user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER 'com.example.app'`,
    )
    assert.equal(
      calls[2][1],
      `am start -W --user ${user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n 'com.example.app/.Main'`,
    )
  })
}

test('A3 surrounding whitespace around the user id is allowed and 99999 is the upper bound', async () => {
  for (const [out, n] of [['  7 \n', '7'], ['\t12\r\n', '12'], ['99999', '99999'], ['00', '00']] as const) {
    const { shell, calls } = launchRec(out, COMPONENT_LINE, 'Status: ok')
    if (out === '00') {
      // Leading zeros are ambiguous in the spec ("decimal integer 0..99999"); only assert it never throws a shell injection shape.
      await launchPhoneApp('com.example.app', ctx, shell).catch(() => undefined)
      continue
    }
    await launchPhoneApp('com.example.app', ctx, shell)
    assert.match(calls[1][1], new RegExp(`--user ${n} `))
    assert.match(calls[2][1], new RegExp(`--user ${n} `))
  }
})

test('A3 an undeterminable active user rejects after exactly one call and never falls back to user 0', async () => {
  const bad = ['', 'abc', '-1', '1 2', '123456', 'Error: Could not get current user', 'java.lang.SecurityException', '0\nextra', '1.5', '+3', '0x10', '1;reboot']
  for (const out of bad) {
    const { shell, calls } = launchRec(out, COMPONENT_LINE, OK_START)
    const msg = await rejectionMessage(launchPhoneApp('com.example.app', ctx, shell))
    assert.match(msg, /active Android user/i)
    assertSafe(msg, [out.trim(), 'com.example.app', 'PHONE_A'])
    assert.equal(calls.length, 1, `output ${JSON.stringify(out)}`)
    assert.ok(!calls.some((c) => c[1].includes('--user 0')), 'no silent fallback to user 0')
  }
})

test('A3 a get-current-user shell rejection propagates with no further calls', async () => {
  const { shell, calls } = recorder(() => { throw new Error('adb: closed') })
  await assert.rejects(launchPhoneApp('com.example.app', ctx, shell))
  assert.equal(calls.length, 1)
})

// ---- A4 component selection ----

test('A4 the first usable line wins and non-usable lines (header, other package, diagnostics) are ignored', async () => {
  const resolve = [
    'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true',
    'com.example.application/.Main',
    'com.other/.Main',
    'android/com.android.internal.app.ResolverActivity',
    'com.example.app/.First',
    'com.example.app/.Second',
  ].join('\n')
  const { shell, calls } = launchRec('0', resolve, 'Status: ok')
  await launchPhoneApp('com.example.app', ctx, shell)
  assert.equal(calls.length, 3)
  assert.match(calls[2][1], /-n 'com\.example\.app\/\.First'$/)
})

test('A4 accepted class forms', async () => {
  for (const cls of ['.MainActivity', 'com.example.app.Main', 'com.example.app.Outer$Inner', 'Main', '_X', '$Y']) {
    const { shell, calls } = launchRec('0', `com.example.app/${cls}`, 'Status: ok')
    await launchPhoneApp('com.example.app', ctx, shell)
    assert.ok(calls[2][1].endsWith(`-n 'com.example.app/${cls}'`), cls)
  }
})

test('A4 rejected class forms and package mismatches yield no-launcher with no am start call', async () => {
  const unusable = [
    '', 'No activity found', 'com.other/.Main', 'com.example.application/.Main', 'COM.EXAMPLE.APP/.Main',
    'android/com.android.internal.app.ResolverActivity', 'com.example.app/.Main; reboot', 'com.example.app//x', 'com.example.app/',
    'com.example.app/a/b/c', 'com.example.app/.Ma in', 'com.example.app/.Main\u0000', '/x', 'com.example.app/1Main',
    'com.example.app/.Main$(reboot)', "com.example.app/.Main'", 'Error: permission denied\nSecurityException',
    'com.example.app/.Main extra',
  ]
  for (const out of unusable) {
    const { shell, calls } = launchRec('0', out, OK_START)
    const msg = await rejectionMessage(launchPhoneApp('com.example.app', ctx, shell))
    assert.match(msg, /launcher/i, JSON.stringify(out))
    assertSafe(msg, ['com.example.app', 'PHONE_A', 'reboot'])
    assert.equal(calls.length, 2, `no am start for ${JSON.stringify(out)}`)
    assert.ok(!calls.some((c) => c[1].startsWith('am start')))
  }
})

test('A4 a newline-injection inside a line cannot smuggle a command: only whole lines are inspected', async () => {
  const { shell, calls } = launchRec('0', 'com.example.app/.Main\nreboot', 'Status: ok')
  await launchPhoneApp('com.example.app', ctx, shell)
  assert.equal(calls[2][1].includes('reboot'), false)
})

// ---- A5 am start classification ----

test('A5 acknowledged start outputs resolve to undefined (start command acknowledged, not a foreground guarantee)', async () => {
  const outputs = [
    OK_START,
    'Starting: Intent { act=android.intent.action.MAIN cmp=com.example.app/.Main }\nWarning: Activity not started, its current task has been brought to the front\nStatus: ok\nLaunchState: HOT',
    'Warning: Activity not started, intent has been delivered to currently running top-most instance.\nStatus: ok',
    '',
    '   \n',
  ]
  for (const out of outputs) {
    const { shell } = launchRec('0', COMPONENT_LINE, out)
    const value: unknown = await launchPhoneApp('com.example.app', ctx, shell)
    assert.equal(value, undefined, JSON.stringify(out))
  }
})

test('A5 failing start outputs reject with a user-safe message even though adb exited 0', async () => {
  const outputs = [
    'Error type 3\nError: Activity class {com.example.app/com.example.app.Gone} does not exist.',
    'Error type 3',
    'Status: error',
    'Status: timeout',
    'Status: ok\nError: something',
    'Error: Activity not started, unable to resolve Intent { act=android.intent.action.MAIN }',
    'Security exception: Permission Denial: starting Intent',
    'java.lang.SecurityException: Permission Denial',
    'Exception occurred while executing',
    'Warning: Activity not started, unknown reason',
  ]
  for (const out of outputs) {
    const { shell, calls } = launchRec('0', COMPONENT_LINE, out)
    const msg = await rejectionMessage(launchPhoneApp('com.example.app', ctx, shell))
    assert.equal(calls.length, 3)
    assertSafe(msg, [out, 'Permission Denial', 'SecurityException', 'com.example.app', 'com.example.app.Gone', 'PHONE_A', 'am start'])
  }
})

test('A5 an am start shell rejection propagates', async () => {
  const { shell } = recorder((n) => { if (n === 3) throw new Error('adb: failed'); return n === 1 ? '0' : COMPONENT_LINE })
  await assert.rejects(launchPhoneApp('com.example.app', ctx, shell))
})

// ---- A6 captured target ----

test('A6 mutating the context while the first shell call is pending does not redirect later launch calls', async () => {
  const mutable = { transport: 'adb', serial: 'ORIGINAL' }
  let release!: (v: string) => void
  const first = new Promise<string>((r) => { release = r })
  const calls: [string, string][] = []
  const shell: Shell = (serial, command) => {
    calls.push([serial, command])
    if (calls.length === 1) return first
    return Promise.resolve(calls.length === 2 ? COMPONENT_LINE : 'Status: ok')
  }
  const p = launchPhoneApp('com.example.app', mutable, shell)
  mutable.serial = 'OTHER'
  release('0')
  await p
  assert.equal(calls.length, 3)
  assert.ok(calls.every(([s]) => s === 'ORIGINAL'), JSON.stringify(calls))
})

test('A6 mutating the context during a pending key action keeps the captured serial', async () => {
  const mutable = { transport: 'adb', serial: 'ORIGINAL' }
  let release!: (v: string) => void
  const calls: [string, string][] = []
  const shell: Shell = (serial, command) => {
    calls.push([serial, command])
    return new Promise<string>((r) => { release = r })
  }
  const p = sendPhoneAction('home', mutable, shell)
  mutable.serial = 'OTHER'
  release('')
  await p
  assert.deepEqual(calls, [['ORIGINAL', 'input keyevent 3']])
})

test('A6 concurrent launches for two phones never mix serials', async () => {
  const calls: [string, string][] = []
  const shell: Shell = async (serial, command) => {
    calls.push([serial, command])
    await new Promise<void>((r) => setImmediate(r))
    if (command === 'am get-current-user') return serial === 'PHONE_A' ? '0' : '10'
    if (command.startsWith('cmd package')) return serial === 'PHONE_A' ? 'com.example.app/.A' : 'com.example.app/.B'
    return 'Status: ok'
  }
  await Promise.all([
    launchPhoneApp('com.example.app', { transport: 'adb', serial: 'PHONE_A' }, shell),
    launchPhoneApp('com.example.app', { transport: 'adb', serial: 'PHONE_B' }, shell),
  ])
  for (const [serial, command] of calls) {
    if (command.includes('--user')) assert.match(command, serial === 'PHONE_A' ? /--user 0 / : /--user 10 /)
    if (command.startsWith('am start')) assert.match(command, serial === 'PHONE_A' ? /\.A'$/ : /\.B'$/)
  }
  assert.equal(calls.filter(([s]) => s === 'PHONE_A').length, 3)
  assert.equal(calls.filter(([s]) => s === 'PHONE_B').length, 3)
})

// ---- A7 messages ----

test('A7 no rejection message contains the package, serial, raw output or a command', async () => {
  const serial = 'SECRET_SERIAL_9'
  const c = { transport: 'adb', serial }
  const raw = 'RAW_OUTPUT_MARKER java.lang.SecurityException'
  const scenarios: Promise<unknown>[] = [
    sendPhoneAction('home', c, async () => raw),
    launchPhoneApp('com.secret.pkg', c, async () => raw),
    launchPhoneApp('com.secret.pkg', c, launchRec('0', 'No activity found RAW_OUTPUT_MARKER', '').shell),
    launchPhoneApp('com.secret.pkg', c, launchRec('0', 'com.secret.pkg/.Main', `Error: RAW_OUTPUT_MARKER`).shell),
    launchPhoneApp('com.secret.pkg', c, async () => { throw new Error('boom') }).catch((e: unknown) => { throw e }),
  ]
  for (const s of scenarios.slice(0, 4)) {
    const msg = await rejectionMessage(s)
    assertSafe(msg, ['com.secret.pkg', serial, 'RAW_OUTPUT_MARKER', 'SecurityException', 'input keyevent', 'am start', 'am get-current-user', 'cmd package'])
  }
  await assert.rejects(scenarios[4])
})
