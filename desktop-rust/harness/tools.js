// Device Tools on a real phone. Runs inside the main window of a --features harness build.
//   harness/make-apk.sh <app.apk> && node harness/run.mjs --script tools.js --small <app.apk>
// Installs, opens and removes only the throwaway app from make-apk.sh. Presses volume up then down, and Home.
void (async () => {
  const invoke = window.__TAURI_INTERNALS__.invoke
  const log = line => invoke('harness_log', { line })
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const until = async (what, fn, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const check = async (name, fn) => {
    try { const detail = await fn(); await log(`ok   ${name}${detail === undefined ? '' : ' - ' + JSON.stringify(detail)}`) }
    catch (e) { await log(`FAIL ${name}: ${e?.message ?? e}`) }
  }
  const expect = (ok, what) => { if (!ok) throw new Error(what) }
  const refused = p => p.then(() => null, e => e.message)
  const PKG = 'com.droidwire.installtest'
  const DIR = '/storage/emulated/0/Download/droidwire-rust-test-tools'
  await until('bridge', () => window.droidwire)
  const api = window.droidwire
  const device = await until('phone', async () => { const r = await api.getDevices(); return r.active && r })
  const ctx = { transport: 'adb', serial: device.active }
  const has = async () => (await api.listApps(false, ctx)).some(a => a.pkg === PKG)

  await check('battery', async () => {
    const b = await api.batteryDetail(ctx)
    expect(b.level >= 0 && b.status !== 'Unknown' && b.voltageMv > 2500 && b.voltageMv < 4900, JSON.stringify(b))
    return b
  })
  await check('device details', async () => {
    const d = await api.deviceDetail(ctx)
    expect(d.model && d.manufacturer && Number(d.sdk) > 20 && d.serial === ctx.serial, 'incomplete')
    return { model: d.model, android: d.androidVersion }
  })
  await check('storage', async () => {
    const m = await api.storageDetail(ctx)
    expect(m.length && m.every(x => x.total > 0 && x.used + x.free <= x.total * 1.01), JSON.stringify(m))
    return m.map(x => x.mount)
  })
  await check('apps: own, and with system apps', async () => {
    const [own, all] = [await api.listApps(false, ctx), await api.listApps(true, ctx)]
    expect(all.length > own.length && all.every(a => a.apkPath.startsWith('/') && a.pkg), 'lists look wrong')
    return { own: own.length, all: all.length }
  })
  await check('unknown keys, packages and files are refused', async () => {
    expect(/Unsupported/.test(await refused(api.phoneAction('home; reboot', ctx))), 'key')
    expect(/Invalid/.test(await refused(api.launchApp('com.x;reboot', ctx))), 'package')
    expect(/no accessible launcher/.test(await refused(api.launchApp('com.droidwire.nothere', ctx))), 'missing app')
    expect(/Not an APK/.test(await refused(api.installApk('/etc/hosts', ctx))), 'file')
    expect(await refused(api.phoneAction('home', undefined)), 'no phone named')
  })
  await check('remote keys', async () => { for (const a of ['volumeUp', 'volumeDown']) await api.phoneAction(a, ctx) })

  const apk = window.__HARNESS_FILES__.small
  if (await has()) await log(`FAIL ${PKG} is already installed; remove it first`)
  else {
    let local
    await check('an APK on the phone is fetched and installed', async () => {
      await api.mkdir(DIR, ctx)
      await api.queueUpload(apk, DIR, 'test.apk', 'ul-h-apk', ctx)
      await until('upload', async () => (await api.jobsList()).find(j => j.id === 'ul-h-apk')?.state === 'completed')
      local = await api.pullFile(`${DIR}/test.apk`, 'test.apk', 'dl-h-apk', ctx)
      await api.installApk(local, ctx)
      expect(await has(), 'not listed afterwards')
    })
    await check('installing it again updates it', () => api.installApk(local, ctx))
    await check('a second fetch does not replace the first', async () => {
      const second = await api.pullFile(`${DIR}/test.apk`, 'test.apk', 'dl-h-apk2', ctx)
      expect(second !== local && second.endsWith('/test (1).apk'), second)
    })
    await check('a missing APK is an error', async () => expect(await refused(api.pullFile(`${DIR}/no.apk`, 'no.apk', 'dl-h-no', ctx)), 'resolved'))
    await check('the app opens', async () => {
      await api.phoneAction('wake', ctx)
      await api.launchApp(PKG, ctx)
      await log(`TOP ${PKG}`)
      await sleep(1500)
    })
    await check('Home leaves it', async () => { await api.phoneAction('home', ctx); await sleep(1500); await log(`NOT_TOP ${PKG}`); await sleep(1500) })
    await check('its APK can be exported', async () => {
      const app = (await api.listApps(false, ctx)).find(a => a.pkg === PKG)
      await api.pullFile(app.apkPath, `${PKG}.apk`, 'dl-h-export', ctx)
    })
    await log(`UNINSTALL ${PKG}`)
    await until('the app to be gone', async () => !(await has())).catch(e => log(`FAIL ${e.message}`))
    await check('test folder removed', () => api.deleteFile(DIR, ctx))
  }
  await log('DONE')
  await invoke('quit_app')
})()
