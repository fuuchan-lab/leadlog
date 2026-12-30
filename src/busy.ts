/**
 * 入力や読み取りの途中かどうか。途中の間は、新しい版への切り替え（update.ts）を待つ
 */
import { useEffect } from 'react'

/**
 * 切り替える前に待つ時間。カメラや画像の選択から戻った直後は、画像を受け取る前に「何もしていない」ように見えるため、
 * 少し待ってから、もう一度確かめる
 */
const APPLY_DELAY_MS = 3000

const busy = new Set<string>()
let pending = false
let timer: ReturnType<typeof setTimeout> | undefined
let apply: (() => void) | null = null

/** 新しい版が用意できた。入力の途中でなければ、run で切り替える */
export function requestApply(run: () => void) {
  apply = run
  pending = true
  tryApply()
}

export function tryApply() {
  if (!pending || !apply) return
  clearTimeout(timer)
  timer = setTimeout(() => {
    // 見えていない間（カメラで撮影中など）は切り替えない。戻ってきた時にもう一度試す
    if (!pending || busy.size > 0 || document.visibilityState !== 'visible') return
    pending = false
    apply?.()
  }, APPLY_DELAY_MS)
}

/** 入力や読み取りの途中かどうかを伝える。途中の間は、新しい版への切り替えを待つ */
export function setBusy(key: string, value: boolean) {
  if (value) busy.add(key)
  else if (busy.delete(key)) tryApply()
}

/** 入力や読み取りの途中か */
export const isBusy = () => busy.size > 0

/** 部品が、入力や読み取りの途中かどうかを伝える（画面から外れると、途中ではなくなる） */
export function useBusy(key: string, value: boolean) {
  useEffect(() => {
    setBusy(key, value)
    return () => setBusy(key, false)
  }, [key, value])
}
