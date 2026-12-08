import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emailHash, isAdFreeAccount } from './adsense.ts'

// 認定のアドレスは公開のリポジトリに書かないので、ここでは照らし合わせの仕組みだけを確かめる
test('メールアドレスは、大文字・前後の空白を区別せずに照らし合わせる', async () => {
  assert.equal(await emailHash(' Name@Example.COM '), await emailHash('name@example.com'))
  // printf '%s' 'name@example.com' | sha256sum と同じ値になる（認定のアドレスを足す時の手順の確認）
  assert.equal(await emailHash('name@example.com'), '7b17fb0bd173f625b58636fb796407c22b3d16fc78302d79f0fd30c2fc2fc068')
  assert.equal(await emailHash(''), null)
  assert.equal(await emailHash(null), null)
})

test('認定されていないアカウントでは、広告を出す', async () => {
  assert.equal(await isAdFreeAccount('someone@example.com'), false)
  assert.equal(await isAdFreeAccount(null), false)
})
