// Saves a picture of every page in both appearances. Reads only; it starts no mirror and changes nothing on the phone.
//   HARNESS_SHOTS=<existing folder> node harness/run.mjs --script look.js
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const button = label => [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent).trim() === label && !b.disabled)
  try {
    await until('phone', () => document.querySelector('h1'))
    for (const mode of ['one', 'two']) {
      for (const page of ['Overview', 'Photos', 'Apps', 'Mirror', 'Desktop', 'Storage', 'Calls']) {
        const nav = button(page) ?? [...document.querySelectorAll('nav button, aside button')].find(b => b.textContent.trim().startsWith(page))
        if (!nav) { await invoke('harness_log', { line: `FAIL no page ${page}: ${[...document.querySelectorAll('button')].slice(0, 20).map(b => b.textContent.trim()).join()}` }); continue }
        const began = Date.now(); nav.click(); await sleep(250)
        await until(`${page} to load`, () => !/Reading|Looking for|Checking…|timed/.test(document.querySelector('.page')?.innerText ?? 'Reading'), 15000).catch(() => {})
        const took = Date.now() - began; await sleep(700)
        const wide = document.querySelector('.scroll')
        await invoke('harness_log', { line: `ok   ${page}, ${wide.scrollWidth > wide.clientWidth ? 'TOO WIDE' : 'fits'}, ${took} ms` })
        await invoke('harness_shot', { name: `${mode}-${page}.tiff` })
      }
      [...document.querySelectorAll('header button, button')].find(b => /^(Switch to|Use) (light|dark)|(light|dark) (mode|theme)/i.test(b.dataset.tip ?? ''))?.click()
      await sleep(400)
    }
  } catch (e) { await invoke('harness_log', { line: `FAIL ${e.message}` }) }
  await invoke('harness_log', { line: 'DONE' })
  await invoke('quit_app')
})()
