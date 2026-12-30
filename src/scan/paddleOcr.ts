/**
 * PaddleOCR（PP-OCRv5）をブラウザで動かす部分。モデル（ocr/ フォルダー）と実行用の部品（ONNX Runtime の wasm）は、
 * このサイト自身から読み込む。外部のサーバーには何も送らず、名刺の画像は端末の中だけで読む。
 * 一度読み込んだモデルは端末に保存されるので（vite.config.ts の runtimeCaching）、電波のない会場でも読み取れる。
 * 計算そのものは paddle.ts
 */
import type { PaddleEngine, OrtSession } from './paddle.ts'
import { withGpu, type GpuMode } from './paddleGpu.ts'

/** 読み込むファイル（public/ocr/）。大きさは、進み具合を出すための目安（バイト） */
const FILES = {
  det: { path: 'ocr/PP-OCRv5_mobile_det.onnx', size: 4_750_000 },
  rec: { path: 'ocr/PP-OCRv5_mobile_rec.onnx', size: 16_560_000 },
  dict: { path: 'ocr/ppocrv5_dict.txt', size: 74_000 },
}
const TOTAL = Object.values(FILES).reduce((n, f) => n + f.size, 0)

const urlOf = (path: string, base = document.baseURI) => new URL(path, base).href

let enginePromise: Promise<PaddleEngine> | null = null
let ready = false

/** ファイルを読み込む。読み込んだ量を onBytes に伝える */
async function download(path: string, onBytes: (n: number) => void, base?: string): Promise<ArrayBuffer> {
  const res = await fetch(urlOf(path, base))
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

/** 実行用の部品（ONNX Runtime の wasm）。速い版と、古い端末用の版（SIMD を使わない） */
const RUNTIME_WASM = {
  fast: new URL('../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', import.meta.url).href,
  legacy: new URL('../../node_modules/onnxruntime-web-legacy/dist/ort-wasm.wasm', import.meta.url).href,
}

let fast: boolean | null = null

/** この端末で、速い実行用の部品を動かせるか（WebAssembly の SIMD が要る。iPhone は iOS 16.4 から） */
function canRunFast(): boolean {
  if (fast === null) {
    try {
      // SIMD の命令を1つだけ含む、小さな WebAssembly のモジュール。対応していれば「正しい」と判定される
      const probe = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]
      fast = WebAssembly.validate(new Uint8Array(probe))
    } catch {
      fast = false
    }
  }
  return fast
}

/** 古い端末で、文字の場所を探す時の画像の長辺 */
const LEGACY_DET_MAX_SIDE = 704

/**
 * 実行用の部品（ONNX Runtime）を読み込む。
 * 古い端末（iOS 15 の iPhone 7 など。SIMD が無い）では、SIMD を使わない部品のある以前の版（1.18）を使う。計算は数倍遅い
 */
async function loadRuntime() {
  if (canRunFast()) {
    const ort = await import('onnxruntime-web/wasm')
    // GitHub Pages では複数スレッド（SharedArrayBuffer）を使えないので、1スレッドで動かす
    ort.env.wasm.numThreads = 1
    return ort
  }
  // 以前の版は型の書き方が違って読み込めないので、今の版の型として扱う（ここで使う部分は同じ形）
  // @ts-expect-error 以前の版の型定義は、モジュールの形になっていない
  const ort = (await import('onnxruntime-web-legacy/wasm')) as typeof import('onnxruntime-web/wasm')
  const wasm = ort.env.wasm as unknown as { numThreads: number; simd: boolean; proxy: boolean; wasmPaths: Record<string, string> }
  wasm.numThreads = 1
  wasm.simd = false
  wasm.proxy = false
  wasm.wasmPaths = {
    'ort-wasm.wasm': RUNTIME_WASM.legacy,
  }
  return ort
}

interface LoadOptions {
  /** モデルを探す場所（Worker の中では document が無いので、渡してもらう） */
  baseUrl?: string
  /** 文字の場所を探す計算に GPU を使うか（省略すると使わない） */
  gpu?: GpuMode
  onGpuDecided?: (mode: 'on' | 'off') => void
}

