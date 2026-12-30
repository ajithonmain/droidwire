// Mirroring on a real phone, through the real buttons. Runs inside the main window of a --features harness build.
//   node harness/run.mjs --script mirror.js
// Opens the mirror window several times and presses Back, Home and Recents on the phone. Keep the phone unlocked. The
// recordings show the phone's screen; run.mjs checks and deletes them.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 25000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify({ ...(await api.mirrorStatus()), device: undefined })}`)
  }
  const check = async (name, fn) => {
    try { const detail = await fn(); await log(`ok   ${name}${detail === undefined ? '' : ' - ' + JSON.stringify(detail)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const expect = (ok, what) => { if (!ok) throw new Error(what) }
  const $ = id => document.querySelector(`[data-testid="${id}"]`)
  await until('bridge', () => window.droidwire)
  const api = window.droidwire
  const device = await until('phone', async () => { const r = await api.getDevices(); return r.active && r })
  const ctx = { transport: 'adb', serial: device.active }
  const reach = state => until(state, async () => { const s = await api.mirrorStatus(); return s.state === state && s })
  const taping = state => until(`recording ${state}`, async () => { const s = await api.mirrorStatus(); return s.recording === state && s })
  const snapshot = (await api.capabilities(ctx)).value
  const start = more => api.mirrorStart({ quality: 'low', audio: false, screenOff: false, alwaysOnTop: false, ...more }, ctx, snapshot.device.deviceKey)

  if (await api.persistGet('bookmarks')) { // the second launch, after the crash below
    await check('a crash leaves no mirror behind', async () => { await log('MIRROR GONE'); await sleep(500) })
    await check('mirroring works again', async () => { await start(); await reach('running') })
    await check('quitting while recording', async () => {
      await api.mirrorStop((await api.mirrorStatus()).sessionId)
      const r = await start({ audio: true })
      expect(r.ok, 'did not start')
      await reach('running')
      expect((await api.mirrorRecord(r.value.sessionId, true)).ok, 'no recording')
      await taping('on')
      await sleep(3000)
    })
    await log('DONE')
    return invoke('quit_app')
  }

  await check('this phone can be mirrored', () => {
    const off = snapshot.capabilities.filter(c => c.state !== 'available')
    expect(!off.length && snapshot.helperServerVerified && snapshot.device.trust === 'verified', JSON.stringify(off))
    return snapshot.helperVersion
  })
  await check('the Mirror page starts it', async () => {
    // The start screen is only shown until a connection type is chosen
    const tools = await until('Mirror in the sidebar', () => {
      ;[...document.querySelectorAll('button')].find(b => /^USB/.test(b.textContent.trim()))?.click()
      return [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Mirror' && !b.closest('.page'))
    })
    tools.click()
    const button = await until('an enabled Start button', () => { const b = $('mirror-start-button'); return b && !b.disabled && b })
    expect(!document.body.innerText.includes('preview'), 'still says preview')
    await log('MIRROR FRONT')
    await sleep(1500)
    const t = Date.now()
    button.click()
    await reach('running')
    await until('the running banner', () => $('mirror-running-banner') && $('mirror-status-pill'))
    const ms = Date.now() - t
    await log('MIRROR RUNS')
    await sleep(500)
    await log('MIRROR IS_FRONT')
    return { ms }
  })
  await check('only one at a time', async () => expect((await start()).error?.code === 'BUSY', 'a second one started'))
  for (const action of ['recents', 'back', 'home']) {
    await check(`${action} from the panel`, async () => {
      const button = $(`mirror-nav-${action}`)
      button.click()
      await sleep(100)
      await until('the button to be free', () => !button.disabled)
      expect(!$('mirror-nav-error'), $('mirror-nav-error')?.textContent)
      await sleep(700)
    })
  }
  const bar = press => invoke('harness_bar', { press })
  const attached = b => {
    if (!b?.visible || !b.bar || !b.mirror) return false
    const { bar: k, mirror: m } = b
    if (k.at !== m.at - 1 || k.layer !== m.layer) return false // directly in front of the mirror, not above other windows
    const below = k.y === m.y + m.h + 4 && k.x === m.x && k.w === m.w
    const beside = k.y === m.y && (k.x === m.x + m.w + 4 || k.x + k.w === m.x - 4)
    return below ? 'below' : beside && 'beside'
  }
  const settled = (what, test) => until(what, async () => test(await bar()), 5000).catch(async e => { throw new Error(`${e.message} ${JSON.stringify(await bar())}`) })
  await check('the button bar sits at the mirror', () => settled('the bar', attached))
  await check('it stays with the mirror when Droidwire comes to the front', async () => {
    await log('MIRROR FRONT')
    await sleep(1000)
    return (await settled('the bar at the mirror', b => attached(b) && b)).bar.at
  })
  for (const [i, action] of ['back', 'home', 'recents'].entries()) {
    // run.mjs does these on its own time, a second or two each
    await log('MIRROR SETTINGS')
    await sleep(2500)
    await log('MIRROR SETTINGS OPEN')
    await sleep(1500)
    await bar(i)
    await sleep(1500)
    await log(`bar button pressed: ${action}`)
    await log(`MIRROR SETTINGS ${action === 'recents' ? 'RECENTS' : 'LEFT'}`)
    await sleep(1500)
  }
  await bar(1)
  await sleep(500)
  await check('the Record button at the window starts and ends a recording', async () => {
    await bar(3)
    await taping('on')
    await until('the page knows', () => /Stop Recording/.test($('mirror-record').textContent))
    await sleep(2500)
    const t = Date.now()
    await bar(3)
    const s = await taping('off')
    expect(s.state === 'running' && /saved to/.test(s.recorded), JSON.stringify(s.recorded))
    await until('the result on the page', () => $('mirror-recording-result'))
    return { ms: Date.now() - t }
  })
  await check('it stops cleanly while the picture stands still', async () => {
    await sleep(3000)
    const t = Date.now()
    $('mirror-stop-button').click()
    const s = await reach('idle')
    expect(s.stopOutcome === 'clean' && !s.error, JSON.stringify({ o: s.stopOutcome, e: s.error }))
    await log('MIRROR GONE')
    await settled('no bar', b => !b)
    return { ms: Date.now() - t }
  })
  await check('cancelled while starting', async () => {
    const { value } = await start()
    const t = Date.now()
    const s = await api.mirrorStop(value.sessionId)
    expect(s.state === 'idle', s.state)
    await log('MIRROR GONE')
    return { ms: Date.now() - t, outcome: s.stopOutcome }
  })
  await check('all options at once, and the user closes the window', async () => {
    expect((await start({ quality: 'high', audio: true, screenOff: true, alwaysOnTop: true })).ok, 'did not start')
    await reach('running')
    expect((await api.mirrorRecord((await api.mirrorStatus()).sessionId, true)).ok, 'no recording')
    await taping('on')
    await settled('the bar on the level of a window on top', b => attached(b) && b.bar.layer > 0)
    await sleep(2500)
    await log('MIRROR CLOSE_WINDOW')
    const s = await reach('idle')
    const saved = await taping('off')
    expect(!s.error && /saved to/.test(saved.recorded), JSON.stringify({ e: s.error, r: saved.recorded }))
    await until('the result in the panel', () => $('mirror-recording-result'))
  })
  await check('the phone goes away', async () => {
    await start()
    await reach('running')
    await sleep(500)
    await log('MIRROR LOSE_PHONE')
    const s = await reach('failed')
    expect(s.error.code === 'DEVICE_DISCONNECTED', JSON.stringify(s.error))
  })
  await start()
  await reach('running')
  await api.persistSet('bookmarks', [])
  await log('KILL_ME')
})()
