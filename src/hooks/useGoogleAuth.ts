import { useCallback, useEffect, useRef, useState } from 'react'
import { isBusy } from '../busy.ts'
import { clearLocalData } from '../clearLocalData.ts'
import { compareOwner, loadOwner, OWNER_KEY, saveOwner, type DataOwner } from '../dataOwner.ts'
import { countUnsynced } from '../db.ts'
import { describeError, isNetworkError, needsUserGesture } from '../errors.ts'
import type { Vars } from '../i18n/context.ts'
import type { MessageKey } from '../i18n/messages.ts'
import { useI18n } from '../i18n/useI18n.ts'
import { isSettingsDirty } from '../settings.ts'
import { clearSyncIndex } from '../syncIndex.ts'
import {
  clearToken,
  driveConfig,
  ensureFolder,
  fetchUserInfo,
  getAccessToken,
  hasSession,
  isDriveConfigured,
  setLoginHint,
  setSession,
  signOutDrive,
  restoreStoredToken,
} from '../drive.ts'

export interface DriveAccount {
  email: string | null
  name: string | null
  avatarUrl: string | null
  folderId: string
}

/** 画面に出すお知らせ。文言は表示時に言語に合わせて作る */
export interface Notice {
  kind: 'ok' | 'error'
  key: MessageKey
  vars?: Vars
  /** 原因の切り分け用の詳細（スマホなど、開発者ツールを使えない環境で分かるように画面に出す） */
  detail?: string
}

// 開発時の StrictMode で復元処理が2回走らないようにする
let restoreStarted = false

const ACCOUNT_KEY = 'leadlog-drive-account'

/** 前回ログインできた時のアカウント情報。電波がない状態で開いた時に、ログイン中として表示するために保存しておく */
function loadCachedAccount(): DriveAccount | null {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY)
    return raw ? (JSON.parse(raw) as DriveAccount) : null
  } catch {
    return null
  }
}

/** 前回ログインしたアカウントのメールアドレス（起動してすぐ、ログインの復元を待たずに使うため） */
export function cachedAccountEmail(): string | null {
  return loadCachedAccount()?.email ?? null
}

function saveCachedAccount(account: DriveAccount | null) {
  try {
    if (account) localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account))
    else localStorage.removeItem(ACCOUNT_KEY)
  } catch {
    // 保存できなくても、ログイン自体には影響しない
  }
}

/** 切り替えて読み込み直した後に、「切り替えました」を出すための印 */
const SWITCHED_KEY = 'leadlog-switched'

/** 端末のデータの持ち主。覚える前から使っている端末では、ログイン中のアカウントを持ち主とする */
const currentOwner = () => loadOwner() ?? loadCachedAccount()

/** ログアウト・切り替えの前に、端末に残るデータの持ち主を覚えておく */
function rememberOwner(next?: DataOwner) {
  const before = currentOwner()
  try {
    // メールアドレスを取れなかった時は、分かっているものを残す（次に切り替えた時に見分けるため）
    if (next) saveOwner({ ...next, email: next.email ?? before?.email ?? null })
    else if (before) saveOwner(before)
  } catch {
    // localStorage を使えない時は、ログインの状態も残らない
  }
}

