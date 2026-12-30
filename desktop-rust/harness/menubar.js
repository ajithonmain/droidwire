// Runs inside the menu bar panel: proves it shows the mini UI and the phone.
void (async () => {
  const log = line => window.__TAURI_INTERNALS__.invoke('harness_log', { line })
  for (let i = 0; i < 100; i++) {
    const text = document.body.innerText.replace(/\s+/g, ' ')
    if (/Drop files to send/.test(text)) return log(`ok   menu bar panel shows the phone - ${JSON.stringify(text.slice(0, 90))}`)
    await new Promise(r => setTimeout(r, 200))
  }
  log(`FAIL menu bar panel content: ${document.body.innerText.slice(0, 120)}`)
})()
