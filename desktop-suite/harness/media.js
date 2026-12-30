// Previews, video stills, folder zips and open-and-edit on a real phone, in one new folder that is deleted at the end.
// Opens note.txt in the Mac's default text app: close that app afterwards.
//   node harness/run.mjs --script media.js --dir <Mac folder made by harness/make-media.sh>
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  const check = (ok, what) => log(`${ok ? 'ok' : 'FAIL'} ${what}`)
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, f) => {
    for (let i = 0; i < 300; i++) { const v = await f(); if (v) return v; await sleep(100) }
    throw new Error(`timed out: ${what}`)
  }
  while (!window.droidwire) await sleep(100)
  const api = window.droidwire
  const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
  const root = '/storage/emulated/0/Download/droidwire-rust-test-media'
  const { dir, files } = window.__HARNESS_FILES__
  const media = `${root}/it's [media]`
  const job = async id => (await api.jobsList()).find(j => j.id === id)
  const done = id => until(id, async () => {
    const j = await job(id)
    if (j?.state === 'failed' || j?.state === 'interrupted') throw new Error(`${id}: ${j.failureMessage}`)
    return j?.state === 'completed'
  })
  const picture = url => new Promise(r => { const i = new Image(); i.onload = () => r(`${i.naturalWidth}x${i.naturalHeight}`); i.onerror = () => r(null); i.src = url })
  const events = []
  api.onEditEvent(e => events.push(e))
  const toast = text => until(`toast ${text}`, () => document.body.innerText.includes(text))
  try {
    await api.mkdir(root, ctx)
    await api.mkdir(media, ctx)
    for (const d of new Set(files.filter(f => f.includes('/')).map(f => f.split('/')[0]))) await api.mkdir(`${media}/${d}`, ctx)
    let n = 0
    for (const f of files) {
      const at = f.lastIndexOf('/')
      await api.queueUpload(`${dir}/${f}`, at < 0 ? media : `${media}/${f.slice(0, at)}`, f.slice(at + 1), `ul-h-media-${n}`, ctx)
      await done(`ul-h-media-${n++}`)
    }
    for (const f of ['photo.png', 'photo.heic', 'scan.tiff', 'page.pdf']) {
      const start = performance.now()
      const p = await api.previewFile(`${media}/${f}`, f, ctx)
      const size = p?.kind === 'image' && await picture(p.dataUrl)
      await check(size, `preview of ${f} is drawn (${size}, ${Math.round(performance.now() - start)} ms)`)
    }
    const text = await api.previewFile(`${media}/note.txt`, 'note.txt', ctx)
    await check(text?.kind === 'text' && text.text === 'first\n' && !text.truncated, 'preview of text')
    const sound = await api.previewFile(`${media}/tone.mp3`, 'tone.mp3', ctx)
    const length = sound?.kind === 'audio' && await new Promise(r => { const a = new Audio(sound.dataUrl); a.onloadedmetadata = () => r(a.duration); a.onerror = () => r(0) })
    await check(length > 1, `preview of sound can be played (${length} s)`)
    await check(await api.previewFile(`${media}/tone.mp3`, 'x.apk', ctx) === null, 'no preview for an app package')
    for (const f of ['clip.mp4', 'clip.webm']) {
      const { size } = (await api.listFiles(media, ctx)).find(x => x.name === f)
      const start = performance.now()
      const still = await api.videoThumb(`${media}/${f}`, size, ctx)
      const drawn = still && await picture(still)
      const first = Math.round(performance.now() - start)
      const again = performance.now()
      await api.videoThumb(`${media}/${f}`, size, ctx)
      await check(drawn, `still from ${f}, ${Math.round(size / 1e6)} MB (${drawn}, ${first} ms, then ${Math.round(performance.now() - again)} ms)`)
    }

    await api.queueDownload(media, "it's [media].zip", 'dl-h-zip', ctx, 'folder')
    await done('dl-h-zip')
    await log('ZIP') // run.mjs compares it with the Mac folder

    await api.editOpen(`${media}/note.txt`, 'note.txt', ctx)
    await toast('Opened note.txt')
    await log('SAVE second')
    await until('sync', () => events.some(e => e.type === 'synced'))
    const now = await api.previewFile(`${media}/note.txt`, 'note.txt', ctx)
    await check(now?.text === 'second', 'a save in the Mac app reaches the phone')
    await toast('Synced note.txt')
    await log('SAVE third')
    await until('second sync', () => events.filter(e => e.type === 'synced').length === 2)
    await check((await api.previewFile(`${media}/note.txt`, 'note.txt', ctx))?.text === 'third', 'so does the next one')
    // Replaced on the phone behind the editor's back
    await api.queueUpload(`${dir}/page.pdf`, media, 'note.txt', 'ul-h-behind', ctx)
    await done('ul-h-behind')
    await log('SAVE fourth')
    const refused = await until('refusal', () => events.find(e => e.type === 'failed'))
    await check(/changed/.test(refused.error), `a file changed on the phone is not overwritten (${refused.error})`)
    const { size } = (await api.listFiles(media, ctx)).find(x => x.name === 'note.txt')
    await check(size > 100, 'the file on the phone is still the other one')
    const left = (await api.listFiles(media, ctx)).map(f => f.name).filter(x => x.startsWith('.'))
    await check(left.length === 0, 'no hidden files left on the phone')
    const no = await api.editOpen(`${media}/note.txt`, 'note.command', ctx).then(() => 'opened', e => e.message)
    await check(/will not open/.test(no), 'a program is not opened')
  } catch (e) { await log(`FAIL ${e.message}`) }
  await api.deleteFile(root, ctx).then(() => log('ok test folder deleted'), e => log(`FAIL ${e.message}`))
  await log('DONE')
  await api.quitApp()
})()
