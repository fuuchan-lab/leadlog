// 画面の下の Google AdSense 広告。ID を入れるまでは何も表示しない（場所も取らない）。
// AdSense の管理画面で発行した「パブリッシャー ID」と「広告ユニットの ID」を入れてください。
export const ADSENSE_CLIENT: string = 'ca-pub-0807456611167337' // 例: 'ca-pub-1234567890123456'
export const ADSENSE_SLOT: string = '1718236268' // 例: '1234567890'

const APP_FLAG_KEY = 'opened-from-android-app'

/**
 * Android アプリ（Google Play 版の TWA）から開かれたか。
 * TWA は起動した最初の読み込みで、referrer が android-app://パッケージ名 になる。
 * 画面を読み込み直すと referrer は消えるので、見つけたら、そのタブの間は覚えておく。
 * アプリ内では AdSense を出さない（AdSense はウェブサイト向けで、アプリ内の広告は AdMob の扱いのため）。
 */
export function isAndroidApp(): boolean {
  const fromApp = document.referrer.startsWith('android-app://')
  try {
    if (fromApp) sessionStorage.setItem(APP_FLAG_KEY, '1')
    return fromApp || sessionStorage.getItem(APP_FLAG_KEY) === '1'
  } catch {
    return fromApp
  }
}

/** 広告のスクリプトをこの画面で読み込んだか（読み込んだ後で AI を使い始めたら、画面を読み込み直して外す） */
export const adScriptLoaded = () => document.querySelector('script[src*="pagead2.googlesyndication.com"]') !== null

/**
 * 広告を出さない、認定のアカウント（会社のアカウントなど）。リポジトリとサイトは公開しているので、
 * メールアドレスそのものは書かず、小文字にしたアドレスの SHA-256 だけを持つ。
 * 追加するには: printf '%s' 'name@example.com' | sha256sum
 */
const AD_FREE_ACCOUNT_HASHES = new Set([
  '4387d70cb8472d78b4b82336c09e2e6aaf0443f1e15ed8938459cf90f3e34ece',
  'e4617358e71ba0ee7eb211cf970afa87782efa2a02154751db58cc676195e6db',
])

/** メールアドレスの SHA-256（小文字にし、前後の空白を除いてから）。空なら null */
export async function emailHash(email: string | null | undefined): Promise<string | null> {
  const normalized = email?.trim().toLowerCase()
  if (!normalized || !crypto.subtle) return null
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** ログインしているアカウントが、広告を出さない認定のアカウントか */
export async function isAdFreeAccount(email: string | null | undefined): Promise<boolean> {
  const hash = await emailHash(email)
  return hash !== null && AD_FREE_ACCOUNT_HASHES.has(hash)
}
