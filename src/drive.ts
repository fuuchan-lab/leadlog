/**
 * Googleログイン（Google Identity Services のトークン方式）と Google ドライブ操作。
 * CapLog と同じ方式: ログイン状態とアクセストークンを localStorage に保存し、
 * 再訪問時は有効なトークンを再利用、期限切れなら無言で再取得を試みる。
 */

import { checkAdsAllowlist } from './adsOff.ts'
import { createTokenWaiter } from './tokenWaiter.ts'

export const driveConfig = {
  // 保存先のフォルダー名。言語に関わらず同じ。同じアカウントでログインした全端末が、このフォルダーに集約する
  folderName: 'LeadLog',
  // 以前のバージョンで作られたフォルダー名。見つかったら、中のデータごと folderName に名前を変えて引き継ぐ
  legacyFolderNames: ['Exhibition_LeadLog'],
  // 公開されるクライアントID（秘密ではない）。Google Cloud のプロジェクト「LeadLog」の OAuth クライアント「LeadLog Web」。
  // 別のクライアントを使う場合は .env.local の VITE_GOOGLE_CLIENT_ID で上書きする。
  clientId:
    (import.meta.env?.VITE_GOOGLE_CLIENT_ID as string | undefined) ||
    '942895331241-pjiplv9bi1but307aia3ansjp2d71ro0.apps.googleusercontent.com',
  // userinfo.email が無いと、ログインしたアカウントのメールアドレスを受け取れない
  // （ログイン中の表示と、広告を出さない認定のアカウントの判定に使う）
  scope:
    'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email',
}

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

const TOKEN_KEY = 'leadlog-drive-token'
const SESSION_KEY = 'leadlog-drive-session'

let accessToken: string | null = null
/** メモリ上のアクセストークンの期限 (ms)。切れていたら、ユーザーの操作の直後に取り直すために使う */
let tokenExpiresAt = 0
let folderIdCache: string | null = null
/**
 * 前回ログインしたアカウントのメールアドレス。Google に伝えると、アカウントを選ぶ画面を飛ばせる
 * （Google にそのアカウントでログイン済みなら、ポップアップは開いてすぐ閉じる）
 */
let loginHint: string | null = null
/** ドライブへのアクセスのチェックを外された後は、次のログインで確認画面を必ず出す（チェックを入れ直せるように） */
let forceConsent = false

export function setLoginHint(email: string | null) {
  loginHint = email
}

export function isDriveConfigured(): boolean {
  return driveConfig.clientId.trim() !== '' && driveConfig.clientId.trim() !== 'YOUR_GOOGLE_CLIENT_ID'
}

export function hasSession(): boolean {
  try {
    return localStorage.getItem(SESSION_KEY) === '1'
  } catch {
    return false
  }
}

export function setSession(active: boolean) {
  try {
    if (active) localStorage.setItem(SESSION_KEY, '1')
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    // 保存できなくても、その回のログインは有効
  }
}

function storeToken(token: string, expiresInSeconds: string | number) {
  const ms = Number(expiresInSeconds) > 0 ? Number(expiresInSeconds) * 1000 : 55 * 60_000
  tokenExpiresAt = Date.now() + ms
  try {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ accessToken: token, expiresAt: tokenExpiresAt }))
  } catch {
    // トークンはメモリ上でも使える
  }
}

/** 前回保存した有効なトークンがあればメモリに戻して true を返す */
export function restoreStoredToken(): boolean {
  try {
    const raw = localStorage.getItem(TOKEN_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw) as { accessToken?: string; expiresAt?: number }
    if (!parsed.accessToken || !Number.isFinite(parsed.expiresAt)) return false
    if ((parsed.expiresAt as number) <= Date.now() + 30_000) return false
    accessToken = parsed.accessToken
    tokenExpiresAt = parsed.expiresAt as number
    return true
  } catch {
    return false
  }
}

export function clearToken() {
  accessToken = null
  tokenExpiresAt = 0
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    // 無視
  }
}

function isGisLoaded(): boolean {
  return typeof google !== 'undefined' && !!google.accounts?.oauth2
}

function waitForGis(timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (isGisLoaded()) resolve()
      else if (Date.now() - start > timeoutMs) reject(new Error('google-identity-not-loaded'))
      else setTimeout(tick, 100)
    }
    tick()
  })
}

