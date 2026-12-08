/**
 * 文字の読み取り（OCR）。端末の中だけで読む（名刺の画像は、どこにも送らない）。
 * ふつうは PaddleOCR（PP-OCRv5。paddle.ts）で読む。筆文字・明朝体・字の間を空けた氏名にも強い。
 * PaddleOCR を読み込めない・動かせない端末では、tesseract.js で読む（以前の方法）。
 * 初回だけ、読み取り用のデータ（数十MB）をダウンロードする。以降はブラウザに保存されたものを使うので、
 * 展示会場の回線が弱くても読み取れる（設定の「OCRの準備」で、事前にダウンロードしておける）。
 */
import type { Worker } from 'tesseract.js'
import { rotate90, type RGBAImage } from './document.ts'
import type { Found } from './paddle.ts'
import { chooseName, extractWithNames, mergeMissing, type Extracted, type OcrLine } from './extract.ts'

export interface OcrProgress {
  /** 'loading' はデータの準備中、'recognizing' は読み取り中 */
  phase: 'loading' | 'recognizing'
  /** 0〜1 */
  progress: number
}

type Listener = (p: OcrProgress) => void

let workerPromise: Promise<Worker> | null = null
let listener: Listener | null = null
let ready = false
/** 読み方（ページの分け方）の番号。tesseract.js を読み込んだ後に入る */
let psm: { column: string; sparse: string } | null = null

function getWorker(): Promise<Worker> {
  workerPromise ??= (async () => {
    // 大きいライブラリなので、使う時だけ読み込む
    const { createWorker, PSM } = await import('tesseract.js')
    const worker = await createWorker(['jpn', 'eng'], 1, {
      logger: (m) => {
        const phase = m.status === 'recognizing text' ? 'recognizing' : 'loading'
        listener?.({ phase, progress: typeof m.progress === 'number' ? m.progress : 0 })
      },
    })
    // 文字の大きさがまちまちな1段の文章として読む（PSM 4）。名刺では、自動（PSM 3）より
    // 大きな氏名や会社名を読み落としにくい（合成した名刺30枚で、氏名 16/30 → 29/30）
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_COLUMN })
    psm = { column: PSM.SINGLE_COLUMN, sparse: PSM.SPARSE_TEXT }
    ready = true
    return worker
  })().catch((e: unknown) => {
    workerPromise = null // 通信の失敗などの後に、もう一度試せるようにする
    throw e
  })
  return workerPromise
}

const paddle = () => import('./paddleOcr.ts')
/** PaddleOCR の準備ができているか（paddleOcr.ts を読み込んだ後に分かる） */
let paddleReady = false

export const isOcrReady = () => ready || paddleReady

/** 読み取り用のデータを先にダウンロードしておく。PaddleOCR を用意できない時は、tesseract.js を用意する */
export async function prepareOcr(onProgress?: Listener): Promise<void> {
  try {
    const { loadPaddle } = await paddle()
    await loadPaddle((progress) => onProgress?.({ phase: 'loading', progress }))
    paddleReady = true
    return
  } catch (e) {
    console.error('[paddle-prepare]', e)
  }
  listener = onProgress ?? null
  try {
    await getWorker()
  } finally {
    listener = null
  }
}

export interface OcrResult {
  text: string
  lines: OcrLine[]
}

export async function recognize(image: HTMLCanvasElement, onProgress?: Listener, sparse = false): Promise<OcrResult> {
  listener = onProgress ?? null
  const worker = await getWorker()
  try {
    if (sparse && psm) await worker.setParameters({ tessedit_pageseg_mode: psm.sparse as never })
    const { data } = await worker.recognize(image, {}, { text: true, blocks: true })
    const lines: OcrLine[] = []
    for (const block of data.blocks ?? []) {
      for (const para of block.paragraphs) {
        for (const line of para.lines) {
          const text = line.text.replace(/\n/g, ' ').trim()
          if (text) {
            lines.push({
              text,
              height: line.rowAttributes?.rowHeight || line.bbox.y1 - line.bbox.y0,
              confidence: line.confidence,
            })
          }
        }
      }
    }
    return { text: data.text.trim(), lines }
  } finally {
    if (sparse && psm) await worker.setParameters({ tessedit_pageseg_mode: psm.column as never })
    listener = null
  }
}

/** 画像を、長辺が side になるように縮める */
function shrink(image: HTMLCanvasElement, side: number): HTMLCanvasElement {
  const s = Math.min(1, side / Math.max(image.width, image.height))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(image.width * s))
  c.height = Math.max(1, Math.round(image.height * s))
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, c.width, c.height)
  return c
}

/** 氏名を読むために縮める大きさ（長辺）。OCR は大きすぎる字（氏名）を読み違えるので、縮めた画像でも読む */
const NAME_SIDE = 800
/** 氏名が見つからない時に、さらに縮める大きさ（とても大きい字・筆文字の氏名） */
const NAME_SIDE_SMALL = 560

/**
 * 補正した名刺の画像。color は保存する写真と同じカラー。gray は白黒にコントラストを広げたもの
 * （作るのに時間がかかるので、要る時にだけ作る。カラーで氏名を読めなかった時と、tesseract.js で読む時）
 */
