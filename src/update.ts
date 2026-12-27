/**
 * アプリの更新。ホーム画面に追加したアプリやインストールしたアプリは、端末に保存した版で開くので、
 * 新しい版を配信しても、放っておくと古い版のまま使い続けることになる。
 * そこで、開いた時・画面に戻ってきた時・ネットが戻った時・1時間ごとに新しい版を確かめ、見つけたら読み込み直して切り替える。
 * ただし、入力や読み取りの途中で読み込み直すと内容が消えるので、その間は待ち、終わってから切り替える
 */
import { registerSW } from 'virtual:pwa-register'
import { requestApply, tryApply } from './busy.ts'

/** 新しい版を確かめる間隔の下限（画面に戻るたびに確かめても、通信が増えすぎないように） */
const CHECK_MIN_INTERVAL_MS = 5 * 60_000
/** 開きっぱなしの時に確かめる間隔 */
const CHECK_INTERVAL_MS = 60 * 60_000

/** 更新の仕組みを動かす（起動時に1回呼ぶ） */
export function startUpdates() {
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      requestApply(() => void updateSW(true))
    },
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return
      let last = Date.now()
      const check = (minInterval: number) => {
        if (registration.installing || !navigator.onLine || Date.now() - last < minInterval) return
        last = Date.now()
        void registration.update().catch(() => {})
      }
      setInterval(() => check(0), CHECK_INTERVAL_MS)
      // アプリを閉じずに裏に回していた時は、タイマーが止まっている。画面に戻ってきた時に確かめる
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return
        check(CHECK_MIN_INTERVAL_MS)
        tryApply()
      })
      window.addEventListener('online', () => check(CHECK_MIN_INTERVAL_MS))
    },
  })
}
