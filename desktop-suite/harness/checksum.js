// Checked transfers on a real phone, as in a new install: awkward names, an empty file, replacing. Then the app is
// killed while it reads back a published download, and again an upload, and must finish both without losing a file.
// Runs three times (run.mjs relaunches it after KILL_ME) in a new folder on the phone, which it deletes at the end.
//   node harness/run.mjs --script checksum.js --small <Mac file> --big <Mac file of about 500 MB> --dir <Mac folder of odd files>
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const check = (ok, what) => log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  while (!window.droidwire) await sleep(100)
  const api = window.droidwire
  const until = async (what, f, pause = 100) => {
    for (const end = Date.now() + 60000; Date.now() < end; await sleep(pause)) { const v = await f(); if (v) return v }
    throw new Error(`timed out: ${what}`)
  }
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  const root = '/storage/emulated/0/Download/droidwire-rust-test-sum'
  const { small, big, dir, files } = window.__HARNESS_FILES__
  const job = async id => (await api.jobsList()).find(j => j.id === id)
  const names = async () => (await api.listFiles(root, ctx)).map(f => f.name).sort().join(' ')
  const size = async name => (await api.listFiles(root, ctx)).find(f => f.name === name)?.size
  const verified = async id => {
    const j = await until(id, async () => { const x = await job(id); return x && !['queued', 'running', 'finalizing'].includes(x.state) && !(x.tracked && x.checksum?.needsRecheck) && x })
    // A replaced original goes a moment after the job is complete
    await until(`${id} to let go of the original`, async () => !(await job(id)).retainedOriginal)
    if (j.state !== 'completed' || j.checksum?.outcome !== 'verified') throw new Error(`${id}: ${JSON.stringify(j)}`)
    return j
  }
  const button = label => [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(label))
  const seen = new Set()
  let checkingSince = 0
  api.onQueueChanged(q => q.forEach(t => { if (t.checking) { seen.add('checking'); checkingSince ||= performance.now() }; if (t.checksumVerified) seen.add('verified') }))
  const killWhilePublished = async (id, inPlace) => {
    await until(`${id} published`, async () => (await job(id))?.state === 'finalizing', 5)
    if (inPlace) await until(`${id} in place`, inPlace, 5)
    else await sleep(150) // past the rename, into the reading back
    await log('KILL_ME')
  }
  try {
    const jobs = await api.jobsList()
    if (!jobs.length) {
      await api.mkdir(root, ctx)
      for (const [i, f] of files.entries()) {
        await api.queueUpload(`${dir}/${f}`, root, f, `ul-h-odd-${i}`, ctx)
        const j = await verified(`ul-h-odd-${i}`)
        await api.queueDownload(`${root}/${f}`, `back-${i}`, `dl-h-odd-${i}`, ctx, 'file')
        await verified(`dl-h-odd-${i}`)
        await log(`ok   both ways, verified: ${f} (${j.bytesTotal} bytes)`)
      }
      await check(seen.has('checking') && seen.has('verified'), 'the panel is told about checking and about the result')
      await api.queueUpload(small, root, 'replace me.bin', 'ul-h-old', ctx); await verified('ul-h-old')
      const t = performance.now()
      checkingSince = 0
      await api.queueUpload(big, root, 'source.bin', 'ul-h-big', ctx); await verified('ul-h-big')
      await log(`ok   big upload with checksum in ${((performance.now() - t) / 1000).toFixed(1)} s, of which ${((performance.now() - checkingSince) / 1000).toFixed(1)} s checking`)
      await api.queueDownload(`${root}/replace me.bin`, 'down.bin', 'dl-h-old', ctx, 'file'); await verified('dl-h-old')
      await api.queueDownload(`${root}/source.bin`, 'down.bin', 'dl-h-kill', ctx, 'file')
      return await killWhilePublished('dl-h-kill')
    }
    if (!(await job('ul-h-kill'))) {
      const j = await job('dl-h-kill')
      await log(`after the kill: ${j.state}, ${JSON.stringify(j.checksum)}`)
      await check(j.state === 'interrupted' && j.checksum.needsRecheck && j.retainedOriginal, 'the download waits for its check and the original is kept')
      const refusal = await api.jobsRestart('dl-h-kill').then(() => 'allowed', e => e.message)
      await check(/Use Check again/.test(refusal), 'restarting it is refused')
      await until('Check again button', async () => {
        if (button('Check again')) return true
        document.querySelector('[title="1 to review"]')?.closest('button')?.click()
        await sleep(300)
      })
      await check(/Check needed/.test(document.body.textContent) && !button('Restart'), 'the panel says so and offers only that')
      button('Check again').click()
      await until('the check to end', async () => (await job('dl-h-kill')).state !== 'interrupted')
      await verified('dl-h-kill')
      await check(true, 'Check again completed it and removed the original it replaced')
      await until('row gone', () => !button('Check again') && !/Check needed/.test(document.body.textContent))
      await check(true, 'the row left the panel')
      await api.queueUpload(big, root, 'replace me.bin', 'ul-h-kill', ctx)
      return await killWhilePublished('ul-h-kill', async () => (await size('replace me.bin')) === (await size('source.bin')))
    }
    const j = await job('ul-h-kill')
    await log(`after the kill: ${j.state}, ${JSON.stringify(j.checksum)}, phone: ${await names()}`)
    await check(j.state === 'interrupted' && j.retainedOriginal && /^\.droidwire-replaced-\S+ .*replace me\.bin/.test(await names()), 'the upload was published and the original is parked')
    await api.jobsRestart('ul-h-kill')
    await verified('ul-h-kill')
    await check((await size('replace me.bin')) === (await size('source.bin')), 'the restarted upload replaced the file')
    await check(!(await names()).includes('.droidwire'), 'no partial or parked files on the phone')
  } catch (e) { await log(`FAIL ${e.message}`) }
  await api.deleteFile(root, ctx).then(() => log('ok   test folder deleted'), e => log(`FAIL ${e.message}`))
  await log('DONE')
  await api.quitApp()
})()
