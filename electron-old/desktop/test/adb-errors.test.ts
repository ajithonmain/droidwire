import { test } from 'node:test'
import assert from 'node:assert/strict'
import { meaningfulOutput, TransportLostError, transferError } from '../src/main/lib/adb-errors.ts'
import { classifyError, stateForFailure } from '../src/main/jobs/model.ts'

// Exact output observed on a Pixel 4a (Android 13) when the adb server was killed during `adb pull` (2026-10-11):
// the client exited non-zero having printed only a progress line.
const OBSERVED_DOWNLOAD_DROP = '[ 12%] /sdcard/DroidwireFixtures-F7/src/base-300MB.bin'

test('an adb client that dies with only progress output is a lost transport, and stays recoverable', () => {
  const err = transferError('pull', 1, null, OBSERVED_DOWNLOAD_DROP)
  assert.ok(err instanceof TransportLostError)
  assert.match(err.message, /connection to the phone ended/)
  const c = classifyError(err)
  assert.equal(c.code, 'device-disconnected')
  assert.equal(stateForFailure(c.code), 'interrupted')
})

test('progress repainted with carriage returns and a signal exit are the same case', () => {
  const err = transferError('pull', null, 'SIGKILL', '[  3%] /sdcard/a\r[  4%] /sdcard/a\r[  5%] /sdcard/a')
  assert.ok(err instanceof TransportLostError)
  assert.match(err.message, /stopped by SIGKILL/)
})

test('genuine adb errors are NOT treated as a lost transport and stay failed', () => {
  for (const real of [
    "adb: error: failed to copy '/sdcard/x' to '/Users/me/x': remote couldn't create file: Operation not permitted",
    "adb: error: failed to copy '/a' to '/b': remote write failed: Input/output error",
    "[ 40%] /sdcard/x\nadb: error: failed to copy '/sdcard/x' to '/Users/me/x': Permission denied",
    'adb: error: stat failed when trying to push to /sdcard/y: Input/output error',
  ]) {
    const err = transferError('push', 1, null, real)
    assert.ok(!(err instanceof TransportLostError), real)
    const c = classifyError(err)
    assert.notEqual(c.code, 'device-disconnected', real)
    assert.equal(stateForFailure(c.code), 'failed', real)
  }
})

test('a real error keeps its own text with the progress noise removed', () => {
  const out = '[  1%] /sdcard/x\n[  2%] /sdcard/x\nadb: error: failed to copy: No space left on device'
  assert.equal(meaningfulOutput(out), 'adb: error: failed to copy: No space left on device')
  assert.equal(classifyError(transferError('pull', 1, null, out)).code, 'no-space')
})

test('the lost-transport marker does not leak into ordinary errors', () => {
  assert.equal(classifyError(new Error('boom')).code, 'unknown')
  assert.equal(classifyError(Object.assign(new Error('x'), { transportLost: false })).code, 'unknown')
})
