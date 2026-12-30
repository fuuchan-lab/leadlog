/**
 * 端末（IndexedDB）と Google ドライブの同期。
 *
 * ドライブの LeadLog フォルダーには、次のファイルを置く。
 * - leads-<端末ID>.json … その端末が最後に更新したリード（端末ごとに分けて、同時に書いても消し合わない。詳しくは syncMerge.ts）
 * - card-<画像ID>.jpg … 補正した名刺・バッジの画像（名前が重ならないので、どの端末が書いても衝突しない）
 * - device-<端末ID>.json … 使っている端末の登録（最大 MAX_DEVICES 台。devices.ts）
 * - settings-<端末ID>.json … 全員共通の設定（展示会・重要度・顧客の種類など）。リードと同じく端末ごとに分けて書き、
 *   読む時に全員分を合わせる（同時に書いても消し合わない）。以前の版の settings.json も、読む時に合わせる
 * - LeadLog_*.xlsx … Excel に書き出したもの
 *
 * 他の端末の画像は、一覧で表示する時に必要な分だけ取りに行く（展示会場の回線に負担をかけないため）。
 */
import { deletePhotos, getAllLeads, getPhotoInfo, getUnsyncedPhotos, markLeadsSynced, markPhotoSynced, mergeRemoteLeads } from './db.ts'
import { currentAuthor, getDeviceId } from './device.ts'
import { mapLimit } from './mapLimit.ts'
import { rememberPhotoFiles } from './photos.ts'
import { ensureRegistered } from './devices.ts'
import { downloadText, ensureFolder, listFolderFiles, uploadFile, type DriveFile } from './drive.ts'
import {
  isSettingsDirty,
  loadSettings,
  mergeSettings,
  parseSettings,
  sameSettings,
  saveSettings,
  serializeSettings,
  setSettingsDirty,
  type SharedSettings,
} from './settings.ts'
import { LEAD_FILE_RE, leadFileName, mergeLead, ownLeads, parseLeadFile, photoFileName, serializeLeads } from './syncMerge.ts'

export interface SyncResult {
  /** ドライブの内容を端末に取り込んだ（画面の更新が必要） */
  changedLocal: boolean
  uploaded: number
}

const INDEX_KEY = 'leadlog-drive-index'
/** 以前の版が全員で1つに書いていた設定のファイル。今は読むだけ（古い版の端末の変更も取りこぼさないため） */
const LEGACY_SETTINGS_FILE = 'settings.json'
const SETTINGS_FILE_RE = /^settings-([a-z0-9]{8})\.json$/
const settingsFileName = (deviceId: string) => `settings-${deviceId}.json`