/** ポップアップが閉じた通知のあと、トークンが届くのを待つ時間 */
const LOGIN_GRACE_MS = 8000
/** ログイン画面を開いたまま放置された時に、待ち続けない時間 */
const LOGIN_TIMEOUT_MS = 3 * 60_000

/**
 * アクセストークンを取得する。
 * 確認画面は、まだ許可していない時だけ Google が出す（prompt ''）。毎回 consent にすると、許可済みでも
 * ログインのたびにアカウント選択と確認画面を通ることになるため。アカウント切替は select_account。
 * ブラウザは、ユーザーの操作から離れたポップアップを止める (popup_failed_to_open)。そのため Google のスクリプトが
 * 読み込み済みなら、await を挟まずにその場で requestAccessToken を呼ぶ（呼び出し元も、操作の直後に呼ぶこと）。
 */
export function getAccessToken(interactive = true, promptOverride: string | null = null): Promise<string> {
  if (isGisLoaded()) return requestToken(interactive, promptOverride)
  return waitForGis().then(() => requestToken(interactive, promptOverride))
}

function requestToken(interactive: boolean, promptOverride: string | null): Promise<string> {
  // ポップアップが閉じた通知は、ログインが成功していても、スマホなどでトークンより先に届くことがある。
  // すぐ失敗にせず、猶予の間にトークンが届けば成功にする（詳しくは tokenWaiter.ts）
  const waiter = createTokenWaiter<string>({ graceMs: LOGIN_GRACE_MS, timeoutMs: LOGIN_TIMEOUT_MS })
  const client = google.accounts.oauth2.initTokenClient({
    client_id: driveConfig.clientId,
    scope: driveConfig.scope,
    callback: (res) => {
      if (res.error) {
        waiter.fail(res.error)
        return
      }
      // ログインの確認画面では、項目ごとにチェックを外して許可できる。ドライブへのアクセスが外されていたら失敗にする
      if (!google.accounts.oauth2.hasGrantedAllScopes(res, DRIVE_SCOPE)) {
        forceConsent = true
        waiter.fail('drive_scope_not_granted')
        return
      }
      accessToken = res.access_token
      forceConsent = false
      storeToken(res.access_token, res.expires_in)
      waiter.resolve(res.access_token)
    },
    // ログイン画面を閉じた・開けなかった場合など。これがないと処理が終わらず「接続中」のままになる
    error_callback: (err) => waiter.fail(err.type),
  })
  const prompt = promptOverride ?? (interactive && forceConsent ? 'consent' : '')
  // アカウントを選び直す時は、前回のアカウントを伝えない
  const hint = prompt === 'select_account' ? undefined : (loginHint ?? undefined)
  client.requestAccessToken(hint ? { prompt, login_hint: hint } : { prompt })
  return waiter.promise
}

/**
 * ボタンを押した直後に呼ぶ。トークンがまだ使えるならすぐ解決し、期限が近い・無いなら、その場で取り直す。
 * 時間のかかる処理（Excel の生成・フォルダー検索）の途中で期限切れに気づくと、そこからではポップアップを開けないため。
 */
export function ensureFreshToken(marginMs = 120_000): Promise<void> {
  if (accessToken && tokenExpiresAt > Date.now() + marginMs) return Promise.resolve()
  return getAccessToken(false).then(() => undefined)
}

let refreshing: Promise<string> | null = null

/** 1回の通信を待つ時間の上限。大きいファイルを送る時は、遅い回線（20KB/秒）でも送れるように延ばす */
const REQUEST_TIMEOUT_MS = 90_000
const SLOWEST_BYTES_PER_MS = 20

/**
 * 時間の上限付きの fetch（中身を受け取り終えるまでを含む）。電波が弱くて返事が来ないままになると、
 * 同期が終わらず、その後の同期も「今すぐ同期」も始まらなくなるため、あきらめて通信の失敗として扱う
 */
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const size = init.body instanceof Blob ? init.body.size : 0
  const abort = new AbortController()
  const timeout = new TypeError('drive-request-timeout')
  setTimeout(() => abort.abort(timeout), REQUEST_TIMEOUT_MS + size / SLOWEST_BYTES_PER_MS)
  try {
    return await fetch(url, { ...init, signal: abort.signal })
  } catch (e) {
    throw abort.signal.aborted ? timeout : e
  }
}

