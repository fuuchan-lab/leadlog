import writeExcelFile from 'write-excel-file/universal'
import { patchWorkbook } from './xlsxPatch.ts'
import { chunkText, DATA_SHEET_NAME } from './excelPackage.ts'
import { findDuplicates } from './duplicates.ts'
import { ensureFolder, ensureSubfolder, listFolderFiles, uploadFile } from './drive.ts'
import { CARD_MAX_HEIGHT, CARD_MAX_WIDTH, cardsSheet, exportFileName, exportPackageName, hourlySheet, leadsSheet } from './excelData.ts'
import { mapLimit } from './mapLimit.ts'
import { loadLeadPhoto } from './photos.ts'
import { fitSize, imageSize } from './scan/logo.ts'
import { PACKAGE_DATA_FILE, photoFileName, serializePackage } from './syncMerge.ts'
import { canInflate, createZip, type ZipSource } from './zip.ts'
import type { Lang, TFn } from './i18n/context.ts'
import type { Exhibition } from './exhibitions.ts'
import type { SharedSettings } from './settings.ts'
import type { Lead } from './types.ts'

/** 画像の読み出し・アップロードを同時に行う数 */
const PARALLEL = 4

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** 名刺画像（画像 ID → 中身）を取り出す。取り出せないものは入らない */
async function loadPhotos(leads: Lead[]): Promise<Map<string, Blob>> {
  const photos = new Map<string, Blob>()
  const ids = new Set(leads.flatMap((l) => (l.photoId ? [l.photoId] : [])))
  await mapLimit([...ids], PARALLEL, async (id) => {
    const blob = await loadLeadPhoto(id)
    if (blob) photos.set(id, blob)
  })
  return photos
}

/** リードの一覧を Excel ブック (.xlsx) にする。「リード」（以前の集約表と同じ形）と「時間帯別」の2シート */
export async function buildWorkbook(
  leads: Lead[],
  cardPhotos: Map<string, Blob>,
  settings: SharedSettings,
  ex: Exhibition | null,
  t: TFn,
  lang: Lang,
): Promise<Blob> {
  const duplicates = new Set(findDuplicates(leads).keys())
  const list = leadsSheet(leads, settings, ex, t, lang, duplicates)
  // 時間帯別のシートは、1つの展示会を書き出す時だけ
  const hourly = ex ? hourlySheet(leads, ex, t) : null
  // 展示会ロゴを、1行目（展示会名の行）の右上に小さく置く。壊れた画像などで失敗しても、書き出し自体は続ける
  const images = []
  try {
    const logo = ex?.logoId ? await loadLeadPhoto(ex.logoId) : null
    if (logo && list.logoColumn) {
      const size = await imageSize(logo)
      const { width, height } = fitSize(size.width, size.height, 220, 46)
      images.push({
        content: logo,
        contentType: logo.type || 'image/jpeg',
        width,
        height,
        dpi: 96,
        anchor: { row: 1, column: list.logoColumn },
        offsetX: 4,
        offsetY: 2,
        title: ex?.name ?? '',
      })
    }
  } catch (e) {
    console.error('[export-logo]', e)
  }
  // 「名刺画像」シート。画像を取り出せたリードだけ、来場日ごとに並べる。失敗しても、書き出し自体は続ける
  let cards: ReturnType<typeof cardsSheet> | null = null
  const cardImages = []
  // 名刺画像は、小さい仮の画像でブックを作ってから入れ替える（xlsxPatch.ts）。古い端末は入れ替えられないので、そのまま渡す
  const placeholders = new Map<string, Blob>()
  const placeholder = (blob: Blob): Blob => {
    if (!canSwap) return blob
    const key = `leadlog-card-${placeholders.size}`
    placeholders.set(key, blob)
    return new Blob([key])
  }
  const canSwap = canInflate()
  try {
    const photos = new Map<string, { blob: Blob; width: number; height: number }>()
    await mapLimit(leads, PARALLEL, async (l) => {
      if (!l.photoId || l.deleted) return
      try {
        const blob = cardPhotos.get(l.photoId)
        if (blob) photos.set(l.id, { blob, ...(await imageSize(blob)) })
      } catch (e) {
        console.error('[export-card]', e)
      }
    })
    if (photos.size > 0) {
      cards = cardsSheet(leads, new Set(photos.keys()), ex, t)
      for (const tile of cards.tiles) {
        const p = photos.get(tile.leadId)!
        const { width, height } = fitSize(p.width, p.height, CARD_MAX_WIDTH, CARD_MAX_HEIGHT)
        cardImages.push({
          content: placeholder(p.blob),
          contentType: p.blob.type || 'image/jpeg',
          width,
          height,
          dpi: 96,
          anchor: { row: tile.row, column: tile.column },
          offsetX: 4,
          offsetY: 4,
          // 画像の「名前」にリード ID を持たせる。あとで Excel から読み込む時に、画像とリードを結びつける目印（図の位置が動いても変わらない）
          title: tile.leadId,
          description: tile.caption,
        })
      }
    }
  } catch (e) {
    console.error('[export-cards]', e)
  }
  const book = await writeExcelFile([
    // 見出しと、No.・会社名・氏名の列を固定する
    {
      data: list.data,
      sheet: t('xlsx.sheetLeads'),
      columns: list.columns,
      stickyRowsCount: list.headerRows,
      stickyColumnsCount: 3,
      ...(images.length > 0 ? { images } : {}),
    },
    ...(hourly ? [{ data: hourly.data, sheet: t('xlsx.sheetHourly'), columns: hourly.columns, stickyRowsCount: hourly.headerRows }] : []),
    ...(cards ? [{ data: cards.data, sheet: t('xlsx.sheetCards'), columns: cards.columns, images: cardImages }] : []),
    // あとで Excel から読み込むためのデータ（非表示シート。leadlog-data.json と同じ内容）
    { data: chunkText(serializePackage(leads, ex)).map((value) => [{ value }]), sheet: DATA_SHEET_NAME },
  ]).toBlob()
  // 「リード」シートの見出しにフィルターを付ける（見出しの最後の行から、最後のリードまで）
  return patchWorkbook(book, {
    filter: { sheetName: t('xlsx.sheetLeads'), headerRow: list.headerRows, lastRow: list.data.length, columnCount: list.columns.length },
    hiddenSheets: [DATA_SHEET_NAME],
    images: placeholders,
  })
}

