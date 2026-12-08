/** 画像ファイルとキャンバスのやり取り（ブラウザ機能を使う部分）。計算そのものは document.ts */
import {
  defaultQuad,
  detectDocument,
  refineQuad,
  enhanceDocument,
  enhanceDocumentColor,
  outputSize,
  rotate90,
  scaleQuad,
  warpQuad,
  type Quad,
  type RGBAImage,
} from './document.ts'
import { decodeImage } from './decode.ts'

/** 読み込む写真の長辺の上限。スマホの写真（4000px 以上）をそのまま扱うと重いため */
const LOAD_MAX_SIDE = 2400
/** 四隅を探す時の長辺。小さくして速くする */
const DETECT_MAX_SIDE = 360
/** OCR に渡す画像の長辺の下限。名刺の小さい文字（住所など）が、OCR の読みやすい大きさになる */
const OCR_MIN_SIDE = 1600
/** 見つけた四隅を、正確に合わせ直す時の長辺 */
const REFINE_MAX_SIDE = 1000

function newCanvas(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  return c
}

function readPixels(source: CanvasImageSource, width: number, height: number): RGBAImage {
  const c = newCanvas(width, height)
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(source, 0, 0, width, height)
  const { data } = ctx.getImageData(0, 0, width, height)
  return { data, width, height }
}

/** 写真を読み込む（撮影した向きに合わせて回し、大きすぎれば縮める） */
export async function loadPhoto(file: Blob): Promise<RGBAImage> {
  const photo = await decodeImage(file)
  try {
    const s = Math.min(1, LOAD_MAX_SIDE / Math.max(photo.width, photo.height))
    return readPixels(photo.source, Math.max(1, Math.round(photo.width * s)), Math.max(1, Math.round(photo.height * s)))
  } finally {
    photo.close()
  }
}

export function toCanvas(img: RGBAImage): HTMLCanvasElement {
  const c = newCanvas(img.width, img.height)
  // 画素のバイト列は写さずに、そのまま渡す（大きい写真で数十MB の写しを作らないため）
  c.getContext('2d')!.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0)
  return c
}

/** 範囲を合わせる画面の下絵。画面に出すだけなので、長辺を小さくしてから JPEG にする（軽く、速く） */
export function previewUrl(img: RGBAImage, maxSide = 1200): string {
  const s = Math.min(1, maxSide / Math.max(img.width, img.height))
  const full = toCanvas(img)
  if (s === 1) return full.toDataURL('image/jpeg', 0.8)
  const c = newCanvas(Math.round(img.width * s), Math.round(img.height * s))
  c.getContext('2d')!.drawImage(full, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.8)
}

/** 名刺・バッジの四隅を探す（写真の座標）。見つからなければ、写真の端から少し内側の四角 */
export function findDocument(img: RGBAImage): { quad: Quad; found: boolean } {
  const s = Math.min(1, DETECT_MAX_SIDE / Math.max(img.width, img.height))
  const w = Math.max(1, Math.round(img.width * s))
  const h = Math.max(1, Math.round(img.height * s))
  // 縮める元のキャンバスは1回だけ作って使い回す
  let full: HTMLCanvasElement | null = null
  const source = () => (full ??= toCanvas(img))
  const small = s < 1 ? readPixels(source(), w, h) : img
  const quad = detectDocument(small)
  if (!quad) return { quad: defaultQuad(img.width, img.height), found: false }
  // 小さい画像で見つけた四隅を、大きめの画像で名刺の縁にぴったり合わせ直す
  const sm = Math.min(1, REFINE_MAX_SIDE / Math.max(img.width, img.height))
  const mid = sm < 1 ? readPixels(source(), Math.round(img.width * sm), Math.round(img.height * sm)) : img
  const refined = refineQuad(mid, scaleQuad(quad, sm / s))
  return { quad: scaleQuad(refined, 1 / sm), found: true }
}

/**
 * 四隅の範囲を長方形に直し、向きを直す。
 * color は保存・表示用のカラー画像、gray は文字の読み取り（OCR）用の白黒の書類風画像
 * （gray は、使う時に初めて作る。ふつうはカラーだけで読めるので、作らずに済む）
 */
export function makeDocument(img: RGBAImage, quad: Quad, rotation: number): { color: RGBAImage; gray: () => RGBAImage } {
  const size = outputSize(quad)
  const warped = warpQuad(img, quad, size.width, size.height)
  let gray: RGBAImage | null = null
  return {
    color: rotate90(enhanceDocumentColor(warped), rotation),
    gray: () => {
      if (!gray) {
        // OCR 用は、小さく写った名刺でも長辺 OCR_MIN_SIDE まで引き伸ばす（元の写真から補間するので、後で拡大するよりきれい）
        const ocrSize = outputSize(quad, OCR_MIN_SIDE, OCR_MIN_SIDE)
        const forOcr = ocrSize.width > size.width ? warpQuad(img, quad, ocrSize.width, ocrSize.height) : warped
        gray = rotate90(enhanceDocument(forOcr), rotation)
      }
      return gray
    },
  }
}

export function canvasToJpeg(canvas: HTMLCanvasElement, quality = 0.85): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('image-encode-failed'))), 'image/jpeg', quality)
  })
}
