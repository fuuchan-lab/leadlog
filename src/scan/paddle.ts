/**
 * PaddleOCR（PP-OCRv5）で文字を読む計算。端末の中で動く（画像はどこにも送らない）。
 * 文字のある場所を探す（検出）→ 1行ずつ読む（認識）の2段階。筆文字・明朝体・字の間を空けた氏名など、
 * tesseract.js が読み違える文字に強い。
 * ブラウザ機能には触れない（ONNX Runtime は呼び出し側から渡す）ので、Node でもテストできる。
 */
import { rotate90, type RGBAImage } from './document.ts'
import type { OcrLine } from './extract.ts'

/** ONNX Runtime のうち、ここで使う部分（onnxruntime-web / onnxruntime-node のどちらでも合う形） */
export interface OrtTensor {
  dims: readonly number[]
  data: ArrayLike<number>
}
export interface OrtSession {
  inputNames: readonly string[]
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>>
}
export interface PaddleEngine {
  det: OrtSession
  rec: OrtSession
  /** 認識の文字の一覧（1行に1文字。モデルの出力の番号は、先頭に「空き」を足した並び） */
  chars: string[]
  tensor: (data: Float32Array, dims: number[]) => unknown
  /** 文字の場所を探す時の、画像の長辺の上限（省略すると DET_MAX_SIDE。遅い端末では小さくする） */
  detMaxSide?: number
}

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** 検出に渡す画像の長辺の上限（32 の倍数にそろえる） */
const DET_MAX_SIDE = 960
/** 文字とみなす確からしさ（検出の出力 0〜1） */
const DET_THRESH = 0.3
/** 文字の領域として採る、領域の中の確からしさの平均 */
const BOX_THRESH = 0.55
/** 検出した領域を広げる割合（検出は文字より少し内側を出すため） */
const UNCLIP = 1.6
/** 認識に渡す画像の高さ */
const REC_HEIGHT = 48
/** 認識に渡す画像の幅の上限（長すぎる行は縮める） */
const REC_MAX_WIDTH = 1600

/** 画像を w×h に縮める・広げる（周りの画素をならして読む。大きく縮める時は、縮める分だけ広くならす） */
export function resizeRgb(img: RGBAImage, box: Box, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h * 3)
  const sx = (box.x1 - box.x0) / w
  const sy = (box.y1 - box.y0) / h
  // 縮める時は、1画素に入る元の画素を縦横 n 個ずつ読んで平均する
  const nx = Math.max(1, Math.min(4, Math.round(sx)))
  const ny = Math.max(1, Math.min(4, Math.round(sy)))
  const { data, width, height } = img
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0
      let g = 0
      let b = 0
      for (let j = 0; j < ny; j++) {
        const fy = Math.min(height - 1, Math.max(0, box.y0 + (y + (j + 0.5) / ny) * sy - 0.5))
        const y0 = Math.floor(fy)
        const y1 = Math.min(height - 1, y0 + 1)
        const wy = fy - y0
        for (let i = 0; i < nx; i++) {
          const fx = Math.min(width - 1, Math.max(0, box.x0 + (x + (i + 0.5) / nx) * sx - 0.5))
          const x0 = Math.floor(fx)
          const x1 = Math.min(width - 1, x0 + 1)
          const wx = fx - x0
          const a = (y0 * width + x0) * 4
          const bb = (y0 * width + x1) * 4
          const c = (y1 * width + x0) * 4
          const d = (y1 * width + x1) * 4
          const w00 = (1 - wx) * (1 - wy)
          const w01 = wx * (1 - wy)
          const w10 = (1 - wx) * wy
          const w11 = wx * wy
          r += data[a] * w00 + data[bb] * w01 + data[c] * w10 + data[d] * w11
          g += data[a + 1] * w00 + data[bb + 1] * w01 + data[c + 1] * w10 + data[d + 1] * w11
          b += data[a + 2] * w00 + data[bb + 2] * w01 + data[c + 2] * w10 + data[d + 2] * w11
        }
      }
      const p = (y * w + x) * 3
      const n = nx * ny
      out[p] = r / n
      out[p + 1] = g / n
      out[p + 2] = b / n
    }
  }
  return out
}

/** 画素（RGB の並び）を、モデルに渡す形（色ごとの面・BGR の順）にする */
function toPlanes(rgb: Float32Array, w: number, h: number, mean: number[], std: number[]): Float32Array {
  const size = w * h
  const out = new Float32Array(size * 3)
  for (let i = 0; i < size; i++) {
    for (let c = 0; c < 3; c++) out[c * size + i] = (rgb[i * 3 + (2 - c)] / 255 - mean[c]) / std[c]
  }
  return out
}

