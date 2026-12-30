// Settings, licence texts and the update check when offline. Runs inside the main window of a --features harness build.
//   node harness/run.mjs --script settings.js [--small <remote file>]   Read-only on the phone.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => {
    try { const detail = await fn(); await log(`ok   ${name}${detail === undefined ? '' : ' - ' + JSON.stringify(detail)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const expect = (ok, what) => { if (!ok) throw new Error(what) }
  const refused = p => p.then(() => null, e => e.message)
  const cfg = window.__HARNESS_FILES__ ?? {}
  await until('bridge', () => window.droidwire)
  const api = window.droidwire
  const original = await api.getDownloadDir()

  await check('bookmarks and settings of an Electron version are taken over', async () => {
    const saved = await api.persistGet('bookmarks')
    expect(saved?.some(b => b.name === 'Old bookmark'), JSON.stringify(saved))
    expect(await until('sidebar', () => document.body.innerText.includes('Old bookmark')), 'not shown')
  })
  await check('the default download folder', () => expect(original.endsWith('/Downloads/Droidwire'), original))
  await check('a folder that does not exist is refused', async () => {
    for (const bad of ['/nowhere/at/all', 'relative', '/etc/hosts']) expect(await refused(api.setDownloadDir(bad)), bad)
    expect(await api.getDownloadDir() === original, 'the setting changed')
  })
  const other = original.replace(/\/Droidwire$/, '')
  await check('another download folder is used', async () => {
    await api.setDownloadDir(other)
    expect(await api.getDownloadDir() === other, 'not saved')
    if (!cfg.small) return 'no --small file, download skipped'
    const d = await until('phone', async () => { const r = await api.getDevices(); return r.active && r })
    await api.queueDownload(cfg.small, 'moved.bin', 'dl-h-moved', { transport: 'adb', serial: d.active }, 'file')
    const job = await until('done', async () => (await api.jobsList()).find(j => j.id === 'dl-h-moved' && j.state !== 'running' && j.state !== 'queued'), 60000)
    expect((await api.localConflictCheck('moved.bin')).exists, `not in the new folder: ${JSON.stringify(job)}`)
    return job.state
  })
  await api.setDownloadDir(original)
  await check('licence texts: summary, then everything bundled', async () => {
    const [summary, full] = (await api.getLicenses()).split('\n<<<FULL-TEXTS>>>\n')
    for (const name of ['adb (Android', 'libusb', 'tauri ', 'cssparser', 'react-dom']) expect(full.includes(`--- ${name}`), `missing ${name}`)
    expect(summary.startsWith('# Droidwire') && !/Electron/.test(summary + full), 'mentions Electron')
    return { kB: Math.round(full.length / 1000) }
  })
  await check('offline, the update check stays silent', async () => expect(await api.checkUpdateSilent() === null, 'reported something'))
  await check('diagnostics', async () => {
    const d = await api.getDiagnostics()
    expect(d.adb.version && d.app.macos, JSON.stringify(d))
    return { version: d.app.version, macos: d.app.macos }
  })
  await check('a second window opens', () => api.newWindow())
  await log('DONE')
  await invoke('quit_app')
})()
