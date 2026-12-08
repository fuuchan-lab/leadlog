import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retryDelay } from './useSync.ts'

test('送れなかった時のやり直しは、少しずつ間を空け、最後は1分ごと', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 10].map(retryDelay), [5_000, 15_000, 30_000, 60_000, 60_000, 60_000])
})
