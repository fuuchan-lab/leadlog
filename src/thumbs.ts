/**
 * 一覧に出す、小さい写真。保存した画像（長辺1600px ほど）をそのまま小さく表示すると、1枚ごとに数MB に広げたまま残り、
 * 「もっと見る」で数百枚を出した時に数百MB のメモリを使うので、表示の大きさまで縮めたものを使う
 */
import { mapLimit } from './mapLimit.ts'
import { loadLeadPhoto } from './photos.ts'
import { decodeImage } from './scan/decode.ts'

/** 短い辺の長さ（.thumb は 96px。画素の細かいスマホの3倍の画面に合わせる） */
const SHORT_SIDE = 288
/** 作った小さい写真を覚えておく枚数（1枚 20KB ほど） */
const MAX_CACHED = 300

const cache = new Map<string, Blob>()

async function shrink(photo: Blob): Promise<Blob> {
  const image = await decodeImage(photo)
  try {
    const s = SHORT_SIDE / Math.min(image.width, image.height)
    if (s >= 1) return photo
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(image.width * s)
    canvas.height = Math.round(image.height * s)
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image.source, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b ?? photo), 'image/jpeg', 0.88))
  } finally {
    image.close()
  }
}

/** 縮めるのを待っている写真。一度に広げる枚数を抑えるため、2枚ずつ処理する */
let queue: (() => Promise<void>)[] = []
let running = false

async function drain() {
  if (running) return
  running = true
  while (queue.length > 0) {
    const jobs = queue
    queue = []
    await mapLimit(jobs, 2, (job) => job())
  }
  running = false
}

/** 一覧用の小さい写真。画像が無ければ null */
export async function loadThumb(photoId: string): Promise<Blob | null> {
  const cached = cache.get(photoId)
  if (cached) return cached
  const photo = await loadLeadPhoto(photoId)
  if (!photo) return null
  return new Promise((resolve) => {
    queue.push(async () => {
      try {
        const thumb = await shrink(photo)
        if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!)
        cache.set(photoId, thumb)
        resolve(thumb)
      } catch {
        // 縮められない（壊れている等）時は元の画像を返す。表示の失敗として、取り直しの処理に進む
        resolve(photo)
      }
    })
    void drain()
  })
}
