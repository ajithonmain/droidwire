import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatLeft } from '../src/renderer/lib/format.ts'

test('time left is coarse, readable, and absent when unknown', () => {
  const MB = 1048576
  assert.equal(formatLeft(100 * MB, 0), '')
  assert.equal(formatLeft(0, 5 * MB), '')
  assert.equal(formatLeft(2 * MB, 5 * MB), '<5s left')
  assert.equal(formatLeft(50 * MB, 10 * MB), '5s left')
  assert.equal(formatLeft(123 * MB, 10 * MB), '15s left')
  assert.equal(formatLeft(300 * MB, 10 * MB), '30s left')
  assert.equal(formatLeft(590 * MB, 10 * MB), '55s left', 'never rounds up into a minute it has not reached')
  assert.equal(formatLeft(1200 * MB, 10 * MB), '2m left')
  assert.equal(formatLeft(1250 * MB, 10 * MB), '2m 10s left')
  assert.equal(formatLeft(30_000 * MB, 10 * MB), '50m left')
  assert.equal(formatLeft(2048 * MB, 5 * MB), '6m 50s left')
  assert.equal(formatLeft(100_000 * MB, 10 * MB), '2h 47m left')
})
