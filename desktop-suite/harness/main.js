// Runs inside the main window of a --features harness build. Read-only on the phone. Prints counts, never file names.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = o => invoke('harness_log', { line: typeof o === 'string' ? o : JSON.stringify(o) })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => {
    try { const detail = await fn(); await log(`ok   ${name}${detail === undefined ? '' : ' - ' + JSON.stringify(detail)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  try {
    await until('bridge', () => window.droidwire)
    const api = window.droidwire
    let ctx
    await check('phone detected', async () => {
      const r = await until('phone', async () => { const d = await api.getDevices(); return d.active && d })
      ctx = { transport: 'adb', serial: r.active }
      const info = await api.getDeviceInfo()
      const s = await api.getStorage(ctx)
      if (!info.name || info.battery < 0 || !(s.total > 0)) throw new Error(JSON.stringify({ info, s }))
      return { model: info.name, battery: info.battery, storageGB: Math.round(s.total / 1e9) }
    })
    await check('screens render', async () => {
      const btn = await until('any UI', () => document.querySelector('#root')?.innerText.trim())
      return { chars: btn.length, firstWords: btn.replace(/\s+/g, ' ').slice(0, 90) }
    })
    await check('connection picker opens the file browser', async () => {
      const pick = [...document.querySelectorAll('button, [role="button"], div')].filter(e => /ADB/.test(e.textContent) && e.textContent.length < 200).pop()
      pick?.click()
      await until('folder names on screen', () => /DCIM/.test(document.body.innerText) && /Download/.test(document.body.innerText))
    })
    await check('listing matches', async () => {
      const t = performance.now()
      const list = await api.listFiles('/storage/emulated/0', ctx)
      if (!list.some(f => f.name === 'DCIM' && f.type === 'dir')) throw new Error('no DCIM')
      return { entries: list.length, ms: Math.round(performance.now() - t) }
    })
    await check('app-region style is readable for window dragging', async () => {
      const n = [...document.querySelectorAll('*')].filter(e => e.style?.WebkitAppRegion).length
      if (!n) throw new Error('no elements carry it')
      return n
    })
    const cfg = window.__HARNESS_FILES__ ?? {}
    const track = id => api.queueSnapshot().then(q => q.find(t => t.id === id))
    if (cfg.small) await check('download completes', async () => {
      await api.queueDownload(cfg.small, 'small.bin', 'dl-h-small', ctx, 'file')
      const t = await until('done', async () => { const v = await track('dl-h-small'); return v && ['done', 'error'].includes(v.status) && v }, 60000)
      if (t.status !== 'done') throw new Error(t.error)
      return { bytes: t.totalBytes }
    })
    if (cfg.big) {
      let updates = 0, peak = 0
      const off = api.onTransferProgress(p => { updates++; peak = Math.max(peak, p.speedBps) })
      await sleep(300)
      await check('cancel stops a running download', async () => {
        await api.queueDownload(cfg.big, 'cancelled.bin', 'dl-h-cancel', ctx, 'file')
        const at = await until('bytes moving', async () => { const v = await track('dl-h-cancel'); return v?.transferredBytes > 0 && v }, 20000)
        const t = performance.now()
        await api.queueCancel('dl-h-cancel')
        await until('cancelled', async () => (await track('dl-h-cancel')).status === 'cancelled')
        return { atBytes: at.transferredBytes, of: at.totalBytes, ms: Math.round(performance.now() - t) }
      })
      await check('large download with live progress', async () => {
        updates = 0
        const t0 = performance.now()
        await api.queueDownload(cfg.big, 'big.bin', 'dl-h-big', ctx, 'file')
        const t = await until('done', async () => { const v = await track('dl-h-big'); return v && ['done', 'error'].includes(v.status) && v }, 240000)
        if (t.status !== 'done') throw new Error(t.error)
        if (!updates) throw new Error('no progress events')
        const s = (performance.now() - t0) / 1000
        return { bytes: t.totalBytes, seconds: +s.toFixed(1), MBps: Math.round(t.totalBytes / 1e6 / s), progressEvents: updates }
      })
      off()
    }
    await check('unsupported actions are refused, not faked', async () => {
      const r = await api.jobsRecheck('nothing').then(() => 'resolved', e => e.message)
      if (!/Unknown transfer/.test(r)) throw new Error(r)
    })
    await check('menu bar panel opens under its icon without activating the app, then hides', async () => {
      const state = toggle => invoke('harness_panel', { toggle })
      await log('NEED_BACKGROUND')
      const before = await until('another app in front', async () => { const s = await state(false); return s.frontIsUs === false && s }, 8000)
      await state(true)
      await sleep(1200)
      const open = await state(false)
      await state(true)
      const closed = await state(false)
      const detail = { before, open, closed }
      if (before.visible || !open.visible || closed.visible || open.frontIsUs || Math.abs(open.panelPos[1] - 72) > 40) throw new Error(JSON.stringify(detail))
      return { appInFrontWhileOpen: open.frontIsUs, appActiveFlag: open.appActive, trayRect: open.trayRect, panelPos: open.panelPos }
    })
  } catch (e) { await log(`FAIL harness: ${e?.message ?? e}`) }
  await log('DONE')
})()
