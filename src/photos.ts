/**
 * リードの画像を取り出す。この端末に無ければ（他の端末で撮った画像）、ログイン中ならドライブから取ってきて保存する。
 * 一覧を開くたびに全員の画像を取りに行かないよう、表示する時にだけ取りに行く。
 */
import { deletePhoto, getPhoto, getPhotoInfo, putPhoto } from './db.ts'
import { downloadBlob, ensureFolder, findFileId, hasAccessToken } from './drive.ts'
import { photoFileName } from './syncMerge.ts'

const inflight = new Map<string, Promise<Blob | null>>()

/** 同期の時にフォルダーの一覧から分かった、名刺画像のファイル名 → ドライブのファイル ID（1枚ずつ探す手間を省く） */
const knownFiles = new Map<string, string>()

export function rememberPhotoFiles(files: { name: string; id: string }[]) {
  for (const f of files) if (f.name.startsWith('card-')) knownFiles.set(f.name, f.id)
  for (const notify of listeners) notify()
}

const listeners = new Set<() => void>()

/**
 * まだ表示できていない画像が、ドライブにあると分かった時に知らせてもらう（電波のない時・ログインの前に開いた一覧で、
 * 後から画像を出すため）。戻り値を呼ぶと、知らせるのをやめる
 */
export function onPhotoAvailable(photoId: string, notify: () => void): () => void {
  const check = () => {
    if (knownFiles.has(photoFileName(photoId))) notify()
  }
  listeners.add(check)
  return () => void listeners.delete(check)
}

/** ドライブから同時に取りに行く画像の数（展示会場の弱い回線と、ドライブの回数の制限のため） */
const MAX_DOWNLOADS = 4
let active = 0
const waiting: (() => void)[] = []

async function withDownloadSlot<T>(job: () => Promise<T>): Promise<T> {
  if (active >= MAX_DOWNLOADS) await new Promise<void>((resolve) => waiting.push(resolve))
  active++
  try {
    return await job()
  } finally {
    active--
    waiting.shift()?.()
  }
}

export function loadLeadPhoto(photoId: string): Promise<Blob | null> {
  const running = inflight.get(photoId)
  if (running) return running
  const job = (async () => {
    const local = await getPhoto(photoId)
    if (local) return local.blob
    if (!hasAccessToken() || navigator.onLine === false) return null
    try {
      const name = photoFileName(photoId)
      const blob = await withDownloadSlot(async () => {
        const fileId = knownFiles.get(name) ?? (await findFileId(await ensureFolder(), name))
        return fileId ? downloadBlob(fileId) : null
      })
      if (!blob) return null
      await putPhoto({ id: photoId, blob, synced: true })
      return blob
    } catch (e) {
      console.error('[photo]', e)
      return null
    }
  })().finally(() => inflight.delete(photoId))
  inflight.set(photoId, job)
  return job
}

/**
 * 画像を表示できなかった時（端末に保存した画像が壊れていた時など）に、ドライブから取り直す。
 * まだドライブに上げていない画像は、消すと失われるので取り直さない。取り直せなければ null
 */
export async function reloadLeadPhoto(photoId: string): Promise<Blob | null> {
  const info = await getPhotoInfo(photoId)
  if (info && !info.synced) return null
  if (!hasAccessToken() || navigator.onLine === false) return null
  if (info) await deletePhoto(photoId)
  return loadLeadPhoto(photoId)
}
