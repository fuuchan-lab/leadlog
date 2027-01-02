/**
 * 同期の「どちらを採用するか」などの純粋な処理。ブラウザ機能に依存しない。
 *
 * 最大5台が同じ Google ドライブのフォルダーに同時に書き込むため、1つのファイルを全員で上書きし合うと、
 * 他の人の書き込みを消してしまうことがある。そこで、ファイルは端末ごとに分ける（leads-<端末ID>.json）。
 * 各端末は自分のファイルだけを書き、他の端末のファイルは読むだけにする。
 *
 * 各端末のファイルには「その端末が最後に更新したリード」を入れる。どのリードも、最新の内容は
 * 最後に更新した端末のファイルに必ずあるので、全員のファイルを読んで更新時刻の新しい方を採用すれば、
 * 全端末が同じ内容にそろう。
 */
import { parseExhibition, type Exhibition } from './exhibitions.ts'
import type { Lead } from './types.ts'

/** ドライブ上のファイルに保存する形（synced は端末ごとの状態なので含めない） */
export type RemoteLead = Omit<Lead, 'synced'>

export const LEAD_FILE_RE = /^leads-([a-z0-9]{8})\.json$/

export const leadFileName = (deviceId: string) => `leads-${deviceId}.json`
export const photoFileName = (id: string) => `card-${id}.jpg`
/** 展示会ごとの書き出し（エクスポート）フォルダー・ZIPに入れる、読み込み用のデータファイル */
export const PACKAGE_DATA_FILE = 'leadlog-data.json'

export function toRemote(l: Lead): RemoteLead {
  const { synced: _synced, ...rest } = l
  return rest
}

