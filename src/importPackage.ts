/**
 * 前に書き出した、展示会ごとのフォルダー（Excel・名刺画像・データ）を読み込み、この端末のリードに追加する。
 *
 * データ（leadlog-data.json）は、ドライブの同期で使うファイルと同じ形式（syncMerge.ts）にしているので、
 * 他の端末のファイルを取り込む時と同じ「新しい方を採用する」処理（mergeLead）をそのまま使える。
 * 同じフォルダーに名刺・バッジの画像があれば取り込み、無ければデータだけにする。
 * 取り込んだリードは、この端末ではまだドライブに送っていない扱いにして、次の同期でドライブにも反映する。
 */
import { getAllLeads, getPhoto, putLead, putPhoto } from './db.ts'
import { currentAuthor } from './device.ts'
import { downloadBlob, downloadText, listFolderFiles } from './drive.ts'
import type { Exhibition } from './exhibitions.ts'
import { mergeLead, PACKAGE_DATA_FILE, parseLeadFile, parsePackageExhibition, photoFileName, type RemoteLead } from './syncMerge.ts'
import { readExcelPackage } from './excelPackage.ts'
import { openZip, readZip, type ZipEntry } from './zip.ts'

export interface ImportResult {
  /** 新しく取り込んだ・更新したリードの件数 */
  imported: number
  /** そのうち、名刺・バッジの画像も一緒に取り込めた件数 */
  withPhoto: number
  /** 控えに入っていた展示会（削除した展示会を戻すため）。以前のバージョンの控えには無い */
  exhibition: Exhibition | null
}

export class ImportDataMissingError extends Error {
  constructor() {
    super('import-data-missing')
  }
}

/**
 * 控えのデータを取り込む。dataText は複数でもよい（同じフォルダーに何度も書き出した時など）。
 * 古い順に渡すと、リードは1件ずつ新しい方を採用し、展示会は最後（新しい方）の控えのものを使う
 */
async function applyImport(
  dataText: string | string[],
  findPhoto: (photoId: string) => Promise<Blob | null>,
): Promise<ImportResult> {
  const texts = Array.isArray(dataText) ? dataText : [dataText]
  const remoteLeads: RemoteLead[] = texts.flatMap(parseLeadFile)
  const exhibition = texts.map(parsePackageExhibition).reduce<Exhibition | null>((found, e) => e ?? found, null)
  const localMap = new Map((await getAllLeads()).map((l) => [l.id, l]))
  let imported = 0
  let withPhoto = 0
  for (const remote of remoteLeads) {
    if (remote.deleted) continue
    const merged = mergeLead(localMap.get(remote.id), remote)
    if (!merged) continue
    const photoId = merged.photoId
    if (photoId) {
      if (await getPhoto(photoId)) {
        withPhoto++
      } else {
        const photo = await findPhoto(photoId)
        if (photo) {
          await putPhoto({ id: photoId, blob: photo, synced: false })
          withPhoto++
        }
        // 控えに画像が無くても、画像の ID は残す（消すと、画像を持っているほかの端末でも画像が外れてしまう）
      }
    }
    // この端末のファイルで送るよう、最後に変えたのはこの端末にする（ほかの端末・ほかのアカウントの控えでも）
    const lead = { ...merged, updatedBy: currentAuthor(), synced: false }
    await putLead(lead)
    localMap.set(lead.id, lead)
    imported++
  }
  return { imported, withPhoto, exhibition }
}

/** ドライブの、展示会ごとのフォルダーから読み込む */
export async function importFromDriveFolder(folderId: string): Promise<ImportResult> {
  const files = await listFolderFiles(folderId)
  // 同じフォルダーに何度も書き出した時は、データのファイルが複数ある。全部読み、古い順に合わせる
  const dataFiles = files
    .filter((f) => f.name === PACKAGE_DATA_FILE)
    .sort((a, b) => a.modifiedTime.localeCompare(b.modifiedTime))
  if (dataFiles.length === 0) throw new ImportDataMissingError()
  const dataText = await Promise.all(dataFiles.map((f) => downloadText(f.id)))
  const photoIds = new Map(files.filter((f) => f.name.startsWith('card-')).map((f) => [f.name, f.id]))
  return applyImport(dataText, async (photoId) => {
    const fileId = photoIds.get(photoFileName(photoId))
    return fileId ? downloadBlob(fileId) : null
  })
}

/**
 * この端末に保存した ZIP ファイル、または LeadLog が書き出した Excel (.xlsx) から読み込む。
 * Excel は、非表示シートのデータと「名刺画像」シートの画像を使う（excelPackage.ts）
 */
export async function importFromZip(file: Blob): Promise<ImportResult> {
  const entries = await openZip(file)
  if (entries.some((e) => e.name === 'xl/workbook.xml')) return importFromExcelEntries(await readZip(file))
  const dataEntry = entries.find((e) => e.name === PACKAGE_DATA_FILE)
  if (!dataEntry) throw new ImportDataMissingError()
  const dataText = new TextDecoder().decode(await dataEntry.read())
  const photos = new Map(entries.filter((e) => e.name.startsWith('card-')).map((e) => [e.name, e]))
  return applyImport(dataText, async (photoId) => {
    const data = await photos.get(photoFileName(photoId))?.read()
    return data ? new Blob([data as BlobPart], { type: 'image/jpeg' }) : null
  })
}

async function importFromExcelEntries(entries: ZipEntry[]): Promise<ImportResult> {
  const { dataText, photos } = readExcelPackage(entries)
  if (!dataText) throw new ImportDataMissingError()
  // 画像はリード ID で結びついている。取り込みの処理は画像 ID で探すので、対応表を作る
  const byPhotoId = new Map<string, Uint8Array>()
  for (const l of parseLeadFile(dataText)) {
    const data = photos.get(l.id)
    if (data && l.photoId) byPhotoId.set(l.photoId, data)
  }
  return applyImport(dataText, async (photoId) => {
    const data = byPhotoId.get(photoId)
    return data ? new Blob([data.slice()], { type: 'image/jpeg' }) : null
  })
}
