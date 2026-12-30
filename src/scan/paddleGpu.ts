/**
 * 文字の場所を探す計算（検出）を GPU（WebGPU）で行う部分。OCR の Worker の中で動く。
 *
 * GPU が速いとは限らない（GPU を CPU でまねているだけの環境では、CPU の数十倍遅い）。そこで、初めての端末では
 * 名刺を1枚読み終えた後に、同じ画像を GPU でも計算して比べ、結果が同じで、はっきり速い時だけ、次から GPU を使う。
 * 途中で失敗したり返事がなかったりしたら、すぐ CPU の計算に戻す。
 * 1行ずつ読む計算（認識）は、行ごとに画像の幅が変わって GPU の準備に時間がかかるので、CPU のままにする
 */
import type { OrtSession, OrtTensor } from './paddle.ts'

/** on: 使う / off: 使わない / try: まだ比べていないので、最初の1枚の後に比べる */
export type GpuMode = 'on' | 'off' | 'try'

/** GPU の計算を待つ時間の上限 */
const RUN_TIMEOUT_MS = 8000
/** 準備（部品のダウンロードを含む）を待つ時間の上限 */
const LOAD_TIMEOUT_MS = 90_000
/** 読み取りが終わってから比べ始めるまでの時間（続けて読み取る時の邪魔をしない） */
const TRIAL_DELAY_MS = 3000
/** GPU が、CPU よりこの倍率以上速い時だけ使う */
const MIN_SPEEDUP = 1.5
/** 出力（文字らしさ 0〜1）の、CPU との差の上限 */
const MAX_DIFFERENCE = 0.05

function withTimeout<T>(job: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('gpu-timeout')), ms)
  })
  return Promise.race([job, limit]).finally(() => clearTimeout(timer))
}

interface Adapter {
  isFallbackAdapter?: boolean
  info?: { isFallbackAdapter?: boolean }
}

/** 本物の GPU があるか */
async function hasRealGpu(): Promise<boolean> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<Adapter | null> } }).gpu
  const adapter = await gpu?.requestAdapter()
  return !!adapter && !(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter ?? false)
}

export type GpuRun = (input: Float32Array, dims: readonly number[]) => Promise<OrtTensor>

/** GPU で検出のモデルを動かす準備をする */
export async function loadGpu(model: Uint8Array, inputName: string): Promise<GpuRun> {
  const ort = await import('onnxruntime-web/webgpu')
  ort.env.wasm.numThreads = 1
  ort.env.logLevel = 'error'
  const session = await ort.InferenceSession.create(model, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' })
  return async (input, dims) => {
    const out = await session.run({ [inputName]: new ort.Tensor('float32', input, [...dims]) })
    return Object.values(out)[0] as unknown as OrtTensor
  }
}

export function sameMap(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false
  // NaN の時も「違う」にする
  for (let i = 0; i < a.length; i++) if (!(Math.abs(a[i] - b[i]) <= MAX_DIFFERENCE)) return false
  return true
}

interface Options {
  mode: GpuMode
  loadModel: () => Promise<Uint8Array>
  /** 使う・使わないが決まった（次に開いた時のために覚えてもらう） */
  onDecided: (mode: 'on' | 'off') => void
  /** テスト用に差し替えられるようにする */
  load?: typeof loadGpu
  available?: () => Promise<boolean>
  trialDelay?: number
}

/** CPU の検出を、使える端末では GPU で行うように包む。使えない間・失敗した時は CPU で計算する */
export function withGpu(cpu: OrtSession, options: Options): OrtSession {
  const { mode, loadModel, onDecided, load = loadGpu, available = hasRealGpu, trialDelay = TRIAL_DELAY_MS } = options
  const inputName = cpu.inputNames[0]
  let gpu: GpuRun | null = null
  let tried = mode !== 'try'

  const giveUp = (e: unknown) => {
    console.warn('[ocr-gpu]', e)
    gpu = null
    onDecided('off')
  }
  const prepare = async () => {
    if (!(await available())) throw new Error('gpu-not-available')
    return withTimeout(loadModel().then((m) => load(m, inputName)), LOAD_TIMEOUT_MS)
  }
  const trial = async (input: Float32Array, dims: readonly number[], expected: ArrayLike<number>, cpuMs: number) => {
    const run = await prepare()
    // 1回目は GPU の準備（シェーダーの用意）を含むので、2回目の時間で比べる
    await withTimeout(run(input, dims), RUN_TIMEOUT_MS)
    const start = performance.now()
    const out = await withTimeout(run(input, dims), RUN_TIMEOUT_MS)
    const ms = performance.now() - start
    if (!sameMap(out.data, expected)) throw new Error('gpu-result-differs')
    if (ms * MIN_SPEEDUP > cpuMs) throw new Error(`gpu-not-faster: ${Math.round(ms)}ms / ${Math.round(cpuMs)}ms`)
    gpu = run
    onDecided('on')
  }

  if (mode === 'on') {
    void prepare().then((run) => {
      gpu = run
    }, giveUp)
  }

  return {
    inputNames: cpu.inputNames,
    async run(feeds) {
      const { data, dims } = feeds[inputName] as OrtTensor
      if (gpu) {
        try {
          return { out: await withTimeout(gpu(data as Float32Array, dims), RUN_TIMEOUT_MS) }
        } catch (e) {
          giveUp(e)
        }
      }
      // CPU の計算の後では入力が使えなくなることがあるので、比べる時の分は先に写しておく
      const input = tried ? null : new Float32Array(data)
      const start = performance.now()
      const result = await cpu.run(feeds)
      const cpuMs = performance.now() - start
      if (input) {
        tried = true
        const expected = Float32Array.from(Object.values(result)[0].data)
        setTimeout(() => void trial(input, dims, expected, cpuMs).catch(giveUp), trialDelay)
      }
      return result
    },
  }
}
