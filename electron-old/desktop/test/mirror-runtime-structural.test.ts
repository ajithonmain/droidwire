// DELIBERATELY NOT RUN against the old code. Until the default `shell = adbShell` is removed from
// readTrustedIdentity, calling it without a shell would reach the REAL adb. Run this file only after
// the production default has been removed and the parameter is mandatory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readTrustedIdentity } from '../src/main/lib/mirror-runtime.ts'

test('readTrustedIdentity has no default shell: omitting it rejects with a TypeError (shell is not a function)', async () => {
  const withoutShell = readTrustedIdentity as unknown as (
    serial: string,
    otherHardwareIds: readonly string[],
    signal: AbortSignal,
  ) => Promise<unknown>
  const controller = new AbortController()
  await assert.rejects(withoutShell('SERIAL-1', [], controller.signal), (e: unknown) => e instanceof TypeError)
})
