// Quits the app in the middle of a large upload. Afterwards the new folder must be empty: check it, then rmdir it.
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  while (!window.droidwire) await sleep(100)
  const api = window.droidwire
  let d
  while (!(d = await api.getDevices()).active) await sleep(300)
  const ctx = { transport: 'adb', serial: d.active }
  const root = '/storage/emulated/0/Download/droidwire-rust-test-quit'
  try {
    await api.mkdir(root, ctx)
    await api.queueUpload(window.__HARNESS_FILES__.big, root, 'quit.bin', 'up-h-quit', ctx)
    for (;;) {
      const t = (await api.queueSnapshot())[0]
      if (t.status === 'error' || t.status === 'done') { await log(`FAIL ${t.error ?? 'finished before quitting'}`); break }
      if (t.transferredBytes > 10e6) { await log(`quitting at ${t.transferredBytes} of ${t.totalBytes}`); break }
      await sleep(100)
    }
  } catch (e) { await log(`FAIL ${e.message}`) }
  await log('DONE')
  await api.quitApp()
})()