/** ドライブのファイルID → 前回取り込んだ時の更新時刻 */
function loadIndex(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(INDEX_KEY) ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

function saveIndex(index: Record<string, string>) {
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

/**
 * 共通の設定。ほかの端末のファイル（と以前の settings.json）が変わっていれば取り込んで合わせ、
 * この端末に変更があれば、この端末のファイルにだけ書き出す。
 * 1つのファイルを全員で上書きしないので、何人かが同時に設定を変えても、互いの変更を消さない
 */
async function syncSettings(files: DriveFile[], folderId: string, index: Record<string, string>, lang: 'ja' | 'en') {
  const ownName = settingsFileName(getDeviceId())
  const own = files.find((f) => f.name === ownName)
  const others = files.filter((f) => f.name !== ownName && (f.name === LEGACY_SETTINGS_FILE || SETTINGS_FILE_RE.test(f.name)))
  const wasDirty = isSettingsDirty()
  setSettingsDirty(false) // 同期中にこの端末で変更された分を取りこぼさないよう、先に外しておく
  let changedLocal = false
  try {
    let remote: SharedSettings | null = null
    const read: DriveFile[] = []
    for (const f of others) {
      if (index[f.id] === f.modifiedTime) continue
      const base = remote ?? loadSettings(lang)
      try {
        remote = mergeSettings(base, parseSettings(await downloadText(f.id), base))
      } catch (e) {
        // 読めないファイル（壊れている等）は飛ばし、ほかのファイルの同期は続ける（次の同期で読み直す）
        if (!(e instanceof SyntaxError) && !(e instanceof Error && e.message === 'invalid-settings')) throw e
        console.error('[sync] skip unreadable file', f.name, e)
        continue
      }
      read.push(f)
    }
    // ダウンロードしている間に、この端末で設定を変えたかもしれないので、保存する直前の最新の設定と合わせる
    const local = loadSettings(lang)
    const merged = remote ? mergeSettings(local, remote) : local
    if (!sameSettings(merged, local)) {
      saveSettings(merged)
      changedLocal = true
    }
    // 取り込み終わってから印を付ける（途中で失敗したら、次の同期で読み直す）
    for (const f of read) index[f.id] = f.modifiedTime
    if (!own || wasDirty) {
      const up = await uploadFile({
        id: own?.id,
        name: ownName,
        mimeType: 'application/json',
        blob: new Blob([serializeSettings(merged)], { type: 'application/json' }),
        parentId: folderId,
      })
      index[up.id] = up.modifiedTime
    }
    saveIndex(index)
  } catch (e) {
    if (wasDirty) setSettingsDirty(true) // 送れなかった変更は、次の同期でもう一度送る
    throw e
  }
  return changedLocal
}

const FOLDER_KEY = 'leadlog-sync-folder'

/**
 * 前回と違うフォルダー（別の Google アカウント）と同期する時は、前のアカウントで共有していた AI の API キーを、
 * 新しいアカウントに書き出さないように消す（キーは課金につながるため。新しいアカウントに設定があれば、それを取り込む）
 */
function dropAiKeyOnFolderChange(folderId: string, lang: 'ja' | 'en') {
  try {
    const last = localStorage.getItem(FOLDER_KEY)
    if (last === folderId) return
    if (last !== null) {
      const settings = loadSettings(lang)
      if (settings.aiKey !== '') saveSettings({ ...settings, aiKey: '', aiKeyUpdatedAt: 0 })
    }
    localStorage.setItem(FOLDER_KEY, folderId)
  } catch {
    // localStorage を使えない時は、設定も保存されていない
  }
}

async function doSync(lang: 'ja' | 'en'): Promise<SyncResult> {
  const folderId = await ensureFolder()
  const files = await listFolderFiles(folderId)
  rememberPhotoFiles(files)
  const index = loadIndex()
  const deviceId = getDeviceId()
  dropAiKeyOnFolderChange(folderId, lang)
  // 共有アカウントで使える端末の数（最大 MAX_DEVICES 台）を超える場合は、ここで止める（DeviceLimitError）
  await ensureRegistered(files, folderId, currentAuthor())
  let changedLocal = await syncSettings(files, folderId, index, lang)
  let uploaded = 0

  // 1. 未アップロードの画像（リードより先に上げる。失敗したらリードも未同期のまま残る）
  const photoNames = new Set(files.filter((f) => f.name.startsWith('card-')).map((f) => f.name))
  const uploadPhotos = async () => {
    for (const photo of await getUnsyncedPhotos()) {
      const name = photoFileName(photo.id)
      if (!photoNames.has(name)) {
        await uploadFile({ name, mimeType: 'image/jpeg', blob: photo.blob, parentId: folderId })
        photoNames.add(name)
      }
      await markPhotoSynced(photo.id)
    }
  }
  await uploadPhotos()

  // 2. 他の端末（と、以前のこの端末）のファイルのうち、前回から変わったものを取り込む
  const leadFiles = files.filter((f) => LEAD_FILE_RE.test(f.name))
  // 変わったファイルは、同時に4つまで並行して取ってくる（取り込みは1つずつ順に行う）
  const changedFiles = leadFiles.filter((f) => index[f.id] !== f.modifiedTime)
  const texts = await mapLimit(changedFiles, 4, (f) => downloadText(f.id))
  for (const [i, f] of changedFiles.entries()) {
    let remotes
    try {
      remotes = parseLeadFile(texts[i])
    } catch (e) {
      // 読めないファイル（壊れている等）は飛ばし、ほかのファイルの同期は続ける（取り込み済みにしないので、次の同期で読み直す）
      if (!(e instanceof SyntaxError) && !(e instanceof Error && e.message === 'invalid-leads-file')) throw e
      console.error('[sync] skip unreadable file', f.name, e)
      continue
    }
    // ファイルごとに、変わったリードをまとめて1回で保存する（初めての端末では全員分になるため）。
    // 保存する直前に端末の最新の内容と比べ直すので、同期の途中でこの端末で編集したリードは上書きしない
    const { saved: changed, replacedPhotos } = await mergeRemoteLeads(remotes, mergeLead)
    await deletePhotos(changed.flatMap((l) => (l.deleted && l.photoId ? [l.photoId] : [])))
    // ほかの端末で撮り直された、前の画像も消す（この端末にしか無い、まだ上げていない画像は残す）
    for (const id of replacedPhotos) if ((await getPhotoInfo(id))?.synced) await deletePhotos([id])
    if (changed.length > 0) changedLocal = true
    // 保存し終えてから「取り込み済み」にする（途中で失敗したら、次の同期でやり直す）
    index[f.id] = f.modifiedTime
  }
  saveIndex(index)

  // 3. この端末で登録・編集・削除したリードがあれば、この端末のファイルを書き直す
  const all = await getAllLeads()
  const pending = all.filter((l) => !l.synced)
  if (pending.length > 0) {
    // 同期の途中で撮り直した画像も、リードより先に上げる（ほかの端末で画像が見つからない間を作らない）
    await uploadPhotos()
    const name = leadFileName(deviceId)
    const existing = leadFiles.find((f) => f.name === name)
    const up = await uploadFile({
      id: existing?.id,
      name,
      mimeType: 'application/json',
      blob: new Blob([serializeLeads(ownLeads(all, deviceId))], { type: 'application/json' }),
      parentId: folderId,
    })
    index[up.id] = up.modifiedTime
    saveIndex(index)
    await markLeadsSynced(pending.map((l) => ({ id: l.id, updatedAt: l.updatedAt })))
    uploaded = pending.length
    // 削除したリードの画像は、ドライブからは消さない（安全のため、アプリの中では完全には削除しない。
    // 完全に消す時は、Google ドライブで手で消してもらう）
  }

  return { changedLocal, uploaded }
}

let running: Promise<SyncResult> | null = null
let rerun = false

/**
 * 同期する。実行中に呼ばれた場合は、いまの同期の後にもう一度だけ実行する
 * （同期中に増えたリードを取りこぼさないため）。
 */
export function syncNow(lang: 'ja' | 'en'): Promise<SyncResult> {
  if (running) {
    rerun = true
    return running
  }
  running = (async () => {
    try {
      let result = await doSync(lang)
      while (rerun) {
        rerun = false
        const next = await doSync(lang)
        result = { changedLocal: result.changedLocal || next.changedLocal, uploaded: result.uploaded + next.uploaded }
      }
      return result
    } finally {
      running = null
      rerun = false
    }
  })()
  return running
}
