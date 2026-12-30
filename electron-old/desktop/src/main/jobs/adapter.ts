import type { DeviceContext } from '@droidwire/shared'
import type { JobTransport } from './runner.ts'
import { trustedSerial } from './model.ts'
import { spawn } from 'node:child_process'
import { adbShell, getAdbBinary, hardwareSerial, modelName, moveNoClobberAdb, statRemoteFile } from '../adb-transport.ts'
import { createChecksumTransport } from './checksum-transport.ts'
import { transportFor } from '../device-manager.ts'
import { shQuote } from '../lib/shell.ts'
import { posixBase, posixDir } from '../lib/paths.ts'

// Binds the job runner to the real transports. Identity comes from the phone's
// own hardware serial, so a Wi-Fi reconnect (new ip:port) is still the same
// phone and a re-used port that now belongs to another phone is not.
// zipPull is injected because it needs the zip orchestration in ipc/transfers.

const noClobberCache = new Map<string, boolean>()

/** Does this phone's `mv` have -n? Read from its usage text; nothing is written to the phone. */
async function noClobberSupported(serial: string): Promise<boolean> {
  const cached = noClobberCache.get(serial)
  if (cached !== undefined) return cached
  const usage = await adbShell(serial, 'mv --help 2>&1; mv 2>&1; true', { timeout: 10_000 }).catch(() => '')
  const ok = /usage:\s*mv\s*\[-[A-Za-z]*n/i.test(usage) || /-n\s+(?:Don'?t|Do not)\s+(?:overwrite|clobber)/i.test(usage)
  noClobberCache.set(serial, ok)
  return ok
}

export function realJobTransport(zipPull: JobTransport['zipPull']): JobTransport {
  return {
    async identify(ctx) {
      if (ctx.transport !== 'adb') return { id: null, label: ctx.serial } // MTP has no stable serial exposed here
      const [raw, model] = await Promise.all([hardwareSerial(ctx.serial).catch(() => null), modelName(ctx.serial).catch(() => '')])
      const hw = trustedSerial(raw)
      return { id: hw ? `adb:hw:${hw}` : null, label: model || ctx.serial }
    },

    async connected() {
      // Read-only: does not touch the UI's active-device selection
      const devices = await transportFor('adb').getDevices()
      const out: Array<{ ctx: DeviceContext; id: string | null; label: string }> = []
      for (const d of devices) {
        const ctx: DeviceContext = { transport: 'adb', serial: d.serial }
        const hw = trustedSerial(await hardwareSerial(d.serial).catch(() => null))
        out.push({ ctx, id: hw ? `adb:hw:${hw}` : null, label: d.name })
      }
      return out
    },

    async statRemote(ctx, remotePath) {
      if (ctx.transport === 'adb') return statRemoteFile(ctx.serial, remotePath)
      const t = transportFor(ctx.transport)
      const entries = await t.listFiles(ctx.serial, posixDir(remotePath))
      const hit = entries.find(e => e.name === posixBase(remotePath) && e.type === 'file')
      return hit ? { size: hit.size, mtime: hit.modified } : null
    },

    pull: (ctx, remote, local, o) => transportFor(ctx.transport).pullFile(ctx.serial, remote, local, { signal: o.signal, onProgress: o.onProgress }),
    push: (ctx, local, remote, o) => transportFor(ctx.transport).pushFile(ctx.serial, local, remote, { signal: o.signal, onProgress: o.onProgress }),
    async canMoveNoClobber(ctx) {
      if (ctx.transport !== 'adb') return false // MTP has no no-clobber move
      return noClobberSupported(ctx.serial)
    },

    async moveNoClobber(ctx, from, to) {
      if (ctx.transport !== 'adb') return 'unsupported'
      return moveNoClobberAdb(ctx.serial, from, to)
    },

    async removeRemote(ctx, remotePath) {
      if (ctx.transport === 'adb') await adbShell(ctx.serial, `rm -f ${shQuote(remotePath)}`, { timeout: 15_000 })
      else await transportFor(ctx.transport).deleteFile(ctx.serial, remotePath)
    },

    zipPull,

    // Real defaults live only here: Droidwire's resolved adb, the parent environment, real timers. Unused unless a
    // job carries a non-off verify policy (default off).
    checksum: createChecksumTransport({
      spawn: (executable, args, env) => spawn(executable, args, { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }),
      executable: getAdbBinary,
      env: () => ({ ...process.env }),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: handle => clearTimeout(handle as NodeJS.Timeout),
    }),
  }
}