/**
 * 検出の出力（文字らしさの地図）から、文字のある四角を取り出す。
 * つながった領域ごとに外側の四角を取り、少し広げる（名刺は補正済みで傾いていないので、傾いた四角は扱わない）
 */
export function boxesFromMap(prob: ArrayLike<number>, w: number, h: number): Box[] {
  const label = new Int32Array(w * h)
  const boxes: Box[] = []
  const stack: number[] = []
  for (let start = 0; start < w * h; start++) {
    if (label[start] !== 0 || prob[start] < DET_THRESH) continue
    let x0 = w
    let y0 = h
    let x1 = 0
    let y1 = 0
    let sum = 0
    let count = 0
    label[start] = 1
    stack.push(start)
    while (stack.length > 0) {
      const p = stack.pop()!
      const px = p % w
      const py = (p - px) / w
      if (px < x0) x0 = px
      if (px > x1) x1 = px
      if (py < y0) y0 = py
      if (py > y1) y1 = py
      sum += prob[p]
      count++
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy
        if (ny < 0 || ny >= h) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx
          if (nx < 0 || nx >= w) continue
          const q = ny * w + nx
          if (label[q] === 0 && prob[q] >= DET_THRESH) {
            label[q] = 1
            stack.push(q)
          }
        }
      }
    }
    const bw = x1 - x0 + 1
    const bh = y1 - y0 + 1
    if (Math.min(bw, bh) < 3 || sum / count < BOX_THRESH) continue
    // 面積 ÷ 周の長さ に比例して広げる（PaddleOCR の unclip と同じ考え方）
    const d = (bw * bh * UNCLIP) / (2 * (bw + bh))
    boxes.push({ x0: Math.max(0, x0 - d), y0: Math.max(0, y0 - d), x1: Math.min(w, x1 + 1 + d), y1: Math.min(h, y1 + 1 + d) })
  }
  return boxes
}

/** 文字のある四角を探す（画像の座標） */
export async function detect(engine: PaddleEngine, img: RGBAImage): Promise<Box[]> {
  const s = Math.min(1, (engine.detMaxSide ?? DET_MAX_SIDE) / Math.max(img.width, img.height))
  const w = Math.max(32, Math.round((img.width * s) / 32) * 32)
  const h = Math.max(32, Math.round((img.height * s) / 32) * 32)
  const rgb = resizeRgb(img, { x0: 0, y0: 0, x1: img.width, y1: img.height }, w, h)
  const input = toPlanes(rgb, w, h, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225])
  const out = Object.values(await engine.det.run({ [engine.det.inputNames[0]]: engine.tensor(input, [1, 3, h, w]) }))[0]
  const kx = img.width / w
  const ky = img.height / h
  return boxesFromMap(out.data, w, h).map((b) => ({ x0: b.x0 * kx, y0: b.y0 * ky, x1: b.x1 * kx, y1: b.y1 * ky }))
}

/** 1行を読む。文字と、自信の度合い（0〜100。いちばん自信の低い文字に合わせる） */
export async function recognizeBox(engine: PaddleEngine, img: RGBAImage, box: Box): Promise<{ text: string; confidence: number }> {
  const ratio = (box.x1 - box.x0) / Math.max(1, box.y1 - box.y0)
  const w = Math.max(16, Math.min(REC_MAX_WIDTH, Math.round(REC_HEIGHT * ratio)))
  const rgb = resizeRgb(img, box, w, REC_HEIGHT)
  const input = toPlanes(rgb, w, REC_HEIGHT, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5])
  const out = Object.values(await engine.rec.run({ [engine.rec.inputNames[0]]: engine.tensor(input, [1, 3, REC_HEIGHT, w]) }))[0]
  const steps = out.dims[1]
  const classes = out.dims[2]
  let text = ''
  let last = 0
  let sum = 0
  let count = 0
  let lowest = 1
  for (let t = 0; t < steps; t++) {
    let best = 0
    let value = -Infinity
    const base = t * classes
    for (let c = 0; c < classes; c++) {
      const v = out.data[base + c]
      if (v > value) {
        value = v
        best = c
      }
    }
    // 同じ文字が続く・「空き」（0番）は、1文字にまとめる（CTC）
    if (best !== 0 && best !== last) {
      text += engine.chars[best - 1] ?? (best === engine.chars.length + 1 ? ' ' : '')
      sum += value
      count++
      if (value < lowest) lowest = value
    }
    last = best
  }
  // 行の自信は、平均といちばん低い文字の中間（1文字だけ怪しい行を、少し下げる）
  const confidence = count === 0 ? 0 : Math.round(((sum / count) * 0.5 + lowest * 0.5) * 100)
  return { text: text.trim(), confidence }
}