export function useGoogleAuth() {
  const { t } = useI18n()
  const [account, setAccount] = useState<DriveAccount | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  /** 電波がなくて、前回のログイン状態を保ったまま開いている（ネットが戻ったら再接続する） */
  const offlineRestored = useRef(false)
  /**
   * 前回のログインのトークンが切れていて、アプリを開いた時に無言で取り直せなかった（ブラウザが操作なしのポップアップを止めるため）。
   * ログアウトはせず、前回のアカウントのまま表示し、次に画面をタップした時に取り直す。取り直すまで同期はしない
   */
  const [needsReauth, setNeedsReauth] = useState(false)

  /** ログインの処理の番号。途中でログアウト・アカウントの切り替えをしたら、前の処理の結果は使わない */
  const generation = useRef(0)

  const say = useCallback((n: Notice) => {
    setNotice(n)
    // 成功のお知らせだけ自動で消す。失敗は、ログイン画面から戻ってきた時にも読めるよう、閉じるまで残す
    if (n.kind === 'ok') setTimeout(() => setNotice((cur) => (cur === n ? null : cur)), 8000)
  }, [])

  /** ログインしてドライブのフォルダーを確保する。成功したら true */
  const connect = useCallback(
    async (prompt: string | null = null, restoring = false, reauth = false): Promise<boolean> => {
      if (!isDriveConfigured()) {
        say({ kind: 'error', key: 'notice.noClientId' })
        return false
      }
      const mine = ++generation.current
      setConnecting(true)
      // 前回のアカウントを Google に伝えて、アカウントを選ぶ画面を飛ばす（選び直す時は伝えない）
      setLoginHint(prompt === 'select_account' ? null : (loadCachedAccount()?.email ?? null))
      try {
        if (restoring) {
          // 前回のトークンが有効ならそれを使う（サードパーティCookieを止めるブラウザでは無言の再取得が失敗するため）
          if (!restoreStoredToken()) await getAccessToken(false)
        } else {
          await getAccessToken(true, prompt)
        }
        const folderId = await ensureFolder()
        const info = await fetchUserInfo()
        if (mine !== generation.current) return false
        // 名前などを取れなかった時（通信の失敗）は、同じアカウントなら前回のものを残す
        const before = loadCachedAccount()
        const same = before?.folderId === folderId ? before : null
        const next = {
          email: info.email ?? same?.email ?? null,
          name: info.name ?? same?.name ?? null,
          avatarUrl: info.picture ?? same?.avatarUrl ?? null,
          folderId,
        }
        // 別のアカウントに切り替えた時は、前のアカウントのデータをこの端末から消してから始める
        const owner = compareOwner(currentOwner(), next)
        if (owner !== 'same') {
          const unsynced = await countUnsynced()
          if (mine !== generation.current) return false
          // 消すと失われるもの（未送信・入力の途中）がある時と、同じアカウントかどうか分からない時は、確かめる
          const risky = owner === 'unknown' || unsynced > 0 || isSettingsDirty() || isBusy()
          if (risky && !confirm(t('account.confirmClear', { n: unsynced, email: currentOwner()?.email ?? '-' }))) {
            rememberOwner()
            signOutDrive()
            saveCachedAccount(null)
            offlineRestored.current = false
            setNeedsReauth(false)
            setAccount(null)
            say({ kind: 'error', key: 'notice.switchCancelled' })
            return false
          }
          // 消し終わるまで、持ち主は前のアカウントのままにする（途中で閉じても、次のログインで消し直す）
          await clearLocalData()
          setSession(true)
          saveCachedAccount(next)
          saveOwner(next)
          sessionStorage.setItem(SWITCHED_KEY, '1')
          location.reload()
          // 読み込み直すまで、この画面では何もしない
          return await new Promise<boolean>(() => {})
        }
        setSession(true)
        saveCachedAccount(next)
        rememberOwner(next)
        offlineRestored.current = false
        setNeedsReauth(false)
        setAccount(next)
        return true
      } catch (e) {
        if (mine !== generation.current) return false
        // 電波がないだけなら、ログインを取り消さない。前回のアカウントのまま開き、ネットが戻ったら再接続する
        const cached = loadCachedAccount()
        if (restoring && cached && (isNetworkError(e) || navigator.onLine === false)) {
          offlineRestored.current = true
          setAccount(cached)
          return true
        }
        // トークンが切れていて、操作がないために取り直せなかっただけなら、ログアウトしない。次のタップで取り直す
        if (restoring && cached && needsUserGesture(e)) {
          setNeedsReauth(true)
          setAccount(cached)
          return true
        }
        // タップで取り直そうとした時に通信できなかっただけなら、ログアウトしない。次のタップでもう一度試す
        if (reauth && cached && (isNetworkError(e) || navigator.onLine === false)) return false
        setNeedsReauth(false)
        setAccount(null)
        setSession(false)
        clearToken()
        if (!restoring) {
          console.error('[login]', e)
          // ログイン画面を閉じた・完了しなかった場合は、専用の文言にする（原因の詳細も付ける）
          const message = e instanceof Error ? e.message : ''
          const incomplete = message === 'popup_closed' || message === 'login_timeout' || message === 'popup_failed_to_open'
          // ドライブへのアクセスが許可されていない（確認画面でチェックを外した・API が有効でない）場合は、専用の案内にする
          const noDrive = message === 'drive_scope_not_granted' || /insufficient(Permissions|Scopes)|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(message)
          const apiOff = /accessNotConfigured|SERVICE_DISABLED/.test(message)
          const key = noDrive ? 'notice.driveNotGranted' : apiOff ? 'notice.driveApiOff' : incomplete ? 'notice.loginIncomplete' : 'notice.loginFailed'
          say({ kind: 'error', key, detail: describeError(e) })
        }
        return false
      } finally {
        if (mine === generation.current) setConnecting(false)
        // 待っている間にログアウトした時は、後から届いたトークンを残さない
        else if (!hasSession()) clearToken()
      }
    },
    [say, t],
  )

  useEffect(() => {
    if (restoreStarted) return
    restoreStarted = true
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (isDriveConfigured() && hasSession()) void connect(null, true)
  }, [connect])

  // 切り替えて読み込み直した後の知らせ。別のタブでアカウントを切り替えた時は、このタブも読み込み直す
  // （前のアカウントの内容を持ったままだと、切り替え先に混ざってしまう）
  useEffect(() => {
    if (sessionStorage.getItem(SWITCHED_KEY)) {
      sessionStorage.removeItem(SWITCHED_KEY)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      say({ kind: 'ok', key: 'notice.switched' })
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === OWNER_KEY && e.oldValue && e.newValue && compareOwner(JSON.parse(e.oldValue), JSON.parse(e.newValue)) !== 'same') {
        location.reload()
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [say])

  // ネットが戻ったら、電波なしで開いた時のログイン状態を、本当のログイン（トークンの再取得）に切り替える
  useEffect(() => {
    const onOnline = () => {
      if (offlineRestored.current && hasSession()) void connect(null, true)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [connect])

  // トークンの取り直しを待っている間は、次に画面をタップした時に取り直す。
  // ポップアップはユーザーの操作の直後にしか開けないので、click（タッチでも操作として扱われる）の中で、await を挟まずに呼ぶ。
  // 許可済みなら Google の画面は開いてすぐ閉じる
  useEffect(() => {
    if (!needsReauth) return
    let trying = false
    const onClick = () => {
      if (trying || !navigator.onLine) return
      trying = true
      // 「取り直し待ち」は、取り直しが終わるまで解除しない（先に解除すると、トークンがないまま同期が始まって失敗する）。
      // 成功・ログアウトのどちらでも、connect の中で解除される
      void connect(null, false, true).finally(() => (trying = false))
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [needsReauth, connect])

  const login = useCallback(async () => {
    if (await connect()) {
      say({ kind: 'ok', key: 'notice.loggedIn', vars: { folder: driveConfig.folderName } })
    }
  }, [connect, say])

  /** 使っている間にトークンが切れた。前回のアカウントのまま、次に画面をタップした時に取り直す */
  const requireReauth = useCallback(() => setNeedsReauth(true), [])

  const signOut = useCallback(() => {
    generation.current++
    setConnecting(false)
    setLoginHint(null)
    rememberOwner()
    signOutDrive()
    clearSyncIndex()
    saveCachedAccount(null)
    offlineRestored.current = false
    setNeedsReauth(false)
    setAccount(null)
  }, [])

  const switchAccount = useCallback(async () => {
    rememberOwner()
    signOutDrive()
    clearSyncIndex()
    saveCachedAccount(null)
    offlineRestored.current = false
    setNeedsReauth(false)
    setAccount(null)
    if (await connect('select_account')) {
      say({ kind: 'ok', key: 'notice.switched' })
    }
  }, [connect, say])

  return { account, needsReauth, requireReauth, connecting, notice, dismissNotice: () => setNotice(null), login, signOut, switchAccount }
}

export type GoogleAuth = ReturnType<typeof useGoogleAuth>
