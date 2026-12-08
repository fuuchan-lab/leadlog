/**
 * PaddleOCR（PP-OCRv5）をブラウザで動かす部分。モデル（ocr/ フォルダー）と実行用の部品（ONNX Runtime の wasm）は、
 * このサイト自身から読み込む。外部のサーバーには何も送らず、名刺の画像は端末の中だけで読む。
 * 一度読み込んだモデルは端末に保存されるので（vite.config.ts の runtimeCaching）、電波のない会場でも読み取れる。
 * 計算そのものは paddle.ts
 */
import type { PaddleEngine, OrtSession } from './paddle.ts'

/** 読み込むファイル（public/ocr/）。大きさは、進み具合を出すための目安（バイト） */
const FILES = {
  det: { path: 'ocr/PP-OCRv5_mobile_det.onnx', size: 4_750_000 },
  rec: { path: 'ocr/PP-OCRv5_mobile_rec.onnx', size: 16_560_000 },
  dict: { path: 'ocr/ppocrv5_dict.txt', size: 74_000 },
}
const TOTAL = Object.values(FILES).reduce((n, f) => n + f.size, 0)

const urlOf = (path: string) => new URL(path, document.baseURI).href

let enginePromise: Promise<PaddleEngine> | null = null
let ready = false

export const isPaddleReady = () => ready

/** ファイルを読み込む。読み込んだ量を onBytes に伝える */
async function download(path: string, onBytes: (n: number) => void): Promise<ArrayBuffer> {
  const res = await fetch(urlOf(path))
  if (!res.ok) throw new Error(`ocr-download-failed: ${path} ${res.status}`)
  if (!res.body) {
    const buf = await res.arrayBuffer()
    onBytes(buf.byteLength)
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
    onBytes(value.byteLength)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out.buffer
}

let supported: boolean | null = null

/** この端末で PaddleOCR を動かせるか（WebAssembly の SIMD が要る。iPhone は iOS 16.4 から） */
export function canRunPaddle(): boolean {
  if (supported === null) {
    try {
      // SIMD の命令を1つだけ含む、小さな WebAssembly のモジュール。対応していれば「正しい」と判定される
      const probe = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]
      supported = typeof WebAssembly === 'object' && WebAssembly.validate(new Uint8Array(probe))
    } catch {
      supported = false
    }
  }
  return supported
}

/** モデルを読み込んで、読み取りの準備をする（2回目からはすぐ返る）。onProgress は 0〜1 */
export function loadPaddle(onProgress?: (p: number) => void): Promise<PaddleEngine> {
  // 古い端末（iOS 16.3 以前など）は、動かすのに必要な機能が無い。数十MB を読み込む前にやめる（呼び出し側は以前の方法で読む）
  if (!canRunPaddle()) return Promise.reject(new Error('ocr-unsupported'))
  enginePromise ??= (async () => {
    let loaded = 0
    const onBytes = (n: number) => {
      loaded += n
      onProgress?.(Math.min(0.99, loaded / TOTAL))
    }
    // 大きい部品なので、使う時だけ読み込む
    const [ort, det, rec, dict] = await Promise.all([
      import('onnxruntime-web/wasm'),
      download(FILES.det.path, onBytes),
      download(FILES.rec.path, onBytes),
      download(FILES.dict.path, onBytes),
    ])
    // GitHub Pages では複数スレッド（SharedArrayBuffer）を使えないので、1スレッドで動かす
    ort.env.wasm.numThreads = 1
    const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' } as const
    const detSession = await ort.InferenceSession.create(new Uint8Array(det), options)
    const recSession = await ort.InferenceSession.create(new Uint8Array(rec), options)
    const chars = new TextDecoder().decode(dict).replace(/\r?\n$/, '').split(/\r?\n/)
    ready = true
    onProgress?.(1)
    const engine: PaddleEngine = {
      det: detSession as unknown as OrtSession,
      rec: recSession as unknown as OrtSession,
      chars,
      tensor: (data: Float32Array, dims: number[]) => new ort.Tensor('float32', data, dims),
    }
    return engine
  })().catch((e: unknown) => {
    enginePromise = null // 通信の失敗などの後に、もう一度試せるようにする
    throw e
  })
  return enginePromise
}
