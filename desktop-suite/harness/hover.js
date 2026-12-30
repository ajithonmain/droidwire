// Every green or red button keeps its colours under the pointer, in both appearances. Reads only.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke, sleep = ms => new Promise(r => setTimeout(r, ms)), log = line => invoke('harness_log', { line })
  const until = async fn => { for (let i = 0; i < 250; i++, await sleep(80)) { const v = fn(); if (v) return v } throw new Error(`timeout ${fn}`) }
  const rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 })
  const light = c => { const [r, g, b] = rgb(c); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05) }
  try {
    await until(() => document.querySelector('h1'))
    // The pointer cannot be moved from here: the same rules once more, for a class instead of :hover
    const css = [...document.styleSheets].flatMap(s => [...s.cssRules]).map(r => r.cssText).filter(t => t.includes('.btn') && t.includes(':hover')).join('\n').replaceAll(':hover', '.under')
    document.head.append(Object.assign(document.createElement('style'), { textContent: css }))
    for (const mode of ['one', 'two']) {
      for (const kind of ['', 'go', 'bad']) {
        const b = Object.assign(document.createElement('button'), { className: `btn ${kind} under`, textContent: 'x' })
        document.querySelector('.page').append(b)
        const { backgroundColor, color } = getComputedStyle(b), c = contrast(backgroundColor, color)
        await log(`${c >= 3 ? 'ok  ' : 'FAIL'} ${mode} ${kind || 'plain'} under the pointer: contrast ${c.toFixed(1)}`)
        b.remove()
      }
      [...document.querySelectorAll('button')].find(b => /^Switch to/.test(b.dataset.tip ?? '')).click(); await sleep(400)
    }
  } catch (e) { await log(`FAIL ${e.message}`) }
  await log('DONE'); await invoke('quit_app')
})()
