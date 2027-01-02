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
import { deletePhotos, getAllLeads, getPhoto, getPhotoInfo, getUnsyncedPhotoIds, markLeadsSynced, markPhotoSynced, mergeRemoteLeads, modifyLeads } from './db.ts'
import { currentAuthor, getDeviceId } from './device.ts'
import { mapLimit } from './mapLimit.ts'
import { rememberPhotoFiles } from './photos.ts'
import { DEVICE_FILE_RE, ensureRegistered } from './devices.ts'
import { downloadText, ensureFolder, getModifiedTime, listFolderFiles, trashFile, uploadFile, type DriveFile } from './drive.ts'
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
import { loadIndex, saveIndex } from './syncIndex.ts'
import {
  erasePurged,
  hasPurgedContent,
  LEAD_FILE_RE,
  leadFileName,
  mergeLead,
  ownLeads,
  parseLeadFile,
  photoFileName,
  purgedPhotoNames,
  redactLeadFile,
  serializeLeads,
} from './syncMerge.ts'
import type { Lead } from './types.ts'

export interface SyncResult {
  /** ドライブの内容を端末に取り込んだ（画面の更新が必要） */
  changedLocal: boolean
  uploaded: number
}

/** 以前の版が全員で1つに書いていた設定のファイル。今は読むだけ（古い版の端末の変更も取りこぼさないため） */
const LEGACY_SETTINGS_FILE = 'settings.json'
const SETTINGS_FILE_RE = /^settings-([a-z0-9]{8})\.json$/
const settingsFileName = (deviceId: string) => `settings-${deviceId}.json`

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
  let changedLocal = false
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
    const sent = loadSettings(lang)
    const up = await uploadFile({
      id: own?.id,
      name: ownName,
      mimeType: 'application/json',
      blob: new Blob([serializeSettings(merged)], { type: 'application/json' }),
      parentId: folderId,
    })
    index[up.id] = up.modifiedTime
    // 送り終えてから「未送信」の印を外す（途中でアプリを閉じても、次の同期で送り直す）。
    // 送っている間にこの端末で変えた分があれば、印を残す
    if (sameSettings(loadSettings(lang), sent)) setSettingsDirty(false)
  }
  saveIndex(index)
  return changedLocal
}

/** これより長く書き込みのない端末のファイルは、使われていないものとして、ほかの端末が片付ける */
const IDLE_MS = 30 * 86_400_000

/**
 * もう使っていない端末（登録を解除した・30日以上書き込みがない）のファイルから、完全に削除したリードの内容を消す。
 * 使っている端末のファイルは、その端末が次の同期で自分で書き直す（同時に書いて、消し合わないため）
 */
async function redactIdleFiles(leadFiles: DriveFile[], files: DriveFile[], all: Lead[], folderId: string, index: Record<string, string>, doneMark: (f: { modifiedTime: string }) => string) {
  const purged = new Map(all.filter((l) => l.deleted).map((l) => [l.id, l]))
  const registered = new Set(files.map((f) => DEVICE_FILE_RE.exec(f.name)?.[1]))
  for (const f of leadFiles) {
    const owner = LEAD_FILE_RE.exec(f.name)![1]
    if (owner === getDeviceId() || index[`purged:${f.id}`] === doneMark(f)) continue
    if (registered.has(owner) && Date.now() - Date.parse(f.modifiedTime) < IDLE_MS) continue
    try {
      const text = redactLeadFile(await downloadText(f.id), purged)
      let saved: { modifiedTime: string } = f
      if (text !== null) {
        // 読んだ後に、その端末が書き込んでいたら触らない（次の同期で見直す）
        if ((await getModifiedTime(f.id)) !== f.modifiedTime) continue
        saved = await uploadFile({ id: f.id, name: f.name, mimeType: 'application/json', blob: new Blob([text], { type: 'application/json' }), parentId: folderId })
        index[f.id] = saved.modifiedTime
      }
      index[`purged:${f.id}`] = doneMark(saved)
    } catch (e) {
      // 失敗しても、リードの同期は成功とする（次の同期でやり直す）
      console.error('[purge-file]', f.name, e)
    }
  }
  saveIndex(index)
}