export interface ExportResult {
  name: string
  /** Google ドライブに保存した場合の、開くリンクに使う ID */
  id?: string
  /** id が、ファイルではなくフォルダーを指しているか */
  isFolder?: boolean
  /** 取り出せず、書き出しに入らなかった名刺画像の数 */
  missingPhotos: number
}

/**
 * Excel と一緒に、あとで「読み込む」で戻せるように、名刺・バッジの画像とデータ（JSON）も入れる。
 * 削除・ごみ箱のリードは対象外（leads は既にそれらを除いたもの）
 */
function collectPackageFiles(
  leads: Lead[],
  photos: Map<string, Blob>,
  ex: Exhibition | null,
  workbook: Blob,
  workbookName: string,
): { files: ZipSource[]; missingPhotos: number } {
  const ids = leads.flatMap((l) => (l.photoId ? [l.photoId] : []))
  return {
    files: [
      { name: workbookName, data: workbook },
      { name: PACKAGE_DATA_FILE, data: new TextEncoder().encode(serializePackage(leads, ex)) },
      ...[...photos].map(([id, data]) => ({ name: photoFileName(id), data })),
    ],
    missingPhotos: ids.filter((id) => !photos.has(id)).length,
  }
}

/**
 * Google ドライブに保存する。展示会ごとのフォルダーを作り（無ければ）、その中に Excel・名刺画像・
 * データ（JSON）をまとめて置く。書き出すたびに、Excel だけ時刻入りの名前で新しく追加する
 */
export async function exportToDrive(
  leads: Lead[],
  settings: SharedSettings,
  ex: Exhibition | null,
  t: TFn,
  lang: Lang,
  /** 書き出すフォルダーの名前（省略時は展示会名。削除の前の控えは、毎回別の名前にする） */
  folderNameOverride?: string,
): Promise<ExportResult> {
  const photos = await loadPhotos(leads)
  const workbook = await buildWorkbook(leads, photos, settings, ex, t, lang)
  const now = new Date()
  const workbookName = exportFileName(ex?.name ?? '', now)
  const folderName = folderNameOverride ?? exportPackageName(ex?.name ?? '', now)
  const folderId = await ensureFolder()
  const subId = await ensureSubfolder(folderId, folderName)
  const { files, missingPhotos } = collectPackageFiles(leads, photos, ex, workbook, workbookName)
  // 前に書き出した画像は送り直さない（画像は撮り直すと別の名前になるので、同じ名前なら中身も同じ）
  const uploaded = new Set((await listFolderFiles(subId)).filter((f) => f.name.startsWith('card-')).map((f) => f.name))
  await mapLimit(files.filter((f) => !uploaded.has(f.name)), PARALLEL, (f) =>
    uploadFile({
      name: f.name,
      mimeType: f.name.endsWith('.json') ? 'application/json' : f.name.endsWith('.jpg') ? 'image/jpeg' : XLSX_MIME,
      blob: f.data instanceof Blob ? f.data : new Blob([f.data as BlobPart]),
      parentId: subId,
    }),
  )
  return { name: folderName, id: subId, isFolder: true, missingPhotos }
}

/** この端末にダウンロードする（ログインしていない時・オフラインの時にも使える）。ZIP に Excel・名刺画像・データをまとめる */
export async function exportToDevice(
  leads: Lead[],
  settings: SharedSettings,
  ex: Exhibition | null,
  t: TFn,
  lang: Lang,
): Promise<ExportResult> {
  const photos = await loadPhotos(leads)
  const workbook = await buildWorkbook(leads, photos, settings, ex, t, lang)
  const now = new Date()
  const workbookName = exportFileName(ex?.name ?? '', now)
  const { files, missingPhotos } = collectPackageFiles(leads, photos, ex, workbook, workbookName)
  const zip = await createZip(files)
  const name = `${exportPackageName(ex?.name ?? '', now)}.zip`
  const url = URL.createObjectURL(zip)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { name, missingPhotos }
}
