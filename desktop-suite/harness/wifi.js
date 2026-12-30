// Wi-Fi pairing and reconnect. Without --pair it only checks the screens and that bad input is refused.
//   node harness/run.mjs --script wifi.js
//   HARNESS_TIMEOUT=420000 node harness/run.mjs --script wifi.js --pair --small <Mac file of a few MB>
// With --pair, keep the USB cable in and scan the code on screen with the phone (Wireless debugging, "Pair device with QR
// code"). The upload test makes one new folder and deletes it. The pairing stays on the phone until it is forgotten there.
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 30000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  let failed = false
  const check = async (name, fn) => {
    try { const d = await fn(); await log(`ok   ${name}${d === undefined ? '' : ' - ' + JSON.stringify(d)}`) }
    catch (e) { failed = true; await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const text = () => document.body.innerText
  const click = label => {
    const b = [...document.querySelectorAll('button')].filter(e => e.innerText.trim() === label).pop()
    if (!b) throw new Error(`no button "${label}"`)
    b.click()
  }
  const type = (placeholder, value) => {
    const input = [...document.querySelectorAll('input')].find(i => i.placeholder === placeholder)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const seconds = t => +((performance.now() - t) / 1000).toFixed(1)
  await until('bridge', () => window.droidwire)
  const api = window.droidwire
  const { small, pair } = window.__HARNESS_FILES__
  const events = []
  api.onWirelessEvent(e => events.push(e))
  const wifi = s => s.includes(':')

  await check('the Wi-Fi choice shows a code to scan', async () => {
    // With a phone on the cable the app skips the start screen; the same dialog is behind the plus button
    await until('the file browser', () => /DCIM/.test(text()))
    const plus = [...document.querySelectorAll('button')].filter(b => b.getBoundingClientRect().top < 60).find(b => b.querySelector('path')?.getAttribute('d') === 'M5 1v8M1 5h8')
    plus.click()
    const item = await until('the menu', () => [...document.querySelectorAll('div')].filter(d => d.innerText.startsWith('Add wireless device')).pop(), 3000)
    item.click()
    const img = await until('the code', () => document.querySelector('img[alt="ADB pairing QR code"]'))
    await until('drawn', () => img.naturalWidth > 100)
    await until('waiting', () => events.some(e => e.type === 'waiting') && /Waiting for the phone/.test(text()))
  })
  await check('typed addresses and codes are checked', async () => {
    click('Enter pairing code manually')
    await until('the form', () => /Step 1/i.test(text()))
    type('192.168.1.42:37831', '127.0.0.1:1')
    type('123456', '12')
    await sleep(100)
    click('Pair')
    await until('the reason', () => /pairing code is 6 digits/.test(text()))
    // Nothing listens on this port, so adb itself has to say no
    type('192.168.1.42:40123', '127.0.0.1:1')
    await sleep(100)
    click('Connect')
    await until('the reason', () => /make sure the device is paired first/.test(text()), 25000)
    if (events.some(e => e.type === 'error')) throw new Error('leaving the code screen raised an error')
    click('Pair with QR code instead')
    await until('a new code', () => document.querySelector('img[alt="ADB pairing QR code"]'))
  })
  if (!pair) { await sleep(500); await log('DONE'); return api.quitApp() }

  let usb, address
  const phone = { transport: 'adb' }
  await check('scanning the code connects', async () => {
    await log('SCAN THE CODE NOW')
    await until('the phone', () => events.some(e => ['connected', 'error'].includes(e.type)), 180000)
    const last = events[events.length - 1]
    if (last.type !== 'connected') throw new Error(last.message)
    await until('the file browser', () => /DCIM/.test(text()))
    return events.map(e => e.type)
  })
  if (failed) { await log('DONE'); return api.quitApp() }
  await check('one phone on two connections is listed once, over USB', async () => {
    await sleep(2500)
    const { devices } = await api.getDevices()
    usb = devices[0]?.serial
    if (devices.length !== 1 || wifi(usb)) throw new Error(`${devices.length} listed`)
  })
  const overWifi = async (ms = 30000) => {
    phone.serial = address = (await until('the phone over Wi-Fi', async () => (await api.getDevices()).devices.find(d => wifi(d.serial)), ms)).serial
  }
  await check('it browses over Wi-Fi', async () => {
    await api.ejectDevice(usb) // hides the cable from the app; nothing happens to the phone
    await overWifi()
    const t = performance.now()
    const list = await api.listFiles('/storage/emulated/0', phone)
    if (!list.some(f => f.name === 'DCIM')) throw new Error('no DCIM')
    return { ms: Math.round(performance.now() - t) }
  })
  const settled = id => until(id, async () => (await api.jobsList()).find(j => j.id === id && ['completed', 'failed', 'interrupted', 'cancelled'].includes(j.state)), 120000)
  const root = '/storage/emulated/0/Download/droidwire-rust-test-wifi'
  if (small) await check('a file goes there and back over Wi-Fi', async () => {
    await api.mkdir(root, phone) // fails if it exists, so nothing of the user's is touched
    try {
      const t = performance.now()
      await api.queueUpload(small, root, 'there.bin', 'up-w-1', phone)
      const up = await settled('up-w-1')
      const upSeconds = seconds(t)
      await api.queueDownload(`${root}/there.bin`, 'back.bin', 'dl-w-1', phone, 'file')
      const down = await settled('dl-w-1')
      if (up.state !== 'completed' || down.state !== 'completed') throw new Error(JSON.stringify([up.state, down.state]))
      return { upSeconds, bothSeconds: seconds(t) }
    } finally { await api.deleteFile(root, phone) }
  })
  await check('a dropped connection comes back on its own', async () => {
    await log(`DROP ${address}`)
    await until('it to be gone', async () => (await api.getDevices()).devices.length === 0)
    const t = performance.now()
    await overWifi(40000)
    return { seconds: seconds(t) }
  })
  await check('disconnecting on purpose stays disconnected', async () => {
    await api.ejectDevice(address)
    for (let i = 0; i < 14; i++) {
      await sleep(1000)
      if ((await api.getDevices()).devices.length) throw new Error('it came back')
    }
  })
  await api.unejectAll()
  await log('DONE')
  await api.quitApp()
})()