/** この端末のファイルに書く内容。この端末が最後に更新したリード（削除の印を含む） */
export function ownLeads(all: Lead[], deviceId: string): Lead[] {
  return all.filter((l) => l.updatedBy.deviceId === deviceId).sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * 完全に削除したリードの画像（撮り直す前のものを含む）のファイル名。ドライブのゴミ箱へ移してよいもの。
 * ほかのリードが使っている画像は含めない。展示会ごと削除したリードは deleted ではないので、画像も残る
 */
export function purgedPhotoNames(all: Lead[]): Set<string> {
  const names = new Set<string>()
  for (const l of all) if (l.deleted) for (const id of [l.photoId, ...(l.oldPhotoIds ?? [])]) if (id) names.add(photoFileName(id))
  for (const l of all) if (!l.deleted && l.photoId) names.delete(photoFileName(l.photoId))
  return names
}

/**
 * 完全に削除したリードから、氏名・連絡先・メモなどの中身を消す。ほかの端末に削除を伝えるための印（ID・時刻・端末）と、
 * ドライブの画像を片付けるための画像の ID だけを残す。時刻は変えないので、どの端末で消しても同じ内容になる
 */
export function erasePurged<T extends RemoteLead>(l: T): T {
  const erased: RemoteLead & { synced?: boolean } = {
    ...emptyTextFields(),
    id: l.id,
    photoId: l.photoId ?? null,
    ...(l.oldPhotoIds ? { oldPhotoIds: l.oldPhotoIds } : {}),
    metAt: 0,
    staff: '',
    createdAt: l.createdAt,
    createdBy: { ...l.createdBy, member: '' },
    updatedAt: l.updatedAt,
    updatedBy: { ...l.updatedBy, member: '' },
    deleted: true,
    ...('synced' in l ? { synced: l.synced as boolean } : {}),
  }
  return erased as T
}

/** 中身が残っている、完全に削除したリードか（以前の版で削除したもの） */
export const hasPurgedContent = (l: RemoteLead) =>
  !!l.deleted && !!(l.name || l.company || l.department || l.title || l.prefecture || l.city || l.phone || l.email || l.note ||
    l.ocrText || l.staff || l.metAt || l.exhibition || l.nextSteps?.length || l.createdBy.member || l.updatedBy.member)

/**
 * 端末のファイルの中身から、完全に削除したリードの内容を消したもの。消すものが無ければ null。
 * 削除の印は中身を空にし、別の端末で後から削除されたリードの古い内容は取り除く（印は、削除した端末のファイルにある）
 */
export function redactLeadFile(text: string, purged: Map<string, Lead>): string | null {
  const leads = parseLeadFile(text)
  const kept = leads.flatMap((l) => {
    if (l.deleted) return [erasePurged(l)]
    const mark = purged.get(l.id)
    return mark && isNewer(mark, l) ? [] : [l]
  })
  if (kept.length === leads.length && !leads.some(hasPurgedContent)) return null
  return JSON.stringify({ version: 1, leads: kept })
}

export function serializeLeads(leads: Lead[]): string {
  return JSON.stringify({ version: 1, leads: leads.map(toRemote) })
}

/**
 * 書き出した控え（leadlog-data.json・Excel の非表示シート）の中身。リードと一緒に展示会の情報も入れ、
 * 読み込んだ時に、削除した展示会を元に戻せるようにする（同期のファイルと同じ形で、展示会の項目が増えただけ）
 */
export function serializePackage(leads: Lead[], exhibition: Exhibition | null): string {
  return JSON.stringify({ version: 1, ...(exhibition ? { exhibition } : {}), leads: leads.map(toRemote) })
}

/** 控えに入っている展示会。以前のバージョンの控え（展示会の情報が無い）なら null */
export function parsePackageExhibition(text: string): Exhibition | null {
  try {
    const data = JSON.parse(text) as { exhibition?: unknown }
    return data && data.exhibition ? parseExhibition(data.exhibition) : null
  } catch {
    return null
  }
}

function isAuthor(x: unknown): boolean {
  const a = x as { deviceId?: unknown } | null
  return !!a && typeof a.deviceId === 'string'
}

/** ドライブのファイルを読み込む。壊れた行は捨て、ファイル全体が不正なら例外にする */
export function parseLeadFile(text: string): RemoteLead[] {
  const data = JSON.parse(text) as { leads?: unknown }
  if (!data || !Array.isArray(data.leads)) throw new Error('invalid-leads-file')
  return data.leads.filter((r): r is RemoteLead => {
    const x = r as Partial<RemoteLead> | null
    return (
      !!x &&
      typeof x.id === 'string' &&
      typeof x.createdAt === 'number' &&
      typeof x.updatedAt === 'number' &&
      isAuthor(x.createdBy) &&
      isAuthor(x.updatedBy)
    )
  })
}

/** 同じ時刻に別の端末で更新された場合も、全端末で同じ方を選ぶための比較 */
function isNewer(a: RemoteLead, b: RemoteLead): boolean {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt
  return a.updatedBy.deviceId > b.updatedBy.deviceId
}

/** 端末のリードとドライブのリードのうち、新しい方を返す。ドライブ側を採用する場合だけ値を返し、そうでなければ null */
export function mergeLead(local: Lead | undefined, remote: RemoteLead): Lead | null {
  if (!local || isNewer(remote, local)) {
    if (remote.deleted) return { ...erasePurged(remote), synced: true }
    return {
      ...emptyTextFields(),
      ...remote,
      // 古いバージョンのファイルには、来場日時・担当者が無い
      metAt: remote.metAt || remote.createdAt,
      staff: remote.staff ?? remote.createdBy.member,
      synced: true,
    }
  }
  return null
}

/** 古いバージョンのファイルに無い項目を補う */
function emptyTextFields() {
  return {
    name: '',
    company: '',
    department: '',
    title: '',
    prefecture: '',
    city: '',
    phone: '',
    email: '',
    importance: '',
    customerType: '',
    interests: [] as string[],
    note: '',
    nextSteps: [],
    photoId: null,
    ocrText: '',
    exhibitionId: '',
    exhibition: '',
  }
}