interface Piece extends Box {
  text: string
  confidence: number
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々ー]/u

/**
 * 読んだ四角を行にまとめ、上から下・左から右の順に並べる。
 * 字の間を大きく空けた氏名（「楠 正 澄」）や、姓と名の間を空けた氏名（「五十嵐 直樹」）は、別々の四角になるので、
 * 同じ高さに並んだ、日本語だけの短い四角どうしは1行につなぐ。そのほかの四角は、別の行のままにする
 * （「TEL …」と「FAX …」、左のロゴと右の氏名などを、1行に混ぜないため）
 */
export function groupLines(pieces: Piece[]): OcrLine[] {
  const sorted = [...pieces].filter((p) => p.text !== '').sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1) || a.x0 - b.x0)
  const used = new Set<Piece>()
  const lines: (OcrLine & { y: number; x: number })[] = []
  /** 氏名の一部らしいか（日本語だけの、4文字までの四角。「楠」「正澄」「五十嵐」「直樹」） */
  const isPart = (p: Piece) => {
    const chars = [...p.text]
    return chars.length <= 4 && chars.every((c) => CJK_RE.test(c))
  }
  for (const p of sorted) {
    if (used.has(p)) continue
    used.add(p)
    let row = [p]
    if (isPart(p)) {
      const h = p.y1 - p.y0
      // 同じ高さに並んだ、同じくらいの大きさの四角を左から順に並べ、間の狭いものをつなぐ。
      // 1〜2文字どうしは字の高さの 4.5 倍まで（字の間を大きく空けた氏名）、そのほかは 2.5 倍まで（姓と名の間）
      const same = sorted
        .filter((q) => q === p || (!used.has(q) && isPart(q)))
        .filter((q) => {
          const qh = q.y1 - q.y0
          const overlap = Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0)
          return overlap > 0.6 * Math.min(h, qh) && qh > h * 0.7 && qh < h * 1.4
        })
        .sort((a, b) => a.x0 - b.x0)
      const chains: Piece[][] = []
      for (const q of same) {
        const chain = chains[chains.length - 1]
        const last = chain?.[chain.length - 1]
        const limit = last && [...last.text].length <= 2 && [...q.text].length <= 2 ? 4.5 : 2.5
        const total = chain ? chain.reduce((n, c) => n + [...c.text].length, 0) + [...q.text].length : 0
        if (chain && last && q.x0 - last.x1 < h * limit && total <= 7) chain.push(q)
        else chains.push([q])
      }
      row = chains.find((c) => c.includes(p)) ?? row
      for (const q of row) used.add(q)
    }
    const heights = row.map((q) => q.y1 - q.y0)
    lines.push({
      // 1文字ずつの四角は詰め、2文字以上の四角（姓・名）の間は空ける
      text: row.reduce((text, q, i) => (i === 0 ? q.text : text + ([...row[i - 1].text].length > 1 || [...q.text].length > 1 ? ' ' : '') + q.text), ''),
      height: Math.max(...heights),
      confidence: Math.min(...row.map((q) => q.confidence)),
      y: (row[0].y0 + row[0].y1) / 2,
      x: row[0].x0,
    })
  }
  // 上から下へ。ほぼ同じ高さ（行の高さの半分以内）の行は、左から右へ
  lines.sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.height, b.height) * 0.5 ? a.x - b.x : a.y - b.y))
  return lines.map(({ text, height, confidence }) => ({ text, height, confidence }))
}

/** 1つの四角を読んだ結果 */
export interface BoxRead {
  text: string
  confidence: number
}

/** 文字の場所と、すでに読んである四角の結果（向きを調べた時のもの。同じ四角をもう一度読まないため） */
export interface Found {
  boxes: Box[]
  read: Map<Box, BoxRead>
}

/** 画像の文字を読む。行ごとの文字・字の高さ・自信の度合いを返す。found は、すでに探してある文字の場所（省略すると探す） */
export async function readLines(
  engine: PaddleEngine,
  img: RGBAImage,
  onProgress?: (done: number) => void,
  found?: Found,
): Promise<OcrLine[]> {
  const boxes = found?.boxes ?? (await detect(engine, img))
  onProgress?.(0.3)
  const pieces: Piece[] = []
  for (let i = 0; i < boxes.length; i++) {
    const r = found?.read.get(boxes[i]) ?? (await recognizeBox(engine, img, boxes[i]))
    pieces.push({ ...boxes[i], ...r })
    onProgress?.(0.3 + (0.7 * (i + 1)) / boxes.length)
  }
  return groupLines(pieces)
}

