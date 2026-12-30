import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SettleRegistry } from '../src/renderer/lib/settle.ts'

test('an upload promise settles on success, failure, cancellation and dismissal', async () => {
  const reg = new SettleRegistry()
  const outcomes = ['ok', 'failed', 'cancelled', 'dismissed'].map(id => ({ id, promise: reg.wait(id) }))
  reg.settle('ok', true)
  reg.settle('failed', false)
  reg.settle('cancelled', false)
  reg.settle('dismissed', false)
  const results = await Promise.race([
    Promise.all(outcomes.map(o => o.promise)),
    new Promise<'hung'>(r => setTimeout(() => r('hung'), 500)),
  ])
  assert.deepEqual(results, [true, false, false, false])
  assert.equal(reg.pending, 0)
})

test('settling twice keeps the first outcome and unknown ids are harmless', async () => {
  const reg = new SettleRegistry()
  const p = reg.wait('u1')
  reg.settle('u1', false)
  reg.settle('u1', true)
  reg.settle('nope', true)
  assert.equal(await p, false)
})
