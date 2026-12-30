// The contact list with made-up people: nothing is read from or written to the phone, and no call is made.
//   node harness/run.mjs --script people.js
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const until = async (what, fn, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 60))) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => { try { await fn(); await log(`ok   ${name}`) } catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) } }
  const real = await until('bridge', () => window.droidwire)
  const dialled = []
  let state = 'idle'
  const people = Array.from({ length: 1500 }, (_, i) => ({ name: `Person ${String(i).padStart(4, '0')}`, starred: false, numbers: [{ number: `+49 30 ${10000 + i}`, label: 'Mobile' }] }))
  people.push({ name: 'Ada Lovelace', starred: true, numbers: [{ number: '+49 151 2345', label: 'Mobile' }, { number: '030 99', label: 'Work' }] })
  const made = { contacts: async () => people, callState: async () => state, callAction: async (action, number) => { dialled.push([action, number].join(' ')); state = action === 'dial' ? 'active' : 'idle' } }
  window.droidwire = new Proxy(real, { get: (t, k) => made[k] ?? t[k] })
  const rows = () => [...document.querySelectorAll('.person')]
  const type = (box, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, v); box.dispatchEvent(new Event('input', { bubbles: true })) }
  await check('the list: favourite first, one row per number', async () => {
    ;(await until('page', () => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Calls'))).click()
    await until('rows', () => rows().length === 1502)
    if (!/Ada Lovelace/.test(rows()[0].innerText) || !/Work/.test(rows()[1].innerText)) throw new Error(rows()[0].innerText)
  })
  await invoke('harness_shot', { name: 'people.tiff' }).catch(() => {})
  await check('search by name and by number, then call that number', async () => {
    const box = document.querySelector('[aria-label="Search contacts"]')
    type(box, 'person 0007'); await until('one by name', () => rows().length === 1)
    type(box, '1512345'); await until('Ada by number', () => rows().length === 2 && /Ada/.test(rows()[0].innerText))
    rows()[1].querySelector('button').click()
    await until('dialled', () => dialled.length)
    if (dialled[0] !== 'dial 030 99') throw new Error(dialled[0])
  })
  await check('while calling: hang up, no second call', async () => {
    const end = await until('Hang Up', () => [...document.querySelectorAll('.page button')].find(b => b.textContent === 'Hang Up'))
    if (rows().some(r => !r.querySelector('button').disabled)) throw new Error('can call twice')
    await invoke('harness_shot', { name: 'calling.tiff' }).catch(() => {})
    end.click()
    await until('ended', () => dialled[1]?.startsWith('end'))
  })
  await log('DONE')
  invoke('quit_app')
})()