/** 続けて送りすぎた時（1秒に数件まで）の、やり直しの回数 */
const RATE_LIMIT_RETRIES = 5

async function driveFetch(url: string, init: RequestInit = {}, allowRetry = true, attempt = 0): Promise<Response> {
  const res = await fetchWithTimeout(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${accessToken}` },
  })
  if (res.status === 401 && allowRetry) {
    // 同時に何件も失敗しても、取り直しは1回だけにする
    refreshing ??= getAccessToken(false).finally(() => (refreshing = null))
    await refreshing
    return driveFetch(url, init, false, attempt)
  }
  if (!res.ok) {
    const reason = await errorReason(res)
    // 画像をたくさん送る時は、ドライブの回数の制限にかかることがある。断られただけで何も書かれていないので、間を空けて送り直す
    if (attempt < RATE_LIMIT_RETRIES && (res.status === 429 || (res.status === 403 && /rateLimitExceeded/i.test(reason)))) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 1000))
      return driveFetch(url, init, allowRetry, attempt + 1)
    }
    throw new Error(`drive-request-failed-${res.status}${reason}`)
  }
  return res
}

/**
 * Google の API のエラー応答から、原因（例: accessNotConfigured = Drive API が有効になっていない、
 * insufficientPermissions = ドライブへのアクセスが許可されていない）を取り出す。画面の「詳細」で原因が分かるように
 */
async function errorReason(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { errors?: { reason?: string }[]; status?: string; message?: string } }
    const reason = data.error?.errors?.[0]?.reason ?? data.error?.status
    const message = data.error?.message?.split('\n')[0]
    return reason ? ` ${reason}${message ? `: ${message.slice(0, 160)}` : ''}` : ''
  } catch {
    return ''
  }
}

const escapeQuery = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

/**
 * 指定の名前のフォルダーを探して ID を返す（なければ null）。
 * 複数の端末が同時に初めてログインして、同じ名前のフォルダーが2つできた場合も、
 * 全端末が同じもの（いちばん古いもの）を使うように、作成日時の順で選ぶ。
 */
async function findFolder(name: string): Promise<string | null> {
  const q = encodeURIComponent(
    `name='${escapeQuery(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
  )
  const list = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&orderBy=createdTime&spaces=drive`,
  )
  const { files } = (await list.json()) as { files?: { id: string }[] }
  return files && files.length > 0 ? files[0].id : null
}

/** アプリ用フォルダー(LeadLog)の ID を返す。なければ作る */
export async function ensureFolder(): Promise<string> {
  if (folderIdCache) return folderIdCache

  const current = await findFolder(driveConfig.folderName)
  if (current) return (folderIdCache = current)

  for (const legacyName of driveConfig.legacyFolderNames) {
    const legacy = await findFolder(legacyName)
    if (!legacy) continue
    try {
      await driveFetch(`https://www.googleapis.com/drive/v3/files/${legacy}?fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: driveConfig.folderName }),
      })
    } catch (e) {
      // 名前を変えられなくても、旧フォルダーのまま使い続ける（同期は止めない）
      console.error('[folder-rename]', e)
    }
    return (folderIdCache = legacy)
  }

  const created = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: driveConfig.folderName, mimeType: 'application/vnd.google-apps.folder' }),
  })
  return (folderIdCache = ((await created.json()) as { id: string }).id)
}

export interface UserInfo {
  email: string | null
  name: string | null
  picture: string | null
}

export async function fetchUserInfo(): Promise<UserInfo> {
  try {
    const res = await driveFetch('https://www.googleapis.com/oauth2/v2/userinfo')
    const data = (await res.json()) as { email?: string; name?: string; picture?: string }
    void checkAdsAllowlist(driveFetch, data.email) // 広告を出さない人なら、広告を消す
    return { email: data.email ?? null, name: data.name ?? null, picture: data.picture ?? null }
  } catch {
    return { email: null, name: null, picture: null }
  }
}

