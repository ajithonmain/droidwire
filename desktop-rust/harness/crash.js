// Kills the app in the middle of a download and of an upload that replaces a file, then checks the next launch.
// Runs twice (run.mjs relaunches it after KILL_ME) in a new folder on the phone, which it deletes at the end.
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const check = (ok, what) => log(`${ok ? 'ok' : 'FAIL'} ${what}`)
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  while (!window.droidwire) await sleep(100)
  const api = window.droidwire
  const until = async (what, f) => {
    for (let i = 0; i < 300; i++) { const v = await f(); if (v) return v; await sleep(100) }
    throw new Error(`timed out: ${what}`)
  }
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  const root = '/storage/emulated/0/Download/droidwire-rust-test-crash'
  const { small, big } = window.__HARNESS_FILES__
  const entry = async id => (await api.queueSnapshot()).find(t => t.id === id)
  // From the saved history: the screens clear finished transfers from the queue on their own
  const done = id => until(id, async () => {
    const j = (await api.jobsList()).find(x => x.id === id)
    if (j?.state === 'failed') throw new Error(`${id}: ${j.failureMessage}`)
    return j?.state === 'completed'
  })
  const names = async () => (await api.listFiles(root, ctx)).map(f => f.name).sort().join(' ')
  const size = async name => (await api.listFiles(root, ctx)).find(f => f.name === name)?.size
  const button = label => [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(label))
  try {
    if (!(await api.jobsList()).length) {
      await api.mkdir(root, ctx)
      await api.queueUpload(big, root, 'source.bin', 'ul-h-source', ctx)
      await api.queueUpload(small, root, 'replace me.bin', 'ul-h-old', ctx)
      await done('ul-h-source'); await done('ul-h-old')
      await api.queueDownload(`${root}/source.bin`, 'down.bin', 'dl-h-crash', ctx, 'file')
      await api.queueUpload(big, root, 'replace me.bin', 'ul-h-crash', ctx)
      const both = await until('both running', async () => {
        const t = [await entry('dl-h-crash'), await entry('ul-h-crash')]
        if (t.some(x => !x || x.status === 'done' || x.status === 'error')) throw new Error('finished too early to be killed: use a bigger file')
        return t.every(x => x.transferredBytes > 3e6) && t
      })
      await log(`killing at ${both.map(t => t.transferredBytes).join(' and ')} of ${both[0].totalBytes}`)
      await log('KILL_ME')
      return
    }
    const status = await api.jobsStatus()
    await check(status.engine === 'sqlite' && !status.warning && status.recoveredOnLaunch === 2, `two transfers recovered (${JSON.stringify(status)})`)
    await check((await api.queueSnapshot()).length === 0, 'nothing restarted by itself')
    const jobs = (await api.jobsList()).filter(j => j.state !== 'completed')
    await check(jobs.length === 2 && jobs.every(j => j.state === 'interrupted' && j.failureCode === 'crash' && j.deviceConnected), 'both are interrupted, on a phone that is here')
    const old = await size('replace me.bin')
    const source = await size('source.bin')
    await check(old > 0 && old < source, 'the file to be replaced is still the old one')
    await log(`on the phone after the crash: ${await names()}`)
    await until('Restart all button', async () => {
      if (button('Restart all')) return true
      document.querySelector('[title="2 to review"]')?.closest('button')?.click() // the panel starts closed
      await sleep(300)
      return button('Restart all')
    })
    button('Restart all').click()
    await done('dl-h-crash'); await done('ul-h-crash')
    await check((await size('replace me.bin')) === source, 'the upload replaced the file')
    await check((await names()) === 'replace me.bin source.bin', 'no partial or parked files on the phone')
    await api.queueDownload(`${root}/replace me.bin`, 'uploaded.bin', 'dl-h-check', ctx, 'file')
    await done('dl-h-check')
    await check((await api.jobsList()).every(j => j.state === 'completed'), 'every saved transfer is completed')
  } catch (e) { await log(`FAIL ${e.message}`) }
  await api.deleteFile(root, ctx).then(() => log('ok test folder deleted'), e => log(`FAIL ${e.message}`))
  await log('DONE')
  await api.quitApp()
})()
