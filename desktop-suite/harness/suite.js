// The pages of Droidwire Suite on a real phone, by clicking through the real window. Writes only inside two new folders,
// deleted at the end, and never makes a call. Stops at once if one of the folders already exists.
//   node harness/run.mjs --script suite.js --dir <Mac folder with photo.jpg, clip.mp4 and big.bin over 20 MB>
//   --small Trash runs only the checks with that word in their name.
//   HARNESS_SHOTS=<existing folder> saves a picture of the window for each page.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const only = window.__HARNESS_FILES__.small // --small <part of a name> runs just those checks
  const check = async (name, fn) => {
    if (only && !name.includes(only) && !/test f/.test(name)) return
    try { const d = await fn(); await log(`ok   ${name}${d === undefined ? '' : ' - ' + JSON.stringify(d)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const expect = (ok, what) => { if (!ok) throw new Error(what) }
  const refused = p => p.then(() => null, e => e.message)
  const errors = []
  window.addEventListener('error', e => errors.push(e.message))
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason?.message ?? e.reason)))
  const shot = async name => { if (only && name !== 'rename') return; await sleep(450); await invoke('harness_shot', { name: `${name}.tiff` }).catch(() => {}) }
  const text = () => document.body.innerText
  const button = (label, inside = document) => [...inside.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent).trim() === label && !b.disabled)
  const press = async (label, inside) => (await until(`button ${label}`, () => button(label, inside?.() ?? document))).click()
  const page = async name => { await press(name); await until(`page ${name}`, () => document.querySelector('[aria-current=page]')?.textContent.trim() === name) }
  const sheet = () => document.querySelector('dialog[open]')
  const key = (k, more = {}) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more }))

  const api = await until('bridge', () => window.droidwire)
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  const { dir } = window.__HARNESS_FILES__
  const root = '/storage/emulated/0'
  const pics = `${root}/Pictures/droidwire-suite-test`, down = `${root}/Download/droidwire-suite-test`
  try { await api.mkdir(pics, ctx) } catch (e) { await log(`FAIL test folder: ${e.message}`); await log('DONE'); return invoke('quit_app') }
  try { await api.mkdir(down, ctx) } catch (e) { await log(`FAIL test folder: ${e.message}`); await api.deleteFile(pics, ctx); await log('DONE'); return invoke('quit_app') }
  const settled = id => until(id, async () => { const t = (await api.queueSnapshot()).find(t => t.id === id); return t && ['done', 'error', 'cancelled'].includes(t.status) && t }, 60000)
  const send = async (file, to, name, id) => { await api.queueUpload(`${dir}/${file}`, to, name, id, ctx); const t = await settled(id); expect(t.status === 'done', t.error) }
  const names = async d => (await api.listFiles(d, ctx)).map(f => f.name).sort().join()
  const trashIds = []
  try {
    await check('test files sent', async () => {
      await send('photo.jpg', pics, 'dw one.jpg', 'up-s-1'); await send('photo.jpg', pics, "dw it's two.jpg", 'up-s-2'); await send('clip.mp4', pics, 'dw clip.mp4', 'up-s-3')
      await send('big.bin', down, 'dw-suite-big.bin', 'up-s-4'); await send('big.bin', down, 'dw-suite-only-phone.bin', 'up-s-5')
      await send('photo.jpg', down, 'dw a.jpg', 'up-s-6'); await send('photo.jpg', down, 'dw b.jpg', 'up-s-7')
    })
    await check('starts on Overview with the phone name', async () => {
      await until('name', () => document.querySelector('h1')?.textContent.length > 3 && !/Reading/.test(document.querySelector('h1').textContent))
      await until('photos waiting', () => /not on this Mac/.test(text()))
      await until('about', () => /Battery health/.test(text()))
    })
    await shot('overview')

    await check('Photos: grid, thumbnails, not on this Mac', async () => {
      await page('Photos')
      const cell = await until('test photo', () => [...document.querySelectorAll('.cell')].find(c => c.ariaLabel === 'dw one.jpg'))
      await until('picture', () => cell.querySelector('img')?.naturalWidth > 0)
      await until('video still', () => [...document.querySelectorAll('.cell')].find(c => c.ariaLabel === 'dw clip.mp4')?.querySelector('img')?.naturalWidth > 0)
      await until('cloud', () => cell.querySelector('.cloud'))
      cell.click()
      await until('selected', () => cell.getAttribute('aria-selected') === 'true')
    })
    await shot('photos')
    await check('Photos: Space previews, arrows move, Escape closes', async () => {
      const list = document.querySelector('[role=listbox]')
      list.focus(); key(' ')
      await until('preview', () => sheet()?.querySelector('.look-body img')?.naturalWidth > 0)
      const before = sheet().ariaLabel
      key(document.querySelector('[aria-label="Next file"]').disabled ? 'ArrowLeft' : 'ArrowRight')
      await until('another file', () => sheet().ariaLabel !== before)
      await shot('preview')
      await press('Close preview')
      await until('closed', () => !sheet())
    })
    await check('Photos: saved to the Mac, the mark goes away', async () => {
      const find = () => [...document.querySelectorAll('.cell')].find(c => c.ariaLabel === 'dw one.jpg')
      find().click(); await press('Save to Mac')
      await until('mark gone', () => !find().querySelector('.cloud'), 20000)
    })
    await check('Import sheet counts what is missing', async () => {
      await page('Overview'); await page('Photos'); await press('Import…')
      await until('count', () => /\d+ not on this Mac/.test(sheet()?.innerText ?? ''))
      await shot('import')
      await press('Cancel', sheet)
    })

    await check('Apps: list and selection', async () => {
      await page('Apps'); await press('All')
      const app = await until('Settings', () => document.getElementById('app-com.android.settings'), 25000)
      app.click(); await until('open button', () => button('Open on Phone'))
      return document.querySelectorAll('.app').length
    })
    await check('Apps: real icons and names, drawn by the phone', async () => {
      const t = Date.now()
      const tile = document.getElementById('app-com.android.settings')
      await until('the icon of Settings', () => tile.querySelector('img.app-icon')?.naturalWidth === 108, 40000)
      await until('all icons', () => !document.querySelector('.app .tile'), 60000).catch(() => {})
      return { ms: Date.now() - t, icons: document.querySelectorAll('.app img').length, letters: document.querySelectorAll('.app .tile').length }
    })
    await check('a package name cannot carry a command', async () => {
      const faces = await api.appFaces(['com.a;id', 'android', 'com.no.such.app'], ctx)
      expect(faces.map(f => f.pkg).join() === 'android', JSON.stringify(faces.map(f => f.pkg)))
    })
    await shot('apps')

    const row = name => [...document.querySelectorAll('.row')].find(r => r.innerText.includes(name))
    await check('Storage: a large file can be previewed and has no tick without a copy', async () => {
      await page('Storage')
      await until('file', () => row('dw-suite-big.bin'), 25000)
      await until('looked up', () => /Not on this Mac/.test(row('dw-suite-big.bin').innerText))
      expect(row('dw-suite-big.bin').querySelector('input').disabled, 'can be ticked')
      await press('Preview', () => row('dw-suite-big.bin'))
      await until('preview', () => /No preview|Too large/.test(sheet()?.innerText ?? ''))
      await shot('storage-preview')
      await press('Close preview')
    })
    await check('Storage: save, tick, confirm, removed from the phone only', async () => {
      await press('Save to Mac', () => row('dw-suite-big.bin'))
      await until('copy found', () => /Copy on this Mac/.test(row('dw-suite-big.bin').innerText), 30000)
      row('dw-suite-big.bin').querySelector('input').click()
      await shot('storage')
      await press('Remove from Phone…')
      await until('question', () => sheet()); await shot('storage-ask')
      await press('Remove from Phone', sheet)
      await until('gone', () => !sheet() && !row('dw-suite-big.bin'), 30000)
      expect(await names(down) === 'dw a.jpg,dw b.jpg,dw-suite-only-phone.bin', await names(down))
      expect((await api.localConflictCheck('dw-suite-big.bin')).exists, 'the Mac copy is gone')
    })
    await check('Storage: folder sizes', async () => { await press('Show Folder Sizes'); await until('sizes', () => document.querySelector('[aria-expanded=true]') && /Download/.test(document.querySelector('.scroll').innerText)); await shot('storage-sizes') })
    await check('a different or missing copy is never enough', async () => {
      const f = { path: `${down}/dw-suite-only-phone.bin`, name: 'dw-suite-only-phone.bin' }
      const size = (await api.listFiles(down, ctx)).find(x => x.name === f.name).size
      expect(await refused(api.removeCopied({ ...f, size }, ctx)), 'missing copy was accepted')
      expect(await names(down) === 'dw a.jpg,dw b.jpg,dw-suite-only-phone.bin', 'something was removed')
    })

    await check('Files: Space opens the preview', async () => {
      await page('Files')
      await until('Download', () => text().includes('Download'))
      await page('Storage'); await until('row', () => row('dw-suite-only-phone.bin'), 25000)
      await press('Show in Files', () => row('dw-suite-only-phone.bin'))
      await until('folder', () => /dw a\.jpg/.test(text()))
      const f = [...document.querySelectorAll('*')].filter(e => e.textContent.trim().startsWith('dw a.jpg')).pop()
      f.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); await sleep(400)
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }))
      await until('preview', () => sheet()?.querySelector('.look-body img')?.naturalWidth > 0)
      await press('Close preview'); await until('closed', () => !sheet())
      await shot('files')
    })
    await check('Trash: put, list, put back, refuse to overwrite, empty', async () => {
      const id = await api.trashPut(`${down}/dw a.jpg`, ctx); trashIds.push(id)
      expect(await names(down) === 'dw b.jpg,dw-suite-only-phone.bin', await names(down))
      const item = (await api.trashList(ctx)).find(t => t.id === id)
      expect(item?.name === 'dw a.jpg' && item.bytes > 0, JSON.stringify(item))
      await page('Storage'); await until('trash row', () => row('dw a.jpg'))
      await shot('trash')
      await press('Put Back', () => row('dw a.jpg'))
      await until('back', async () => /dw a\.jpg/.test(await names(down)))
      const again = await api.trashPut(`${down}/dw a.jpg`, ctx); trashIds.push(again)
      await api.copyFile(`${down}/dw b.jpg`, `${down}/dw a.jpg`, ctx)
      expect(/already exists/.test(await refused(api.trashRestore(again, ctx)) ?? ''), 'overwrote a file')
      await api.trashDelete([again], ctx)
      expect(!(await api.trashList(ctx)).some(t => t.id === again), 'still listed')
    })

    await check('Calls: the contacts of the phone, no number field', async () => {
      await page('Calls')
      await until('contacts', () => document.querySelector('.people') && !/Reading/.test(document.querySelector('.people').innerText))
      expect(!document.querySelector('.people [role=alert]') && !document.querySelector('input[type=tel]'), 'error or number field')
      return { call: await api.callState(ctx), contacts: (await api.contacts(ctx)).length, rows: document.querySelectorAll('.person').length }
    })
    await shot('phone')
    await check('a wrong number is refused', async () => expect(/phone number/.test(await refused(api.callAction('dial', '12;id', ctx)) ?? ''), 'accepted'))
    await check('Mirror page', async () => { await page('Mirror'); await until('mirror options', () => /Quality/.test(text()) && document.querySelectorAll('.page .sw').length === 3); expect(!/clipboard|record to/i.test(document.querySelector('.page').innerText), 'old options') })
    await shot('mirror')
    await check('notifications stay off until switched on', async () => {
      await press('Notifications'); const pop = await until('menu', () => document.querySelector('.pop'))
      expect(!pop.querySelector('input').checked, 'already on')
      pop.querySelector('input').click()
      await until('answer', () => pop.querySelector('.list') && !/Reading/.test(pop.innerText))
      const n = pop.querySelectorAll('.list b').length
      pop.querySelector('input').click()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await until('closed', () => !document.querySelector('.pop'))
      return n
    })
    await check('Clipboard menu', async () => { await press('Clipboard'); await until('answer', () => /On the phone/.test(document.querySelector('.pop')?.innerText ?? '') && !/Reading/.test(document.querySelector('.pop').innerText)); await shot('clipboard'); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    // Only with --clipboard: it replaces what is on both clipboards. The caller saves the Mac's and clears the phone's.
    if (window.__HARNESS_FILES__.clipboard) {
      const read = async () => (await api.clipPhone(ctx)).text
      await check('Clipboard: Mac to phone and back, without a mirror', async () => {
        await log('CLIP one "two"\u00fc'); await sleep(700)
        await api.clipToPhone(ctx)
        expect(await read() === 'one "two"\u00fc', 'phone has another text')
        await log('CLIP something else'); await sleep(700)
        await api.clipToMac(ctx); await log('CLIP IS one "two"\u00fc'); await sleep(500)
      })
      await check('Clipboard: sync', async () => {
        await api.clipSync(true, ctx); await sleep(2500)
        await log('CLIP by sync'); const t = Date.now()
        await until('text on the phone', async () => await read() === 'by sync', 8000)
        const ms = Date.now() - t
        await api.clipSync(false, ctx); await sleep(500)
        await log('CLIP after sync'); await sleep(2000)
        expect(await read() === 'by sync', 'still syncing')
        return { ms }
      })
    }
    await check('Find: commands and files on the phone', async () => {
      await press('Find or run (⌘K)')
      const box = await until('field', () => sheet()?.querySelector('input'))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, 'dw-suite'); box.dispatchEvent(new Event('input', { bubbles: true }))
      await until('hit', () => /dw-suite-only-phone/.test(sheet().innerText)); await shot('find')
      box.focus(); key('Enter')
      await until('folder open', () => !sheet() && /dw b\.jpg/.test(text()))
    })
    await check('Settings', async () => {
      await api.setSettings({ verifyTransfers: false }); expect(!(await api.getSettings()).verifyTransfers, 'not saved')
      await api.setSettings({ verifyTransfers: true }); expect((await api.getSettings()).verifyTransfers, 'not saved')
    })
    await check('phone screenshot', async () => { const p = await api.screenshot(ctx); expect(/\.png$/.test(p), p) })
    await check('back and forward between pages', async () => {
      await page('Apps'); await page('Mirror')
      key('[', { metaKey: true }); await until('Apps', () => document.querySelector('[aria-current=page]')?.textContent.trim() === 'Apps')
    })
    await check('light and dark appearance', async () => {
      await page('Overview')
      // The web view remembers the choice between runs, so this ends in the one it began with
      for (let i = 0; i < 2; i++) {
        await press('Find or run (⌘K)')
        const b = await until('command', () => [...(sheet()?.querySelectorAll('button') ?? [])].find(b => /Appearance/.test(b.textContent)))
        const to = /Light/.test(b.textContent) ? 'light' : 'dark'
        b.click(); await until('closed', () => !sheet()); await until('about', () => /Battery health/.test(text()))
        await shot(`overview-${to}`)
      }
    })
    await check('Files: rename two at once, then move them to the Trash', async () => {
      await page('Storage'); await until('row', () => row('dw-suite-only-phone.bin'), 25000)
      await press('Show in Files', () => row('dw-suite-only-phone.bin'))
      // Only rows: the preview and transfer panels name the same files
      const line = name => [...document.querySelectorAll('*')].find(e => !e.children.length && e.textContent.trim() === name && e.closest('[data-item]'))
      const both = async (a, b, item) => {
        await until(a, () => line(a) && line(b))
        line(a).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); await sleep(150)
        line(b).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, metaKey: true })); await sleep(150)
        line(b).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 200 }))
        const found = await until(item, () => [...document.querySelectorAll('*')].filter(e => e.textContent.trim() === item).pop(), 3000).catch(e => { throw new Error(`${e.message}; the window says: ${text().slice(-330).replace(/\s+/g, ' ')}`) })
        found.click()
      }
      await both('dw a.jpg', 'dw b.jpg', 'Rename 2 Items…')
      const box = await until('name field', () => sheet()?.querySelector('input'))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, 'Trip'); box.dispatchEvent(new Event('input', { bubbles: true }))
      await shot('rename'); await press('Rename', sheet)
      await until('renamed', async () => await names(down) === 'Trip 1.jpg,Trip 2.jpg,dw-suite-only-phone.bin')
      const before = new Set((await api.trashList(ctx)).map(t => t.id))
      await both('Trip 1.jpg', 'Trip 2.jpg', 'Move to Trash')
      await until('gone', async () => await names(down) === 'dw-suite-only-phone.bin')
      const mine = (await api.trashList(ctx)).filter(t => !before.has(t.id) && t.origin.startsWith(down)).map(t => t.id)
      trashIds.push(...mine); expect(mine.length === 2, `${mine.length} in the Trash`)
    })
    await check('no script errors', () => expect(!errors.length, errors.join(' | ')))
  } finally {
    for (const d of [pics, down]) await check('test folder removed', () => api.deleteFile(d, ctx))
    const left = (await api.trashList(ctx)).filter(t => trashIds.includes(t.id)).map(t => t.id)
    if (left.length) await api.trashDelete(left, ctx)
  }
  await log('DONE')
  await invoke('quit_app')
})().catch(e => window.__TAURI_INTERNALS__.invoke('harness_log', { line: `FAIL ${e?.message ?? e}` }))
