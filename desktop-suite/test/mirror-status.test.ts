import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MirrorSessionStatus } from '@droidwire/shared'
import { acceptStatus, watchMirrorStatus } from '../src/renderer/lib/mirrorStatus.ts'

function status(generation: number, state: MirrorSessionStatus['state'] = 'idle'): MirrorSessionStatus {
  return { generation, sessionId: null, state, device: null, error: null, reason: null, startedAt: null, recording: 'off', recorded: null }
}

test('stale generations are dropped, newer ones accepted', () => {
  assert.equal(acceptStatus(null, status(3))?.generation, 3)
  assert.equal(acceptStatus(status(5), status(4)), null)
  assert.equal(acceptStatus(status(5), status(5)), null)
  assert.equal(acceptStatus(status(5), status(6))?.generation, 6)
})

test('watch: pushes during the snapshot read win over a stale snapshot, and cleanup unsubscribes', async () => {
  let push: (s: MirrorSessionStatus) => void = () => {}
  let subscribed = 0
  let unsubscribed = 0
  let resolveSnapshot: (s: MirrorSessionStatus) => void = () => {}
  const api = {
    mirrorStatus: () => new Promise<MirrorSessionStatus>(res => { resolveSnapshot = res }),
    onMirrorStatus: (cb: (s: MirrorSessionStatus) => void) => { subscribed++; push = cb; return () => { unsubscribed++ } },
  }
  const seen: number[] = []
  const stop = watchMirrorStatus(api, s => seen.push(s.generation), () => assert.fail('no error expected'))
  assert.equal(subscribed, 1)
  push(status(7, 'running'))
  resolveSnapshot(status(2))
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(seen, [7])
  stop()
  assert.equal(unsubscribed, 1)
  push(status(8))
  assert.deepEqual(seen, [7], 'nothing is delivered after cleanup')
})

test('watch: a snapshot that resolves after cleanup is ignored, and a failed snapshot reports once', async () => {
  let resolveSnapshot: (s: MirrorSessionStatus) => void = () => {}
  const seen: number[] = []
  const stop = watchMirrorStatus(
    { mirrorStatus: () => new Promise(res => { resolveSnapshot = res }), onMirrorStatus: () => () => {} },
    s => seen.push(s.generation), () => assert.fail('no error expected'))
  stop()
  resolveSnapshot(status(1))
  await Promise.resolve()
  assert.deepEqual(seen, [])
  let errors = 0
  watchMirrorStatus({ mirrorStatus: () => Promise.reject(new Error('x')), onMirrorStatus: () => () => {} }, () => {}, () => { errors++ })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(errors, 1)
})
