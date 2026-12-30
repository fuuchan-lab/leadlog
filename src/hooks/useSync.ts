import { useCallback, useEffect, useRef, useState } from 'react'
import { DeviceLimitError } from '../devices.ts'
import { describeError, needsUserGesture } from '../errors.ts'
import { syncNow } from '../sync.ts'

export type SyncStatus = 'idle' | 'syncing' | 'ok' | 'error' | 'offline' | 'limit'

const FOCUS_SYNC_INTERVAL = 60_000
/** 画面を開いている間、他の人の登録を取り込むために確認する間隔（前回の同期から1分以上たっていれば同期する） */
const POLL_INTERVAL = 20_000
/**
 * 送れなかった時（電波が弱くて途中で切れた等）に、送っていないリードや設定が残っていれば、やり直すまでの待ち時間。
 * 回を重ねるごとに少しずつ間を空け、最後は1分ごとに続ける（つながれば、ためておいた分をまとめて送る）
 */
export const RETRY_DELAYS = [5_000, 15_000, 30_000, 60_000]
export const retryDelay = (failures: number) => RETRY_DELAYS[Math.min(Math.max(failures, 1), RETRY_DELAYS.length) - 1]

/**
 * ログイン中、次のタイミングで Google ドライブと同期する。
 * - ログインした時、未同期のリードが増えた時（少し待ってまとめて）
 * - 画面に戻った時、オンラインに戻った時（前回から1分以上たっていれば）
 * - 画面を開いている間は1分ごと（同じアカウントで使っている他の人の登録を取り込むため）
 * - 「今すぐ同期」を押した時
 * 失敗した場合、送っていないリードや設定が残っていれば、少しずつ間を空けて自動でやり直す（RETRY_DELAYS）。
 * リード・名刺画像・設定の変更は、送れるまで端末に「未送信」として残るので、アプリを閉じても失われない。
 */
export function useSync(
  loggedIn: boolean,
  unsyncedCount: number,
  /** 共通の設定に、ドライブへ反映していない変更があるか */
  settingsDirty: boolean,
  reload: () => Promise<void>,
  /** 同期が終わるたびに呼ぶ（設定の表示を、保存内容に合わせ直すため） */
  onSynced: () => void,
  /** 初めて使う時の既定の設定（顧客の種類の名前）の言語 */
  lang: 'ja' | 'en',
  /** ログインの期限が切れ、画面をタップしてもらわないと取り直せない時に呼ぶ */
  onAuthExpired: () => void,
) {
  const [status, setStatus] = useState<SyncStatus>('idle')
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null)
  /** 直近の同期が失敗した時の、原因の詳細 */
  const [error, setError] = useState<string | null>(null)
  const lastRunRef = useRef(0)
  /** 続けて失敗した回数（やり直すまでの待ち時間を決める。送れたら 0 に戻す） */
  const [failures, setFailures] = useState(0)
  /** ログインしてから、最初の同期が終わったか（終わるまでは、画面のデータがまだ古いかもしれない） */
  const [settled, setSettled] = useState(false)

  const run = useCallback(async () => {
    // 電波がない間は同期を試さない（リードは端末に残り、ネットが戻ったら同期する）
    if (navigator.onLine === false) {
      setStatus('offline')
      setSettled(true)
      return
    }
    lastRunRef.current = Date.now()
    setStatus('syncing')
    try {
      const result = await syncNow(lang)
      // 取り込んだ時だけでなく、送った時も読み直す（「未送信」の表示を消すため）
      if (result.changedLocal || result.uploaded > 0) await reload()
      onSynced()
      setLastSyncAt(Date.now())
      setError(null)
      setFailures(0)
      setStatus('ok')
    } catch (e) {
      console.error('[sync]', e)
      // 途中まで取り込んだ分を画面に出す（古い内容のまま編集されないように）
      await reload().catch(() => {})
      // 使っている間にログインの期限が切れた。繰り返しても取り直せないので、次のタップで取り直してもらう
      if (needsUserGesture(e)) onAuthExpired()
      setError(describeError(e))
      setFailures((n) => n + 1)
      setStatus(e instanceof DeviceLimitError ? 'limit' : 'error')
    } finally {
      setSettled(true)
    }
  }, [reload, onSynced, lang, onAuthExpired])

  // ログイン直後に同期
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (loggedIn) void run()
    // ログアウトしたら、次のログインでまた最初の同期を待つ
    else setSettled(false)
  }, [loggedIn, run])

  // 未同期のリードや設定の変更ができたら、少し待ってからまとめて同期
  const pending = unsyncedCount + (settingsDirty ? 1 : 0)
  useEffect(() => {
    if (!loggedIn || pending === 0) return
    const id = setTimeout(() => void run(), 1500)
    return () => clearTimeout(id)
    // 同期の間にもう一度直した時は件数が変わらないので、同期が終わるたびにも確かめる（lastSyncAt）
  }, [loggedIn, pending, run, lastSyncAt])

  // 送れなかった時は、送っていない分が残っている間、少しずつ間を空けてやり直す
  // （端末の上限で同期できない時は、やり直しても同じなので続けない）
  useEffect(() => {
    if (!loggedIn || status !== 'error' || pending === 0 || failures === 0) return
    const id = setTimeout(() => void run(), retryDelay(failures))
    return () => clearTimeout(id)
  }, [loggedIn, status, pending, failures, run])

  // 画面に戻った時・オンラインに戻った時
  useEffect(() => {
    if (!loggedIn) return
    const trigger = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRunRef.current > FOCUS_SYNC_INTERVAL) {
        void run()
      }
    }
    const onOnline = () => void run()
    const onOffline = () => setStatus('offline')
    const poll = setInterval(trigger, POLL_INTERVAL)
    document.addEventListener('visibilitychange', trigger)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      clearInterval(poll)
      document.removeEventListener('visibilitychange', trigger)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [loggedIn, run])

  return {
    status: loggedIn ? status : 'idle',
    lastSyncAt,
    error,
    syncNow: run,
    /** ログインした後、ドライブのデータをまだ取り込み終えていない（最初の同期の途中） */
    loading: loggedIn && !settled,
  }
}

export type SyncState = ReturnType<typeof useSync>
