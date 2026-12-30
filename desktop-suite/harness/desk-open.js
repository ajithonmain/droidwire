// Every app ends up in a window. Some ask for the whole desktop while they start; that is covered, and must be over quickly.
// Opens and closes apps, presses nothing in them.
//   node harness/run.mjs --script desk-open.js
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke, log = line => invoke('harness_log', { line }), sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  try {
    const api = await until('bridge', () => window.droidwire)
    const ctx = { transport: 'adb', serial: (await until('phone', async () => { const d = await api.getDevices(); return d.active && d })).active }
    await api.windowOpen({ pkg: null, name: 'Desktop', scale: 'normal', place: null }, ctx)
    const { apps } = await until('the apps', async () => { const d = await api.deskState(); return d?.ready && d }, 25000)
    await until('the picture', async () => (await api.phoneWindows()).some(w => w.state === 'open'))
    // Nothing that calls, takes pictures or starts recording by being opened
    const some = apps.filter(a => !/dialer|contacts|camera|recorder|messag|emergency|safety/i.test(a.pkg)).slice(0, 22)
    for (const app of some) {
      const seen = [], t = Date.now()
      try { await api.deskDo({ kind: 'start', app: app.id, another: false }) } catch (e) { await log(`--   ${app.pkg} refused`); continue }
      while (Date.now() - t < 2600) {
        const w = (await api.deskState()).windows.filter(w => w.pkg === app.pkg)
        const now = w.map(w => `${w.bounds[2] - w.bounds[0]}x${w.bounds[3] - w.bounds[1]}`).join('+')
        if (now && seen.at(-1)?.now !== now) seen.push({ at: Date.now() - t, now, full: w.some(w => w.visible && w.bounds[2] - w.bounds[0] >= 2560) })
        await sleep(15)
      }
      const large = seen.reduce((n, s, i) => n + (s.full ? (seen[i + 1]?.at ?? 2600) - s.at : 0), 0), flash = large > 300
      await log(`${seen.length ? flash ? 'FAIL' : 'ok  ' : '--  '} ${app.pkg} ${seen.map(s => `${s.at}ms ${s.now}`).join(', ') || 'opened no window'}${large ? `; covered for ${large}ms` : ''}`)
      for (const w of (await api.deskState()).windows) await api.deskDo({ kind: 'close', id: w.id }).catch(() => {})
      await until('closed', async () => !(await api.deskState()).windows.length, 4000).catch(() => {})
    }
    await api.windowClose((await api.phoneWindows())[0].id)
    await until('closed', async () => !(await api.phoneWindows()).length)
  } catch (e) { await log(`FAIL ${e?.message ?? e}`) }
  await log('DONE'); await invoke('quit_app')
})()
