/**
 * 文字の読み取り（OCR）。tesseract.js（端末の中で動く OCR）を使い、日本語と英語を読む。
 * 初回だけ、読み取り用のデータ（数十MB）をダウンロードする。以降はブラウザに保存されたものを使うので、
 * 展示会場の回線が弱くても読み取れる（設定の「OCRの準備」で、事前にダウンロードしておける）。
 */
import type { Worker } from 'tesseract.js'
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

export const isOcrReady = () => ready

/** 読み取り用のデータを先にダウンロードしておく */
export async function prepareOcr(onProgress?: Listener): Promise<void> {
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
 * 名刺を読み取って、項目を取り出す。
 * 1回目は1段の文章として読む（PSM 4）。2回目は、縮めた画像を、文字がまばらに散った名刺向けの読み方（PSM 11）で読む
 * （小さいのですぐ終わる）。氏名は、読み方を変えても同じに読めた候補を選ぶ（大きな字・字の間を空けた氏名は、
 * 1回の読み取りでは自信が低く出たり、行ごと落ちたりするため）。
 * それでも氏名か会社名が見つからない時だけ、元の大きさ（PSM 11）と、さらに縮めた画像でも読む。
 * 氏名のほかの項目は、先に読めたものを優先し、空いている項目だけを後の結果で埋める
 */
export async function recognizeCard(image: HTMLCanvasElement, onProgress?: Listener): Promise<{ text: string; fields: Extracted }> {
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
