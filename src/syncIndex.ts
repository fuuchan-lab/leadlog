/** 同期で、ドライブのどのファイルをどこまで取り込んだかの控え（端末ごと） */
const INDEX_KEY = 'leadlog-drive-index'

/** ドライブのファイルID → 前回取り込んだ時の更新時刻 */
export function loadIndex(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(INDEX_KEY) ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

export function saveIndex(index: Record<string, string>) {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index))
  } catch {
    // 保存できなければ次回は全ファイルを取り込み直すだけ
  }
}

export function clearSyncIndex() {
  try {
    localStorage.removeItem(INDEX_KEY)
  } catch {
    // 無視
  }
}
