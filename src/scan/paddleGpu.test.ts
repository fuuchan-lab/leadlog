import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OrtSession } from './paddle.ts'
import { sameMap, withGpu, type GpuRun } from './paddleGpu.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const feeds = { x: { data: new Float32Array([1, 2]), dims: [1, 2] } }

function setup(gpuRun: GpuRun, mode: 'on' | 'try' = 'try', available = true) {
  const decided: string[] = []
  let cpuRuns = 0
  const cpu: OrtSession = {
    inputNames: ['x'],
    run: async () => {
      cpuRuns++
      await wait(40)
      return { out: { dims: [1, 2], data: new Float32Array([0.1, 0.9]) } }
    },
  }
  const det = withGpu(cpu, {
    mode,
    loadModel: async () => new Uint8Array(),
    onDecided: (m) => decided.push(m),
    load: async () => gpuRun,
    available: async () => available,
    trialDelay: 0,
  })
  return { det, decided, cpuRuns: () => cpuRuns }
}

const good: GpuRun = async () => ({ dims: [1, 2], data: new Float32Array([0.101, 0.9]) })

test('結果が同じで速ければ、2枚目から GPU を使う', async () => {
  const s = setup(good)
  await s.det.run(feeds)
  await wait(30)
  assert.deepEqual(s.decided, ['on'])
  await s.det.run(feeds)
  assert.equal(s.cpuRuns(), 1)
})

test('結果が違う・遅い・本物の GPU が無い時は、CPU のまま使う', async () => {
  const wrong = setup(async () => ({ dims: [1, 2], data: new Float32Array([0.9, NaN]) }))
  const slow = setup(async () => (await wait(60), good(new Float32Array(), [])))
  const none = setup(good, 'try', false)
  for (const s of [wrong, slow, none]) {
    await s.det.run(feeds)
    await wait(180)
    assert.deepEqual(s.decided, ['off'])
    await s.det.run(feeds)
    assert.equal(s.cpuRuns(), 2)
  }
})

test('GPU が途中で失敗したら、その回から CPU で計算する', async () => {
  const s = setup(async () => {
    throw new Error('device-lost')
  }, 'on')
  await wait(5)
  const out = await s.det.run(feeds)
  assert.equal(out.out.data.length, 2)
  assert.equal(s.cpuRuns(), 1)
  assert.deepEqual(s.decided, ['off'])
})

test('出力の比べ方', () => {
  assert.ok(sameMap([0.1, 0.2], [0.12, 0.2]))
  assert.ok(!sameMap([0.1, 0.2], [0.1]))
  assert.ok(!sameMap([0.1], [0.2]))
})
