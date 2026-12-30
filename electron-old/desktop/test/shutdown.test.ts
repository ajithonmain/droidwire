import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createShutdownSequence } from '../src/main/lib/shutdown.ts'

test('repeated quit requests share a single ordered cleanup run and wait for the helper', async () => {
  const calls: string[] = []
  let release!: () => void
  const helper = new Promise<void>(resolve => { release = resolve })
  const stop = createShutdownSequence([
    async () => { calls.push('helper'); await helper },
    () => { calls.push('jobs') },
    () => { calls.push('transfers') },
  ], () => assert.fail('no error expected'))
  const first = stop()
  assert.equal(stop(), first)
  await Promise.resolve()
  assert.deepEqual(calls, ['helper'])
  release()
  await first
  await stop()
  assert.deepEqual(calls, ['helper', 'jobs', 'transfers'])
})

test('sync, async and diagnostic errors cannot skip later cleanup or repeat it', async () => {
  const failures: unknown[] = []
  let finalRuns = 0
  const stop = createShutdownSequence([
    () => { throw new Error('sync') },
    async () => { throw new Error('async') },
    () => { finalRuns++ },
  ], error => { failures.push(error); throw new Error('logger unavailable') })
  await Promise.all([stop(), stop()])
  await stop()
  assert.equal(failures.length, 2)
  assert.equal(finalRuns, 1)
})
