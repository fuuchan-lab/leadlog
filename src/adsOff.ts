import { useSyncExternalStore } from 'react'

// 広告を出さない人（作者・関係者・会社のアカウントなど）。
// リポジトリは公開なので、メールアドレスそのものは置かず、小文字にした上での SHA-256 のハッシュだけを置く。
// 足す時: node -e "console.log(require('crypto').createHash('sha256').update('メール').digest('hex'))"
const HASHES = [
  'e4617358e71ba0ee7eb211cf970afa87782efa2a02154751db58cc676195e6db',
  '40f0d370ebbb24990979a0d3a6e1ec10ac4b9d3b5ef5dbcd2bdfd4c2bec76755',
  'c1c6b6a911297e56908c55eb181b5e344ce9a64f7609b48a8b7e8051241c0da9',
  '4387d70cb8472d78b4b82336c09e2e6aaf0443f1e15ed8938459cf90f3e34ece',
]
const KEY = 'ads-off'
const EVENT = 'ads-off-changed'

/** この端末で、広告を出さない人がログインしたことがあるか（次の起動から、最初から広告を出さない） */
export function adsOff(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

/** 広告を出さない設定が変わったら、画面を描き直す */
export function useAdsOff(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener(EVENT, onChange)
      return () => window.removeEventListener(EVENT, onChange)
    },
    adsOff,
    () => false,
  )
}

/** ログインしているアカウントが、広告を出さない認定のアカウントか */
export async function isAdFreeAccount(email: string | null | undefined): Promise<boolean> {
  const hash = await emailHash(email)
  return hash !== null && HASHES.includes(hash)
}

/** メールアドレスの SHA-256（小文字にし、前後の空白を除いてから）。空なら null */
export async function emailHash(email: string | null | undefined): Promise<string | null> {
  const normalized = email?.trim().toLowerCase()
  return normalized && crypto.subtle ? sha256Hex(normalized) : null
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * ログインしたアカウントが広告を出さない人かを調べ、端末に覚える。
 * メールアドレスは、ログインの権限（drive.file）のままドライブの about から得る（権限の追加・再同意は要らない）
 */
export async function checkAdsAllowlist(driveFetch: (url: string) => Promise<Response>, knownEmail?: string | null) {
  try {
    let email = knownEmail ?? null
    if (!email) {
      const res = await driveFetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)')
      email = ((await res.json()) as { user?: { emailAddress?: string } }).user?.emailAddress ?? null
    }
    if (!email) return
    const off = await isAdFreeAccount(email)
    if (off === adsOff()) return
    if (off) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
    window.dispatchEvent(new Event(EVENT))
  } catch {
    // 調べられなくても、広告の出し方はそのまま
  }
}