/** モデルを読み込んで、読み取りの準備をする（2回目からはすぐ返る）。onProgress は 0〜1 */
export function loadPaddle(onProgress?: (p: number) => void, { baseUrl, gpu = 'off', onGpuDecided }: LoadOptions = {}): Promise<PaddleEngine> {
  enginePromise ??= (async () => {
    let loaded = 0
    const onBytes = (n: number) => {
      loaded += n
      onProgress?.(Math.min(0.99, loaded / TOTAL))
    }
    // 大きい部品なので、使う時だけ読み込む
    const [ort, det, rec, dict] = await Promise.all([
      loadRuntime(),
      download(FILES.det.path, onBytes, baseUrl),
      download(FILES.rec.path, onBytes, baseUrl),
      download(FILES.dict.path, onBytes, baseUrl),
    ])
    const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' } as const
    const detSession = await ort.InferenceSession.create(new Uint8Array(det), options)
    const recSession = await ort.InferenceSession.create(new Uint8Array(rec), options)
    const chars = new TextDecoder().decode(dict).replace(/\r?\n$/, '').split(/\r?\n/)
    ready = true
    onProgress?.(1)
    const cpuDet = detSession as unknown as OrtSession
    const engine: PaddleEngine = {
      det:
        gpu === 'off'
          ? cpuDet
          : withGpu(cpuDet, {
              mode: gpu,
              // 読み込んだモデルはメモリに残していないので、端末に保存されたものを読み直す
              loadModel: async () => new Uint8Array(await download(FILES.det.path, () => {}, baseUrl)),
              onDecided: (mode) => onGpuDecided?.(mode),
            }),
      rec: recSession as unknown as OrtSession,
      chars,
      tensor: (data: Float32Array, dims: number[]) => new ort.Tensor('float32', data, dims),
      // 古い端末は計算が数倍遅いので、文字の場所を探す画像を小さくして、待ち時間を減らす
      detMaxSide: canRunFast() ? undefined : LEGACY_DET_MAX_SIDE,
    }
    return engine
  })().catch((e: unknown) => {
    enginePromise = null // 通信の失敗などの後に、もう一度試せるようにする
    throw e
  })
  return enginePromise
}

/** 読み取りに使うファイル（この端末で使う分） */
const neededUrls = () => [...Object.values(FILES).map((f) => urlOf(f.path)), canRunFast() ? RUNTIME_WASM.fast : RUNTIME_WASM.legacy]

/** 読み取りの部品が、すべてこの端末に保存されているか（電波がなくても読み取れるか） */
export async function isPaddleStored(): Promise<boolean> {
  if (typeof caches === 'undefined') return false
  const found = await Promise.all(neededUrls().map((url) => caches.match(url)))
  return found.every((r) => r !== undefined)
}

/** ダウンロードした部品を入れておく場所（vite.config.ts の runtimeCaching と同じ名前。読み取りの時は、ここから読む） */
const CACHE_NAME = 'paddle-ocr'
let prefetching: Promise<void> | null = null

/**
 * 読み取りに使う部品（モデル・辞書・実行用の wasm。合わせて約 30MB）を、先にダウンロードして端末に保存しておく。
 * 電波のあるうちに済ませておけば、会場では最初の1枚からすぐ読める。
 * 保存済みのものは取りに行かない。計算の準備（メモリに広げる）はしないので、画面は重くならない。失敗しても何もしない
 */
export function prefetchPaddle(): Promise<void> {
  prefetching ??= (async () => {
    if (ready || typeof caches === 'undefined') return
    const cache = await caches.open(CACHE_NAME)
    // 大きいので1つずつ（ほかの通信の邪魔をしないように）
    for (const url of neededUrls()) {
      if (!navigator.onLine) return
      if (await caches.match(url)) continue
      const res = await fetch(url)
      if (!res.ok) throw new Error(`ocr-prefetch-failed: ${url} ${res.status}`)
      // Service Worker が動いていれば、読み込んだ時に保存される（CacheFirst）。動いていない時（初めて開いた時など）は、ここで保存する
      if (navigator.serviceWorker?.controller) await res.arrayBuffer()
      else await cache.put(url, res)
    }
  })()
    .catch((e: unknown) => console.warn('[ocr-prefetch]', e))
    .finally(() => {
      prefetching = null
    })
  return prefetching
}
