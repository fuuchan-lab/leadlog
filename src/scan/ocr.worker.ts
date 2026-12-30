/**
 * 文字の読み取り（PaddleOCR）を、画面とは別のスレッドで行う Worker。
 * 読み取りには数秒かかることがあり、画面と同じスレッドで計算すると、その間は砂時計も入力も止まってしまうため。
 * 呼び出し側は paddleClient.ts
 */
import { detect, findRotation, readLines, type Box, type BoxRead, type PaddleEngine } from './paddle.ts'
import { loadPaddle } from './paddleOcr.ts'
import type { WorkerRequest, WorkerResponse } from './paddleClient.ts'

const send = (message: WorkerResponse) => self.postMessage(message)

/** 前の依頼が終わってから次を計算する（同時に動かすと、どちらも遅くなる） */
let queue: Promise<unknown> = Promise.resolve()

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  queue = queue.then(() => handle(data))
}

async function handle(request: WorkerRequest) {
  const { id } = request
  const progress = (phase: 'loading' | 'recognizing') => (value: number) => send({ id, kind: 'progress', phase, value })
  try {
    const engine: PaddleEngine = await loadPaddle(progress('loading'), {
      baseUrl: request.baseUrl,
      gpu: request.gpu,
      onGpuDecided: (mode) => send({ id, kind: 'gpu', mode }),
    })
    if (request.kind === 'load') send({ id, kind: 'done' })
    else if (request.kind === 'orient') {
      const { times, found } = await findRotation(engine, request.image)
      send({ id, kind: 'done', times, boxes: found.boxes, reads: found.boxes.map((b) => found.read.get(b) ?? null) })
    } else {
      const boxes = request.boxes ?? (await detect(engine, request.image))
      const read = new Map<Box, BoxRead>()
      request.reads?.forEach((r, i) => r && read.set(boxes[i], r))
      const lines = await readLines(engine, request.image, progress('recognizing'), { boxes, read })
      send({ id, kind: 'done', lines, boxes })
    }
  } catch (e) {
    send({ id, kind: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}
