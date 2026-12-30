import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareOwner } from './dataOwner.ts'

const a = { email: 'a@example.com', folderId: 'F1' }

test('別のアカウントに切り替えたことを見分ける', () => {
  assert.equal(compareOwner(a, { email: 'b@example.com', folderId: 'F2' }), 'different')
  assert.equal(compareOwner(a, a), 'same')
})

test('ログインの前に登録したデータ・フォルダーを作り直した同じアカウントでは、消さない', () => {
  assert.equal(compareOwner(null, a), 'same')
  assert.equal(compareOwner(a, { email: 'A@Example.com', folderId: 'F9' }), 'same')
})

test('メールアドレスが分からなければ、決めつけない（確かめてから消す）', () => {
  assert.equal(compareOwner(a, { email: null, folderId: 'F2' }), 'unknown')
  assert.equal(compareOwner({ email: null, folderId: 'F1' }, a), 'same')
  assert.equal(compareOwner({ email: null, folderId: 'F1' }, { email: 'b@example.com', folderId: 'F2' }), 'unknown')
})
