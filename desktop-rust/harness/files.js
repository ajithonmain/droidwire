// Uploads and file management on a real phone. Everything happens in one new folder, which is deleted at the end.
// Never ask a real phone to delete a storage root, even to see it refused: a bug there would wipe it. Unit tests cover that.
// Stops at once if that folder already exists, so it can never touch anything it did not create.
//   node harness/run.mjs --script files.js --small <Mac file of a few MB> --big <Mac file of 200 MB or more>
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 30000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => {
    try { const d = await fn(); await log(`ok   ${name}${d === undefined ? '' : ' - ' + JSON.stringify(d)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const refused = async (promise, pattern) => {
    const r = await promise.then(() => 'it was allowed', e => e.message)
    if (!pattern.test(r)) throw new Error(r)
  }
  await until('bridge', () => window.droidwire)
  const api = window.droidwire
  const { small, big } = window.__HARNESS_FILES__
  const root = '/storage/emulated/0/Download/droidwire-rust-test'
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  const names = async (dir = root) => (await api.listFiles(dir, ctx)).map(f => f.name).sort()
  const same = (got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`got ${JSON.stringify(got)}`) }
  const track = id => api.queueSnapshot().then(q => q.find(t => t.id === id))
  const settled = id => until(id, async () => { const v = await track(id); return v && ['done', 'error', 'cancelled'].includes(v.status) && v }, 60000)
  const send = async (id, name, file = small) => {
    await api.queueUpload(file, root, name, id, ctx)
    const t = await settled(id)
    if (t.status !== 'done') throw new Error(t.error ?? t.status)
    return t
  }

  try { await api.mkdir(root, ctx) } catch (e) { await log(`FAIL the test folder could not be created, nothing was touched: ${e.message}`); await log('DONE'); return }
  const odd = `it's a "test" $(id) & ñ 漢字.bin`.replace(/"/g, '')
  await check('upload with an awkward name', async () => { const t = await send('up-h-1', odd); same(await names(), [odd]); return { bytes: t.totalBytes } })
  await check('downloads back', async () => {
    await api.queueDownload(`${root}/${odd}`, 'roundtrip.bin', 'dl-h-back', ctx, 'file')
    const t = await settled('dl-h-back')
    if (t.status !== 'done') throw new Error(t.error)
  })
  await check('uploading again replaces the approved file', async () => { await send('up-h-2', odd); same(await names(), [odd]) })
  await check('a name Android refuses is explained', () => refused(api.queueUpload(small, root, 'a:b?.bin', 'up-h-3', ctx), /Android does not allow/))
  await check('rename, and only onto a free name', async () => {
    await api.renameFile(`${root}/${odd}`, `${root}/a.bin`, ctx)
    await api.copyFile(`${root}/a.bin`, `${root}/b.bin`, ctx)
    await refused(api.renameFile(`${root}/a.bin`, `${root}/b.bin`, ctx), /already exists/)
    await refused(api.renameFile(`${root}/a.bin`, `${root}/x|y.bin`, ctx), /Android does not allow/)
    await api.renameFile(`${root}/b.bin`, `${root}/B.bin`, ctx)
    same(await names(), ['B.bin', 'a.bin'])
  })
  await check('folders: create, move into, copy, refuse clashes', async () => {
    await api.mkdir(`${root}/one two`, ctx)
    await refused(api.mkdir(`${root}/one two`, ctx), /already exists/)
    await refused(api.moveFile(`${root}/a.bin`, `${root}/one two`, ctx), /folder named/)
    await refused(api.copyFile(`${root}/one two`, `${root}/one two/again`, ctx), /into itself/)
    await api.moveFile(`${root}/a.bin`, `${root}/one two/a.bin`, ctx)
    await api.copyFile(`${root}/one two`, `${root}/copy`, ctx)
    same(await names(), ['B.bin', 'copy', 'one two'])
    same(await names(`${root}/copy`), ['a.bin'])
  })
  await check('search, permissions and folder sizes', async () => {
    const hits = await api.findFiles(root, 'A.BI', ctx)
    same(hits.map(h => h.path.slice(root.length)).sort(), ['/copy/a.bin', '/one two/a.bin'])
    same(await api.findFiles(root, '*', ctx), [])
    const s = await api.statFile(`${root}/B.bin`, ctx)
    const du = await api.duChildren(root, ctx)
    if (!s?.permissions || !(du.totalBytes > 0) || du.entries.length !== 3) throw new Error(JSON.stringify({ s, du }))
    return { permissions: s.permissions }
  })
  await check('delete a folder', async () => {
    await api.deleteFile(`${root}/copy`, ctx)
    same(await names(), ['B.bin', 'one two'])
  })
  await check('cancelling an upload leaves nothing on the phone', async () => {
    let events = 0
    const off = api.onTransferProgress(p => { if (p.id === 'up-h-big') events++ })
    await api.queueUpload(big, root, 'big.bin', 'up-h-big', ctx)
    const at = await until('bytes moving', async () => { const v = await track('up-h-big'); return v?.transferredBytes > 0 && v })
    await api.queueCancel('up-h-big')
    const t = await settled('up-h-big')
    off()
    if (t.status !== 'cancelled') throw new Error(t.status)
    await until('partial file gone', async () => !(await names()).some(n => n.startsWith('.droidwire')), 5000)
    same(await names(), ['B.bin', 'one two'])
    return { atBytes: at.transferredBytes, of: at.totalBytes, events }
  })
  await check('test folder removed', async () => {
    await api.deleteFile(root, ctx)
    if ((await names('/storage/emulated/0/Download')).includes('droidwire-rust-test')) throw new Error('still there')
  })
  await log('DONE')
  await api.quitApp()
})()