export interface CardImages {
  color: RGBAImage
  gray: () => RGBAImage
}

/** 向きを調べた時に探した、文字の場所と読んだ結果（同じ画像を読む時に使い回す） */
const foundIn = new WeakMap<RGBAImage, Found>()

/** 読み取りの準備を先に始めておく（名刺の範囲を合わせている間に済ませて、待ち時間を減らす）。失敗しても何もしない */
export function warmOcr(): void {
  void paddle()
    .then(({ loadPaddle }) => loadPaddle())
    .then(() => {
      paddleReady = true
    })
    .catch(() => {})
}

/**
 * 名刺の向きを自動で直す（横倒し・逆さまに撮った名刺を、文字が読める向きに回す）。
 * PaddleOCR で、向きを変えて読み比べる。PaddleOCR を使えない端末や、はっきりしない時は、そのまま返す
 */
export async function orientCard(images: CardImages, onProgress?: Listener): Promise<CardImages> {
  try {
    const { loadPaddle } = await paddle()
    const engine = await loadPaddle((progress) => onProgress?.({ phase: 'loading', progress }))
    paddleReady = true
    const { findRotation } = await import('./paddle.ts')
    const { times, image, found } = await findRotation(engine, images.color)
    foundIn.set(image, found)
    if (times === 0) return images
    let gray: RGBAImage | null = null
    return { color: image, gray: () => (gray ??= rotate90(images.gray(), times)) }
  } catch (e) {
    console.error('[orient]', e)
    return images
  }
}

/**
 * PaddleOCR で読む。まずカラーの画像を読み、氏名が見つからない時だけ、白黒の画像でも読んで補う
 * （色の薄い字・地の模様で読み落とした行は、コントラストを広げた白黒の方が読めることがある）。
 * 白黒の画像は、文字の場所を探し直さず、カラーで見つけた場所を読む
 */
async function recognizeWithPaddle(images: CardImages, onProgress?: Listener): Promise<{ text: string; fields: Extracted }> {
  const { loadPaddle } = await paddle()
  const engine = await loadPaddle((progress) => onProgress?.({ phase: 'loading', progress }))
  paddleReady = true
  const { detect, readLines } = await import('./paddle.ts')
  const recognizing = (progress: number) => onProgress?.({ phase: 'recognizing', progress })
  const found = foundIn.get(images.color) ?? { boxes: await detect(engine, images.color), read: new Map() }
  const lines = await readLines(engine, images.color, recognizing, found)
  const base = extractWithNames(lines)
  let fields = base.fields
  if (!fields.name) {
    const gray = images.gray()
    const kx = gray.width / images.color.width
    const ky = gray.height / images.color.height
    const boxes = found.boxes.map((b) => ({ x0: b.x0 * kx, y0: b.y0 * ky, x1: b.x1 * kx, y1: b.y1 * ky }))
    const next = extractWithNames(await readLines(engine, gray, recognizing, { boxes, read: new Map() }))
    fields = mergeMissing(fields, next.fields)
    fields.name = chooseName([base.names, next.names])
  }
  return { text: lines.map((l) => l.text).join('\n'), fields }
}

/**
 * 名刺を読み取って、項目を取り出す。
 * ふつうは PaddleOCR で読む。読み込めない・動かせない時は、以下の tesseract.js で読む
 * （toCanvas は、白黒の画像をキャンバスにする関数。tesseract.js に渡す）。
 *
 * tesseract.js: 1回目は1段の文章として読む（PSM 4）。2回目は、縮めた画像を、文字がまばらに散った名刺向けの
 * 読み方（PSM 11）で読む（小さいのですぐ終わる）。氏名は、読み方を変えても同じに読めた候補を選ぶ
 * （大きな字・字の間を空けた氏名は、1回の読み取りでは自信が低く出たり、行ごと落ちたりするため）。
 * それでも氏名か会社名が見つからない時だけ、元の大きさ（PSM 11）と、さらに縮めた画像でも読む。
 * 氏名のほかの項目は、先に読めたものを優先し、空いている項目だけを後の結果で埋める
 */
export async function recognizeCard(
  images: CardImages,
  toCanvas: (img: RGBAImage) => HTMLCanvasElement,
  onProgress?: Listener,
): Promise<{ text: string; fields: Extracted }> {
  try {
    return await recognizeWithPaddle(images, onProgress)
  } catch (e) {
    console.error('[paddle-ocr]', e)
  }
  const image = toCanvas(images.gray())
  const first = await recognize(image, onProgress)
  const base = extractWithNames(first.lines)
  let fields = base.fields
  const names = [base.names]
  const again = async (source: HTMLCanvasElement) => {
    const next = extractWithNames((await recognize(source, onProgress, true)).lines)
    fields = mergeMissing(fields, next.fields)
    names.push(next.names)
    fields.name = chooseName(names)
  }
  try {
    await again(shrink(image, NAME_SIDE))
    if (!fields.name || !fields.company) {
      await again(image)
      await again(shrink(image, NAME_SIDE_SMALL))
    }
  } catch (e) {
    console.error('[ocr-more-passes]', e)
  }
  return { text: first.text, fields }
}
