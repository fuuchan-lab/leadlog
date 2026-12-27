import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeError, isNetworkError, needsUserGesture } from './errors.ts'

test('通信できない時の失敗（fetch の TypeError・Google のスクリプトを読めない）は通信エラー', () => {
  assert.equal(isNetworkError(new TypeError('Failed to fetch')), true)
  assert.equal(isNetworkError(new Error('google-identity-not-loaded')), true)
})

test('認証の失敗・ユーザーの中止・サーバーのエラーは通信エラーではない（ログイン状態を消してよい）', () => {
  assert.equal(isNetworkError(new Error('drive-request-failed-401')), false)
  assert.equal(isNetworkError(new Error('drive-request-failed-403')), false)
  assert.equal(isNetworkError(new Error('popup_closed')), false)
  assert.equal(isNetworkError(new Error('access_denied')), false)
  assert.equal(isNetworkError('string'), false)
  assert.equal(isNetworkError(null), false)
})

test('describeError は名前とメッセージ、位置情報のエラーはコードとメッセージにする', () => {
  assert.equal(describeError(new Error('boom')), 'Error: boom')
  assert.equal(describeError({ code: 1, message: 'User denied Geolocation' }), '1: User denied Geolocation')
  assert.equal(describeError('x'), 'x')
})

test('ポップアップを開けない・Google が操作を求めた失敗は、次のタップで取り直す（ログアウトしない）', () => {
  for (const m of ['popup_failed_to_open', 'popup_closed', 'login_timeout', 'interaction_required', 'login_required', 'consent_required']) {
    assert.equal(needsUserGesture(new Error(m)), true, m)
  }
})

test('拒否・権限不足・サーバーのエラーは、操作を待っても直らないのでログアウトする', () => {
  assert.equal(needsUserGesture(new Error('access_denied')), false)
  assert.equal(needsUserGesture(new Error('drive_scope_not_granted')), false)
  assert.equal(needsUserGesture(new Error('drive-request-failed-403')), false)
  assert.equal(needsUserGesture(new TypeError('Failed to fetch')), false)
  assert.equal(needsUserGesture('popup_closed'), false)
})
