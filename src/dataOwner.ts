/**
 * この端末に保存しているデータ（リード・画像・共通の設定）が、どの Google アカウントのものかを覚える。
 * 別のアカウントに切り替えた時に、前のアカウントのデータを消して、切り替え先に混ざらないようにするため
 */
export interface DataOwner {
  email: string | null
  /** 同期しているドライブのフォルダー */
  folderId: string
}

export const OWNER_KEY = 'leadlog-data-owner'

export function loadOwner(): DataOwner | null {
  try {
    const owner = JSON.parse(localStorage.getItem(OWNER_KEY) ?? 'null') as Partial<DataOwner> | null
    return owner && typeof owner.folderId === 'string' ? { email: owner.email ?? null, folderId: owner.folderId } : null
  } catch {
    return null
  }
}

export function saveOwner({ email, folderId }: DataOwner) {
  localStorage.setItem(OWNER_KEY, JSON.stringify({ email, folderId }))
}

/**
 * ログインしたアカウントは、端末のデータの持ち主と同じか。
 * まだ持ち主がいないデータ（ログインの前に登録したリード）は、これからログインするアカウントのものになる（same）。
 * ドライブのフォルダーを作り直しただけの時に消さないよう、メールアドレスで見分ける。分からなければ unknown
 */
export function compareOwner(before: DataOwner | null, next: DataOwner): 'same' | 'different' | 'unknown' {
  if (!before || before.folderId === next.folderId) return 'same'
  if (!before.email || !next.email) return 'unknown'
  return before.email.trim().toLowerCase() === next.email.trim().toLowerCase() ? 'same' : 'different'
}
