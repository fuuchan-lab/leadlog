/**
 * items を、同時に limit 個までの並行で処理する（結果は items と同じ順）。
 * 1つでも失敗したら、新しいものは始めず、動いているものが終わってからエラーにする
 * （残りが裏で動き続けると、やり直した時に同じ画像を二重に送ってしまうため）
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, job: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  const errors: unknown[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      const i = next++
      try {
        results[i] = await job(items[i])
      } catch (e) {
        errors.push(e)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (errors.length > 0) throw errors[0]
  return results
}