async function doSync(lang: 'ja' | 'en'): Promise<SyncResult> {
  const folderId = await ensureFolder()
  const files = await listFolderFiles(folderId)
  rememberPhotoFiles(files)
  const index = loadIndex()
  const deviceId = getDeviceId()
  // 共有アカウントで使える端末の数（最大 MAX_DEVICES 台）を超える場合は、ここで止める（DeviceLimitError）
  await ensureRegistered(files, folderId, currentAuthor())
  let changedLocal = await syncSettings(files, folderId, index, lang)
  let uploaded = 0

  // 1. 未アップロードの画像（リードより先に上げる。失敗したらリードも未同期のまま残る）
  const photoNames = new Set(files.filter((f) => f.name.startsWith('card-')).map((f) => f.name))
  const uploadPhotos = async () => {
    await mapLimit(await getUnsyncedPhotoIds(), 4, async (id) => {
      const photo = await getPhoto(id)
      if (!photo) return
      const name = photoFileName(id)
      if (!photoNames.has(name)) {
        await uploadFile({ name, mimeType: 'image/jpeg', blob: photo.blob, parentId: folderId })
        photoNames.add(name)
      }
      await markPhotoSynced(id)
    })
  }
  await uploadPhotos()

  // 2. 他の端末（と、以前のこの端末）のファイルのうち、前回から変わったものを取り込む
  const leadFiles = files.filter((f) => LEAD_FILE_RE.test(f.name))
  // 変わったファイルは、同時に4つまで並行して取ってくる（取り込みは1つずつ順に行う）
  const changedFiles = leadFiles.filter((f) => index[f.id] !== f.modifiedTime)
  let unreadable = false
  const texts = await mapLimit(changedFiles, 4, (f) => downloadText(f.id))
  for (const [i, f] of changedFiles.entries()) {
    let remotes
    try {
      remotes = parseLeadFile(texts[i])
    } catch (e) {
      // 読めないファイル（壊れている等）は飛ばし、ほかのファイルの同期は続ける（取り込み済みにしないので、次の同期で読み直す）
      if (!(e instanceof SyntaxError) && !(e instanceof Error && e.message === 'invalid-leads-file')) throw e
      unreadable = true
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
  // 以前の版で完全に削除したリードは、中身が残っているので消す
  await modifyLeads((await getAllLeads()).filter(hasPurgedContent), (l) => (l.deleted ? erasePurged(l) : l))
  const all = await getAllLeads()
  const pending = all.filter((l) => !l.synced)
  const ownFile = leadFiles.find((f) => f.name === leadFileName(deviceId))
  // 削除の印が増えたら、この端末のファイルに残っている古い内容を消すために書き直す。「purged:」の控えは、どこまで片付けたか
  const purgedCount = all.filter((l) => l.deleted).length
  const doneMark = (f: { modifiedTime: string }) => `${purgedCount}@${f.modifiedTime}`
  const needsRedact = !unreadable && purgedCount > 0 && !!ownFile && index[`purged:${ownFile.id}`] !== doneMark(ownFile)
  if (pending.length > 0 || needsRedact) {
    // 同期の途中で撮り直した画像も、リードより先に上げる（ほかの端末で画像が見つからない間を作らない）
    await uploadPhotos()
    // しばらく開いていなかった端末が、ごみ箱の期限切れで画像を片付けた後に、この端末で「元に戻す」をしたことが届く場合。
    // この端末に画像があれば、上げ直す
    await mapLimit(pending, 4, async (l) => {
      if (l.deleted || !l.photoId || photoNames.has(photoFileName(l.photoId))) return
      const photo = await getPhoto(l.photoId)
      if (!photo) return
      await uploadFile({ name: photoFileName(l.photoId), mimeType: 'image/jpeg', blob: photo.blob, parentId: folderId })
      photoNames.add(photoFileName(l.photoId))
    })
    const up = await uploadFile({
      id: ownFile?.id,
      name: leadFileName(deviceId),
      mimeType: 'application/json',
      blob: new Blob([serializeLeads(ownLeads(all, deviceId))], { type: 'application/json' }),
      parentId: folderId,
    })
    index[up.id] = up.modifiedTime
    if (purgedCount > 0) index[`purged:${up.id}`] = doneMark(up)
    saveIndex(index)
    await markLeadsSynced(pending.map((l) => ({ id: l.id, updatedAt: l.updatedAt })))
    uploaded = pending.length
  }

  // 4. 使わなくなった端末のファイルからも、完全に削除したリードの内容を消す
  if (!unreadable && purgedCount > 0) await redactIdleFiles(leadFiles, files, all, folderId, index, doneMark)

  // 5. 完全に削除したリードの画像を、ドライブのゴミ箱へ移す（削除の印を送り終えてから）。
  // 読めないファイルがあった時は、そこで使われている画像かもしれないので、次の同期に回す
  const isPurged = (names: Set<string>) => files.filter((f) => names.has(f.name))
  if (!unreadable && isPurged(purgedPhotoNames(all)).length > 0) {
    // 同期の間に、控えの読み込みで戻したリードがあるかもしれないので、最新の内容で確かめ直す
    await mapLimit(isPurged(purgedPhotoNames(await getAllLeads())), 4, (f) =>
      // 失敗しても、リードの同期は成功とする（画像は次の同期でやり直す）
      trashFile(f.id).catch((e: unknown) => console.error('[photo-trash]', f.name, e)),
    )
  }

  return { changedLocal, uploaded }
}

let running: Promise<SyncResult> | null = null
let rerun = false

/** 実行中の同期があれば、終わる（失敗を含む）まで待つ */
export async function waitForSync(): Promise<void> {
  await running?.catch(() => {})
}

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
