// App windows, the desktop, layouts, new photos by themselves, dates and WhatsApp files on a real phone. Opens Calculator and
// Settings on displays of their own and changes nothing in them. Writes only into two new folders and deletes them.
//   node harness/run.mjs --script windows.js --dir <Mac folder with photo.jpg>
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => {
    try { const d = await fn(); await log(`ok   ${name}${d === undefined ? '' : ' - ' + JSON.stringify(d)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const expect = (ok, what) => { if (!ok) throw new Error(what) }
  const refused = p => p.then(() => null, e => e.message)
  const shot = async name => { await sleep(450); await invoke('harness_shot', { name: `${name}.tiff` }).catch(() => {}) }
  const button = (label, inside = document) => [...inside.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent).trim() === label && !b.disabled)
  const press = async (label, inside) => (await until(`button ${label}`, () => button(label, inside?.() ?? document))).click()
  const page = async name => { await press(name); await until(`page ${name}`, () => document.querySelector('[aria-current=page]')?.textContent.trim() === name) }
  const main = () => document.querySelector('.page') // the sidebar has a Documents of its own
  const type = (box, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, v); box.dispatchEvent(new Event('input', { bubbles: true })) }

  const api = await until('bridge', () => window.droidwire)
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  api.onPhoneWindowFailed(why => void log(`note a window failed: ${why}`))
  const calc = 'com.google.android.calculator'
  const { dir } = window.__HARNESS_FILES__
  const open = async n => until(`${n} open`, async () => { const w = await api.phoneWindows(); return w.length === n && w.every(x => x.state === 'open') }, 25000)
  await until('sidebar', () => button('Desktop'))
  await sleep(600)

  await check('Apps: an app opens in its own window', async () => {
    const t = Date.now()
    await page('Apps'); await press('All')
    ;(await until('Calculator', () => document.getElementById(`app-${calc}`), 25000)).click()
    await until('its real name', () => /^Calculator/.test(document.getElementById(`app-${calc}`).innerText.trim()), 40000)
    await press('Open in Window'); await open(1)
    expect(!button('Open on Desktop'), 'offers a desktop that is not open')
    return { ms: Date.now() - t }
  })
  await log(`DISPLAY ${calc}`)
  await check('asking again shows the same window', async () => {
    await api.windowOpen({ pkg: calc, name: 'Calculator', scale: 'normal', place: null }, ctx)
    expect((await api.phoneWindows()).length === 1, 'two windows')
  })
  await check('names that are not a package are refused', async () => {
    for (const pkg of ['com.a;id', '?calc', '']) expect(await refused(api.windowOpen({ pkg, name: 'x', scale: 'normal', place: null }, ctx)), `accepted ${pkg}`)
    expect((await api.phoneWindows()).length === 1, 'something opened')
  })
  await check('an app that is not on the phone says so and leaves no window', async () => {
    const why = await refused(api.windowOpen({ pkg: 'com.no.such.app', name: 'None', scale: 'normal', place: null }, ctx))
    expect(why && (await api.phoneWindows()).length === 1, why ?? 'opened')
    return why
  })
  await check('Desktop: starts, and opens an app on it', async () => {
    await page('Desktop'); await press('Start Desktop'); await open(2)
    await sleep(1500)
    await page('Apps'); await press('All')
    ;(await until('Settings', () => document.getElementById('app-com.android.settings'), 25000)).click()
    await press('Open on Desktop')
    await until('done', () => button('Open on Desktop'))
    await sleep(1500) // it starts after its opening animation
  })
  await log('DISPLAY com.android.settings freeform')
  await log('MIRROR COUNT 2')
  await check('Layout: saved, closed, opened at the same places', async () => {
    await page('Desktop')
    type(document.querySelector('[aria-label="Layout name"]'), 'Work')
    const before = await api.windowPlaces(ctx)
    expect(before.length === 2 && before.every(w => w.place?.w > 100), JSON.stringify(before))
    await press('Save Layout'); await until('saved', () => button('Open layout Work'))
    await shot('desktop')
    await press('Close Calculator'); await press('Close Desktop'); await open(0)
    await press('Open layout Work')
    await open(2).catch(async e => { throw new Error(`${e.message}; ${JSON.stringify((await api.phoneWindows()).map(w => [w.name, w.state]))}; ${[...document.querySelectorAll('[role=alert],[role=status]')].map(x => x.textContent).join('/')}`) })
    await sleep(700)
    const after = await api.windowPlaces(ctx)
    const off = before.map(b => { const a = after.find(x => x.pkg === b.pkg)?.place; return a ? Math.max(...['x', 'y', 'w', 'h'].map(k => Math.abs(a[k] - b.place[k]))) : 999 })
    expect(off.every(n => n <= 3), `moved by ${off}: ${JSON.stringify([before, after].map(l => l.map(w => w.place)))}`)
    return { moved: off }
  })
  await log('PHONE_SLEEP'); await sleep(3000)
  await check('windows stay when the phone\'s own screen goes off', async () => { expect((await api.phoneWindows()).filter(w => w.state === 'open').length === 2, 'closed') })
  await log(`DISPLAY ${calc}`)
  await log('PHONE_WAKE'); await sleep(800)

  const pics = '/storage/emulated/0/Pictures/droidwire-suite-test', chat = '/storage/emulated/0/WhatsApp'
  const made = []
  const settled = id => until(id, async () => { const t = (await api.queueSnapshot()).find(t => t.id === id); return t && ['done', 'error', 'cancelled'].includes(t.status) && t }, 60000)
  const send = async (to, name, id) => { await api.queueUpload(`${dir}/photo.jpg`, to, name, id, ctx); const t = await settled(id); expect(t.status === 'done', t.error) }
  const folder = async path => { await api.mkdir(path, ctx); made.push(path) }
  try {
    await check('New photos: off until switched on, then only new ones, once', async () => {
      await folder(pics)
      await send(pics, 'old.jpg', 'up-w-1')
      expect(!(await api.getSettings()).autoImport && await api.autoImport(ctx) === 0, 'on by itself')
      expect((await api.setSettings({ autoImport: true })).autoImport, 'not on')
      await sleep(1100); await log('TOUCH photo.jpg'); await sleep(300)
      await send(pics, 'new.jpg', 'up-w-2')
      expect(await api.autoImport(ctx) === 0, 'took a file that may still be written')
      await sleep(11000)
      const n = await api.autoImport(ctx)
      expect(n === 1, `${n} queued`)
      const auto = (await until('queued', async () => (await api.queueSnapshot()).find(t => t.id.startsWith('dl-auto-')))).id
      const t = await settled(auto); expect(t.status === 'done', t.error)
      expect(await api.autoImport(ctx) === 0, 'took it twice')
      await api.setSettings({ autoImport: false })
    })
    await log('DATED Phone Photos')
    await check('WhatsApp: documents and audio in Photos', async () => {
      await folder(chat)
      for (const d of ['Media', 'Media/WhatsApp Documents', 'Media/WhatsApp Voice Notes']) await api.mkdir(`${chat}/${d}`, ctx)
      await send(`${chat}/Media/WhatsApp Documents`, 'dw plan.pdf', 'up-w-3'); await send(`${chat}/Media/WhatsApp Voice Notes`, 'dw voice.opus', 'up-w-4')
      await page('Photos'); await press('WhatsApp', main); await press('Documents', main)
      await until('the document', () => button('Preview dw plan.pdf'))
      expect(!button('Preview dw voice.opus'), 'sound among the documents')
      await shot('whatsapp')
      await press('Audio', main); await until('the voice message', () => button('Preview dw voice.opus'))
    })
  } finally { for (const p of made) await check('test folder removed', () => api.deleteFile(p, ctx)) }
  await log('DONE') // two windows are still open: quitting has to close them
  await invoke('quit_app')
})().catch(e => window.__TAURI_INTERNALS__.invoke('harness_log', { line: `FAIL ${e?.message ?? e}` }))
