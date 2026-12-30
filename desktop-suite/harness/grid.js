// The file grid keeps its columns when folders load, with made-up files: nothing is read from or written to the phone's folders.
//   node harness/run.mjs --script grid.js
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => { try { const v = await fn(); await log(`ok   ${name}${v === undefined ? '' : ` - ${v}`}`) } catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) } }
  const real = await until('bridge', () => window.droidwire)
  let count = 3
  // Slow enough for the loading picture to replace the grid
  const listFiles = async dir => {
    await sleep(300)
    if (/^\/(sdcard|storage\/emulated\/0)\/?$/.test(dir)) return ['Download', 'Documents', 'Music', 'Pictures', 'Movies'].map(name => ({ name, path: `${dir.replace(/\/$/, '')}/${name}`, size: 0, type: 'dir', mimeType: null, modified: 1700000000 }))
    const name = dir.split('/').pop()
    return Array.from({ length: count }, (_, i) => ({ name: `${name} ${i}.bin`, path: `${dir}/${name} ${i}.bin`, size: 10, type: 'file', mimeType: null, modified: 1700000000 }))
  }
  window.droidwire = new Proxy(real, { get: (t, k) => k === 'listFiles' ? listFiles : t[k] })
  const button = name => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === name)
  const pinned = name => [...document.querySelectorAll('*')].filter(e => e.textContent.trim() === name && e.getBoundingClientRect().left < 180).pop()
  const items = () => [...document.querySelectorAll('[data-item]')]
  const columns = () => { const top = items()[0].getBoundingClientRect().top; return items().filter(i => Math.abs(i.getBoundingClientRect().top - top) < 2).length }
  const open = async name => {
    (await until(`${name} in the sidebar`, () => pinned(name))).click()
    await until(`${name} listed`, () => items().length && items()[0].textContent.includes(`${name} 0.bin`))
    await sleep(400)
  }
  try {
    await check('the grid opens', async () => {
      // The window opens its first page again once the phone is ready, so a click before that is lost
      await until('the sidebar', () => pinned('Download'))
      const grid = () => document.querySelector('[data-tip="Grid view"]')
      await until('grid button', async () => { if (!grid()) { button('Files')?.click(); await sleep(400) } return grid() })
      grid().click()
      await until('the grid', () => items()[0] && getComputedStyle(items()[0].parentElement).display === 'grid')
    })
    await check('folders with the same number of files keep their columns', async () => {
      const seen = []
      for (const name of ['Download', 'Documents', 'Music', 'Download']) { await open(name); seen.push(columns()) }
      if (seen.some(n => n !== 3)) throw new Error(`files side by side: ${seen}`)
      return seen.join()
    })
    await check('a long folder fills the width', async () => {
      count = 60; await open('Movies'); const first = columns()
      await open('Pictures')
      if (first < 5 || columns() !== first) throw new Error(`${first}, then ${columns()}`)
      return first
    })
  } finally { await log('DONE'); await invoke('quit_app') }
})().catch(e => window.__TAURI_INTERNALS__.invoke('harness_log', { line: `FAIL ${e?.message ?? e}` }))
