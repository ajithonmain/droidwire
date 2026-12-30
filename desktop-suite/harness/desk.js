// The phone's desktop on a real phone, by clicking its taskbar and launcher. Opens Calculator and Files there and changes
// nothing in them. The taskbar is put back as it was by the throwaway home folder.
//   node harness/run.mjs --script desk.js
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => {
    try { const d = await fn(); await log(`ok   ${name}${d === undefined ? '' : ' - ' + JSON.stringify(d)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const expect = (ok, what) => { if (!ok) throw new Error(what) }
  /** Runs in the taskbar ("desk") or its menu ("desk-menu"); a click there answers whether the button was found. */
  let turn = 0
  const inside = async (label, code) => {
    const key = `desk-answer-${++turn}`
    localStorage.removeItem(key)
    await invoke('harness_eval', { label, js: `localStorage.setItem(${JSON.stringify(key)}, JSON.stringify((() => { ${code} })() ?? null))` })
    const said = await until(`an answer of ${label}`, () => localStorage.getItem(key))
    localStorage.removeItem(key)
    return JSON.parse(said)
  }
  const click = (label, name, kind = 'click') => until(`button ${name}`, () => inside(label, `
    const b = [...document.querySelectorAll('button')].find(b => new RegExp(${JSON.stringify(name)}).test(b.getAttribute('aria-label') ?? b.textContent) && !b.disabled)
    if (!b) return false
    const r = b.getBoundingClientRect()
    ${kind === 'click' ? 'b.click()' : "b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + 5 }))"}
    return true`))
  const shot = async (label, name) => { await sleep(500); await invoke('harness_eval', { label, js: `window.__TAURI_INTERNALS__.invoke('harness_shot', { name: '${name}.tiff' }).catch(() => {})` }) }

  const api = await until('bridge', () => window.droidwire)
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  const files = 'com.google.android.apps.nbu.files', calc = 'com.google.android.calculator'
  const of = async pkg => ((await api.deskState())?.windows ?? []).filter(w => w.pkg === pkg)
  const places = () => invoke('harness_desk')

  await check('the desktop opens with its taskbar', async () => {
    const t = Date.now()
    await api.windowOpen({ pkg: null, name: 'Desktop', scale: 'normal', place: null }, ctx)
    const d = await until('the apps', async () => { const d = await api.deskState(); return d?.ready && d }, 25000)
    await until('the picture', async () => (await api.phoneWindows()).some(w => w.state === 'open'))
    await sleep(1500) // macOS is still bringing it to the front
    expect(d.free && d.apps.length > 10, `${d.apps.length} apps, free ${d.free}`)
    return { ms: Date.now() - t, apps: d.apps.length, single: d.apps.filter(a => a.single).length }
  })
  await check('it lies on the lower edge, directly in front', async () => {
    const p = await until('both', async () => { const p = await places(); return p.bar && p.desktop && p })
    const off = [p.bar.x - p.desktop.x, p.bar.w - p.desktop.w, p.bar.y + p.bar.h - p.desktop.y - p.desktop.h]
    expect(off.every(v => Math.abs(v) <= 2) && p.bar.at === p.desktop.at - 1, JSON.stringify(p))
    return p.bar
  })
  await check('the launcher finds an app and Return opens it', async () => {
    await click('desk', '^All Apps$')
    const p = await until('the menu', async () => { const p = await places(); return p.menu && p })
    expect(p.menu.y >= p.desktop.y && p.menu.y + p.menu.h <= p.bar.y, JSON.stringify(p))
    expect(p.menuKey, 'it does not take the keyboard')
    await sleep(3500); await shot('desk-menu', 'launcher'); await sleep(500)
    await inside('desk-menu', `
      const i = document.querySelector('input')
      if (document.activeElement !== i) return 'no focus'
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify((await api.appFaces([calc], ctx))[0].name)})
      i.dispatchEvent(new Event('input', { bubbles: true }))`).then(r => expect(!r, r))
    await sleep(150)
    await inside('desk-menu', `document.querySelector('form').requestSubmit()`)
    await until('Calculator', async () => (await of(calc)).length === 1)
    await until('the menu to go', async () => !(await places()).menu)
  })
  await log(`DISPLAY ${calc} freeform`)
  await check('an app opens twice, in two places', async () => {
    const id = (await api.deskState()).apps.find(a => a.pkg === files).id
    await api.deskDo({ kind: 'start', app: id, another: false }); await until('one', async () => (await of(files)).length === 1)
    await sleep(700)
    await click('desk', `^Files`, 'menu'); await click('desk-menu', '^New Window$')
    await until('two', async () => (await of(files)).length === 2)
    await sleep(1000)
    const two = await of(files)
    expect(two.length === 2 && two.every(w => w.visible), JSON.stringify(two))
    expect(String(two[0].bounds) !== String(two[1].bounds), 'on top of each other')
    return two.map(w => w.bounds)
  })
  await check('its button lists both, and one goes to the left half', async () => {
    await click('desk', '^Files.*, 2 open$')
    await until('the menu', async () => (await places()).menu)
    await sleep(300); await shot('desk-menu', 'app-menu'); await shot('desk', 'taskbar'); await sleep(300)
    const front = (await of(files))[0].id
    await click('desk-menu', '^Left Half$')
    const w = await until('the left half', async () => (await of(files)).find(w => w.id === front && w.bounds[0] === 0 && w.bounds[2] === 1280))
    return w.bounds
  })
  await check('an app that asks for the whole screen gets a window', async () => {
    const store = 'com.android.vending'
    const app = (await api.deskState()).apps.find(a => a.pkg === store)
    if (!app) return 'not on this phone'
    await api.deskDo({ kind: 'start', app: app.id, another: false })
    const w = await until('a window', async () => { const [w] = await of(store); return w && w.bounds[2] - w.bounds[0] < 1000 && w })
    await sleep(1500)
    // It hands over to a second window while it starts
    const [last] = await of(store)
    expect(last.bounds[2] - last.bounds[0] < 1000, 'it grew')
    await api.deskDo({ kind: 'close', id: last.id }); await until('closed', async () => !(await of(store)).length)
    return w.bounds
  })
  await check('the largest size and back to the one before', async () => {
    const w = (await of(calc))[0], now = async () => (await of(calc))[0].bounds
    await api.deskDo({ kind: 'snap', id: w.id, side: 'full' })
    await until('full', async () => String(await now()) === '0,0,2560,1360')
    await api.deskDo({ kind: 'snap', id: w.id, side: 'window' })
    await until('as before', async () => String(await now()) === String(w.bounds))
    return w.bounds
  })
  await check('Escape closes the menu', async () => {
    await click('desk', '^All Apps$'); await until('the menu', async () => (await places()).menu)
    await inside('desk-menu', `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await until('it to go', async () => !(await places()).menu)
  })
  await check('the button of the front window hides it, and shows it again', async () => {
    const id = (await of(calc))[0].id
    await api.deskDo({ kind: 'front', id }); await until('front', async () => (await of(calc))[0].focused)
    await sleep(300)
    await click('desk', '^Calculator, 1 open$'); await until('hidden', async () => !(await of(calc))[0].visible)
    await click('desk', '^Calculator, 1 open$'); await until('shown', async () => (await of(calc))[0].visible)
  })
  await check('Show Desktop hides all, and they are still there', async () => {
    await click('desk', '^Show Desktop$')
    await until('all hidden', async () => (await api.deskState()).windows.every(w => !w.visible))
    expect((await api.deskState()).windows.length === 3, 'a window is gone')
  })
  await check('an app can be kept in the taskbar', async () => {
    await click('desk', '^Calculator, 1 open$', 'menu'); await click('desk-menu', '^Keep in Taskbar$')
    await until('saved', async () => ((await api.persistGet('desk-pins')) ?? []).includes(calc))
  })
  await check('windows close', async () => {
    for (const w of (await api.deskState()).windows) await api.deskDo({ kind: 'close', id: w.id })
    await until('none', async () => !(await api.deskState()).windows.length)
    await until('the pinned one to stay', () => inside('desk', `return [...document.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === 'Calculator')`))
  })
  await check('what is not an app of the phone is refused', async () => {
    expect(await api.deskDo({ kind: 'start', app: 'com.a/x\nhome', another: false }).then(() => null, e => e.message), 'accepted')
    expect(await api.deskDo({ kind: 'close', id: 1 }).then(() => null, e => e.message), 'closed something else')
  })
  await check('the taskbar goes with the desktop', async () => {
    await api.windowClose((await api.phoneWindows())[0].id)
    await until('closed', async () => !(await api.phoneWindows()).length)
    await until('gone', async () => { const p = await places(); return !p.bar && !p.menu && await api.deskState() === null })
  })
  await log('DONE')
  await invoke('quit_app')
})().catch(e => window.__TAURI_INTERNALS__.invoke('harness_log', { line: `FAIL ${e?.message ?? e}` }))