/** 画像を右に times 回（90度ずつ）回した時の、四角の位置 */
export function rotateBox(b: Box, width: number, height: number, times: number): Box {
  const n = ((times % 4) + 4) % 4
  if (n === 1) return { x0: height - b.y1, y0: b.x0, x1: height - b.y0, y1: b.x1 }
  if (n === 2) return { x0: width - b.x1, y0: height - b.y1, x1: width - b.x0, y1: height - b.y0 }
  if (n === 3) return { x0: b.y0, y0: width - b.x1, x1: b.y1, y1: width - b.x0 }
  return b
}

/** 向きを調べるために読む行の数 */
const ROTATION_SAMPLES = 4
/** 向きを調べる行の、長い辺÷短い辺の上限（長い行は読むのに時間がかかるので、短めの行で調べる） */
const ROTATION_MAX_ASPECT = 10
/** この自信の度合い以上で読めた向きは、ほかの向きを試さずに採る */
const ROTATION_SURE = 75
/** 回した向きを採る、自信の度合いの下限と、今の向きとの差の下限 */
const ROTATION_MIN_CONFIDENCE = 55
const ROTATION_MARGIN = 12

/**
 * 名刺の向きを調べる。右に何回（90度ずつ）回せば、文字が読める向きになるか（0〜3）と、
 * その向きに回した画像での文字の場所・読んだ結果（後で全体を読む時に使い回す）。
 * 行をいくつか、向きを変えて読み、自信を持って読めた向きを選ぶ。
 * はっきり良い向きが無い時（縦書きの名刺など）は、回さない（0）
 */
export async function findRotation(engine: PaddleEngine, img: RGBAImage): Promise<{ times: number; image: RGBAImage; found: Found }> {
  const boxes = await detect(engine, img)
  const asIs = { times: 0, image: img, found: { boxes, read: new Map<Box, BoxRead>() } }
  // 向きの分かる、細長い行（長い辺が短い辺の2倍以上）。長すぎない行を先に、大きい順に
  const shaped = boxes
    .map((b, index) => ({ index, w: b.x1 - b.x0, h: b.y1 - b.y0 }))
    .filter(({ w, h }) => Math.max(w, h) >= 2 * Math.min(w, h))
  const short = (p: { w: number; h: number }) => Math.max(p.w, p.h) <= ROTATION_MAX_ASPECT * Math.min(p.w, p.h)
  const samples = shaped.sort((p, q) => Number(short(q)) - Number(short(p)) || q.w * q.h - p.w * p.h).slice(0, ROTATION_SAMPLES)
  if (samples.length === 0) return asIs
  // 横長の行が多ければ「今の向き」か「逆さま」、縦長の行が多ければ「横倒し」（右か左。どちらも読めなければ今の向き）
  const wide = samples.filter(({ w, h }) => w > h).length
  const candidates = wide * 2 >= samples.length ? [0, 2] : [1, 3, 0]
  const tried: { times: number; score: number; image: RGBAImage; found: Found }[] = []
  for (const times of candidates) {
    const image = rotate90(img, times)
    const turned = boxes.map((b) => rotateBox(b, img.width, img.height, times))
    const read = new Map<Box, BoxRead>()
    let sum = 0
    for (const { index } of samples) {
      const r = await recognizeBox(engine, image, turned[index])
      read.set(turned[index], r)
      // 1文字しか読めない行は、たまたま読めただけのことが多いので数えない
      if ([...r.text].length >= 2) sum += r.confidence
    }
    tried.push({ times, score: sum / samples.length, image, found: { boxes: turned, read } })
    // 十分に自信を持って読めたら、ほかの向きは試さない
    if (sum / samples.length >= ROTATION_SURE) break
  }
  const best = tried.reduce((a, c) => (c.score > a.score ? c : a))
  const now = tried.find((c) => c.times === 0)
  if (best.times === 0) return { times: 0, image: img, found: best.found }
  // 回す向きは、十分に読めて、今の向き（試していれば）よりはっきり良い時だけ採る
  const ok = best.score >= ROTATION_MIN_CONFIDENCE && (!now || best.score >= now.score + ROTATION_MARGIN)
  if (ok) return { times: best.times, image: best.image, found: best.found }
  return now ? { times: 0, image: img, found: now.found } : asIs
}
