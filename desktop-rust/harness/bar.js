// The button bar beside a window that moves, with a stand-in for scrcpy (window.swift, built by run.mjs).
//   node harness/run.mjs --script bar.js
// Needs a connected phone, but starts nothing on it.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  await until('bridge', () => window.droidwire, 20000)
  const api = window.droidwire
  const device = await until('phone', async () => { const r = await api.getDevices(); return r.active && r }, 20000)
  const ctx = { transport: 'adb', serial: device.active }
  const snapshot = (await api.capabilities(ctx)).value
  await api.mirrorStart({ quality: 'low', audio: false, clipboard: false, screenOff: false, alwaysOnTop: false, record: false }, ctx, snapshot.device.deviceKey)
  const side = b => {
    if (!b?.visible || !b.bar || !b.mirror) return 'hidden'
    const { bar: k, mirror: m } = b
    if (k.at !== m.at - 1 || k.layer !== m.layer) return 'not directly in front'
    if (k.y === m.y + m.h + 4 && k.x === m.x && k.w === m.w) return 'below'
    if (k.y === m.y && k.x === m.x + m.w + 4) return 'right'
    if (k.y === m.y && k.x + k.w === m.x - 4) return 'left'
    return 'elsewhere'
  }
  const step = async (name, wanted, width) => {
    let last
    try {
      await until(wanted, async () => { last = await invoke('harness_bar', { press: null }); return side(last) === wanted && (!width || last.mirror.w === width) }, 5000)
      await log(`ok   ${name} - ${wanted}`)
    } catch { await log(`FAIL ${name}: wanted ${wanted}, is ${side(last)} ${JSON.stringify(last)}`) }
  }
  await step('it appears', 'below', 300)
  await step('moved and made smaller', 'below', 250)
  await step('down to the bottom of the screen', 'right', 400)
  await step('into the right corner', 'left', 400)
  await step('back up', 'below', 300)
  await step('minimised', 'hidden')
  await step('brought back', 'below', 300)
  await step('full screen', 'hidden')
  await step('out of full screen', 'below', 300)
  await api.mirrorStop((await api.mirrorStatus()).sessionId)
  await step('stopped', 'hidden')
  await log('DONE')
  await invoke('quit_app')
})()
