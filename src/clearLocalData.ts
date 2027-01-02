/** 前のアカウントのデータを、この端末から消す（別の Google アカウントに切り替えた時） */
import { clearAll } from './db.ts'
import { clearCurrentExhibition } from './hooks/useSharedSettings.ts'
import { clearSettings } from './settings.ts'
import { waitForSync } from './sync.ts'
import { clearSyncIndex } from './syncIndex.ts'

/** 途中の同期が終わるのを待つ時間の上限 */
const SYNC_WAIT_MS = 10_000

/** この後、画面を読み込み直すこと（画面が持っている前のアカウントの内容を、保存し直さないように） */
export async function clearLocalData() {
  // 前のアカウントの同期が残っていると、消した後に書き戻してしまう
  await Promise.race([waitForSync(), new Promise((r) => setTimeout(r, SYNC_WAIT_MS))])
  await clearAll()
  clearSettings()
  clearCurrentExhibition()
  clearSyncIndex()
}
