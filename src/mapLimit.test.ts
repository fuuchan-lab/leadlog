import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chunkText } from './excelPackage.ts'
import { mapLimit } from './mapLimit.ts'

test('同時に動く数を守り、結果は元の順に返す', async () => {
  let active = 0
  let most = 0
  const out = await mapLimit([30, 5, 20, 1], 2, async (ms) => {
    most = Math.max(most, ++active)
    await new Promise((r) => setTimeout(r, ms))
    active--
    return ms * 2
  })
  assert.deepEqual(out, [60, 10, 40, 2])
  assert.equal(most, 2)
})

test('2つ分の長さの文字（𠮷など）の途中では分けない', () => {
  const chunks = chunkText('ab𠮷野家', 3)
  assert.deepEqual(chunks, ['ab', '𠮷野', '家'])
  assert.equal(chunkText('𠮷', 1).join(''), '𠮷')
})
