// Quits the app in the middle of a large download. run.mjs then checks that no partial file is left.
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const api = window.droidwire ?? (await sleep(500), window.droidwire)
  let d
  while (!(d = await api.getDevices()).active) await sleep(300)
  await api.queueDownload(window.__HARNESS_FILES__.big, 'quit.bin', 'dl-h-quit', { transport: 'adb', serial: d.active }, 'file')
  for (;;) {
    const t = (await api.queueSnapshot())[0]
    if (t.status === 'error') return log(`FAIL ${t.error}`)
    if (t.transferredBytes > 20e6) { await log(`quitting at ${t.transferredBytes} of ${t.totalBytes}`); break }
    await sleep(100)
  }
  await log('DONE')
  await api.quitApp()
})()