/** トークンを失効させ、保存済みのログイン状態を消す */
export function signOutDrive() {
  const token = accessToken
  setSession(false)
  folderIdCache = null
  clearToken()
  if (token && typeof google !== 'undefined' && google.accounts?.oauth2) {
    google.accounts.oauth2.revoke(token, () => {})
  }
}

export interface DriveFile {
  id: string
  name: string
  modifiedTime: string
  createdTime: string
}

/**
 * 指定した親フォルダーの中に、名前のフォルダーを探す。無ければ作る。
 * 展示会ごとの書き出し（Excel・名刺画像・JSONデータ）を、1つのフォルダーにまとめるのに使う
 */
export async function ensureSubfolder(parentId: string, name: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${escapeQuery(name)}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`,
  )
  const list = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&orderBy=createdTime&spaces=drive`,
  )
  const { files } = (await list.json()) as { files?: { id: string }[] }
  if (files && files.length > 0) return files[0].id
  const created = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
  })
  return ((await created.json()) as { id: string }).id
}

export interface DriveFolder {
  id: string
  name: string
}

/** 指定フォルダーの直下にあるサブフォルダー一覧（作った順）。書き出した展示会を選ぶのに使う */
export async function listSubfolders(parentId: string): Promise<DriveFolder[]> {
  const q = encodeURIComponent(`'${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`)
  const data = (await (
    await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&orderBy=createdTime desc&spaces=drive`)
  ).json()) as { files?: DriveFolder[] }
  return data.files ?? []
}

/** フォルダー内のファイルを全件取得する */
export async function listFolderFiles(folderId: string): Promise<DriveFile[]> {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`)
  const files: DriveFile[] = []
  let pageToken = ''
  do {
    const url =
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name,modifiedTime,createdTime)` +
      `&pageSize=1000&spaces=drive${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const data = (await (await driveFetch(url)).json()) as { files?: DriveFile[]; nextPageToken?: string }
    files.push(...(data.files ?? []))
    pageToken = data.nextPageToken ?? ''
  } while (pageToken)
  return files
}

/** フォルダー内の、指定の名前のファイルの ID（なければ null）。他の端末が撮った画像を必要な時だけ取りに行くのに使う */
export async function findFileId(folderId: string, name: string): Promise<string | null> {
  const q = encodeURIComponent(`'${folderId}' in parents and name='${escapeQuery(name)}' and trashed=false`)
  const data = (await (
    await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`)
  ).json()) as { files?: { id: string }[] }
  return data.files?.[0]?.id ?? null
}

/** ファイルの更新時刻。ほかの端末が書き換えていないかを、書く直前に確かめるのに使う */
export async function getModifiedTime(fileId: string): Promise<string> {
  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=modifiedTime`)
  return ((await res.json()) as { modifiedTime: string }).modifiedTime
}

/** ファイルをドライブのゴミ箱へ移す（30日以内なら、ドライブで元に戻せる）。すでに無ければ何もしない */
export async function trashFile(fileId: string): Promise<void> {
  try {
    await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    })
  } catch (e) {
    if (!(e instanceof Error && e.message.startsWith('drive-request-failed-404'))) throw e
  }
}

export async function downloadText(fileId: string): Promise<string> {
  return (await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).text()
}

export async function downloadBlob(fileId: string): Promise<Blob> {
  return (await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).blob()
}

export interface UploadParams {
  /** 指定すると既存ファイルの内容を更新する */
  id?: string
  name: string
  mimeType: string
  blob: Blob
  parentId: string
}

export async function uploadFile({ id, name, mimeType, blob, parentId }: UploadParams): Promise<{ id: string; modifiedTime: string }> {
  const metadata = id ? { name } : { name, parents: [parentId] }
  const boundary = `leadlog-${Date.now()}`
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ])
  const base = 'https://www.googleapis.com/upload/drive/v3/files'
  const url = `${id ? `${base}/${id}` : base}?uploadType=multipart&fields=id,modifiedTime`
  const res = await driveFetch(url, {
    method: id ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  })
  return (await res.json()) as { id: string; modifiedTime: string }
}

export async function deleteFile(fileId: string) {
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, { method: 'DELETE' })
}

/** アクセストークンを持っているか（ログイン中で、ドライブに問い合わせられる状態か） */
export function hasAccessToken(): boolean {
  return accessToken !== null
}
