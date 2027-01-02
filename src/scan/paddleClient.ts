/**
 * PaddleOCR の読み取りを、別のスレッド（ocr.worker.ts）に頼む。
 * Worker を起動できない端末では、これまで通り画面と同じスレッドで計算する
 */
import type { RGBAImage } from './document.ts'
import type { OcrLine } from './extract.ts'
import type { Box, BoxRead } from './paddle.ts'
import type { GpuMode } from './paddleGpu.ts'

/** 文字の場所と、すでに読んである結果（boxes と同じ順。まだ読んでいなければ null） */
export interface FoundText {
  boxes: Box[]
  reads?: (BoxRead | null)[]
}

type Job =
  | { kind: 'load' }
  | { kind: 'orient'; image: RGBAImage }
  | ({ kind: 'read'; image: RGBAImage } & Partial<FoundText>)

export type WorkerRequest = Job & { id: number; baseUrl: string; gpu: GpuMode }

interface Result {
  times?: number
  boxes?: Box[]
  reads?: (BoxRead | null)[]
  lines?: OcrLine[]
}

export type WorkerResponse = { id: number } & (
  | { kind: 'progress'; phase: 'loading' | 'recognizing'; value: number }
  | { kind: 'gpu'; mode: 'on' | 'off' }
  | { kind: 'error'; message: string }
  | ({ kind: 'done' } & Result)
)

export interface OcrProgress {
  /** 'loading' はデータの準備中、'recognizing' は読み取り中 */
  phase: 'loading' | 'recognizing'
  /** 0〜1 */
  progress: number
}
type Listener = (p: OcrProgress) => void

/** Worker そのものが動かなかった（読み取りの失敗とは分けて、同じスレッドでやり直す） */
class WorkerBrokenError extends Error {}

/**
 * 最後に読んでからこの時間がたったら Worker を終わらせ、モデルと実行用の部品（GPU の分も）が使っていたメモリを返す。
 * 次に読む時は、端末に保存したモデルから準備し直す（範囲を合わせている間に済む）。
 * GPU を試す時間（paddleGpu.ts。長くて2分）より長くすること
 */
const IDLE_MS = 3 * 60_000

let worker: Worker | null = null
let idleTimer: ReturnType<typeof setTimeout> | undefined
let broken = typeof Worker === 'undefined'
let lastId = 0
const waiting = new Map<number, { resolve: (r: Result) => void; reject: (e: Error) => void; onProgress?: Listener }>()

const GPU_KEY = 'leadlog-ocr-gpu'

/** GPU を使うか。ブラウザが新しくなったら、もう一度確かめる */
function gpuMode(): GpuMode {
  const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } }
  // GPU 用の部品は大きく、メモリも使う。メモリの少ない端末・量の分からない端末（iPhone など）では使わない
  if (!('gpu' in nav) || !(nav.deviceMemory && nav.deviceMemory >= 4) || nav.connection?.saveData) return 'off'
  try {
    const { ua, mode } = JSON.parse(localStorage.getItem(GPU_KEY) ?? '{}') as { ua?: string; mode?: string }
    return ua === navigator.userAgent && (mode === 'on' || mode === 'off') ? mode : 'try'
  } catch {
    return 'off'
  }
}

function saveGpuMode(mode: 'on' | 'off') {
  try {
    localStorage.setItem(GPU_KEY, JSON.stringify({ ua: navigator.userAgent, mode }))
  } catch {
    // 覚えられなければ、次に開いた時にもう一度確かめる
  }
}

function getWorker(): Worker {
  if (worker) return worker
  const w = new Worker(new URL('./ocr.worker.ts', import.meta.url), { type: 'module' })
  w.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
    if (data.kind === 'gpu') {
      saveGpuMode(data.mode)
      return
    }
    const job = waiting.get(data.id)
    if (!job) return
    if (data.kind === 'progress' && data.phase === 'loading') {
      // 準備は1回だけなので、準備が終わるのを待っている依頼すべてに進み具合を伝える
      for (const j of waiting.values()) j.onProgress?.({ phase: 'loading', progress: data.value })
      return
    }
    if (data.kind === 'progress') {
      job.onProgress?.({ phase: data.phase, progress: data.value })
      return
    }
    waiting.delete(data.id)
    if (data.kind === 'error') job.reject(new Error(data.message))
    else job.resolve(data)
  }
  const onBroken = () => {
    broken = true
    worker = null
    w.terminate()
    for (const job of waiting.values()) job.reject(new WorkerBrokenError('ocr-worker-failed'))
    waiting.clear()
  }
  w.onerror = (e) => {
    console.error('[ocr-worker]', e.message)
    onBroken()
  }
  w.onmessageerror = onBroken
  return (worker = w)
}

/** しばらく読み取りの依頼がなければ、Worker を終わらせる */
function stopWhenIdle() {
  clearTimeout(idleTimer)
  if (waiting.size > 0) return
  idleTimer = setTimeout(() => {
    worker?.terminate()
    worker = null
  }, IDLE_MS)
}

async function runHere(job: Job, onProgress?: Listener): Promise<Result> {
  const [{ loadPaddle }, { detect, findRotation, readLines }] = await Promise.all([import('./paddleOcr.ts'), import('./paddle.ts')])
  const engine = await loadPaddle((progress) => onProgress?.({ phase: 'loading', progress }))
  if (job.kind === 'load') return {}
  if (job.kind === 'orient') {
    const { times, found } = await findRotation(engine, job.image)
    return { times, boxes: found.boxes, reads: found.boxes.map((b) => found.read.get(b) ?? null) }
  }
  const boxes = job.boxes ?? (await detect(engine, job.image))
  const read = new Map<Box, BoxRead>()
  job.reads?.forEach((r, i) => r && read.set(boxes[i], r))
  const lines = await readLines(engine, job.image, (progress) => onProgress?.({ phase: 'recognizing', progress }), { boxes, read })
  return { lines, boxes }
}

async function run(job: Job, onProgress?: Listener): Promise<Result> {
  if (!broken) {
    clearTimeout(idleTimer)
    try {
      return await new Promise<Result>((resolve, reject) => {
        const w = getWorker()
        const id = ++lastId
        waiting.set(id, { resolve, reject, onProgress })
        const request: WorkerRequest = { ...job, id, baseUrl: document.baseURI, gpu: gpuMode() }
        w.postMessage(request)
      })
    } catch (e) {
      if (!(e instanceof WorkerBrokenError)) throw e
    } finally {
      stopWhenIdle()
    }
  }
  return runHere(job, onProgress)
}

/** 読み取りの準備（モデルの読み込み）をする。2回目からはすぐ返る */
export async function preparePaddle(onProgress?: Listener): Promise<void> {
  await run({ kind: 'load' }, onProgress)
}

/** 名刺の向きを調べる。右に何回（90度ずつ）回せば読めるかと、回した後の画像での文字の場所 */
export async function findCardRotation(image: RGBAImage, onProgress?: Listener): Promise<{ times: number; found: FoundText }> {
  const { times = 0, boxes = [], reads } = await run({ kind: 'orient', image }, onProgress)
  return { times, found: { boxes, reads } }
}

/** 画像の文字を読む。found は、すでに探してある文字の場所（省略すると探す） */
export async function readCard(
  image: RGBAImage,
  found?: FoundText,
  onProgress?: Listener,
): Promise<{ lines: OcrLine[]; boxes: Box[] }> {
  const { lines = [], boxes = [] } = await run({ kind: 'read', image, ...found }, onProgress)
  return { lines, boxes }
}
