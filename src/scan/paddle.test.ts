import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boxesFromMap, groupLines, rotateBox } from './paddle.ts'

test('文字らしさの地図から、つながった領域ごとに四角を取り出す', () => {
  const w = 40
  const h = 20
  const map = new Float32Array(w * h)
  const fill = (x0: number, y0: number, x1: number, y1: number, v: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) map[y * w + x] = v
  }
  fill(2, 3, 12, 8, 0.9)
  fill(20, 10, 36, 16, 0.8)
  fill(30, 1, 33, 3, 0.4) // 確からしさの低い領域は採らない
  const boxes = boxesFromMap(map, w, h)
  assert.equal(boxes.length, 2)
  // 文字より少し広げる
  assert.ok(boxes[0].x0 < 2 && boxes[0].x1 > 12 && boxes[0].y0 < 3 && boxes[0].y1 > 8)
})

const piece = (text: string, x0: number, y0: number, x1: number, y1: number, confidence = 100) => ({ text, x0, y0, x1, y1, confidence })

test('字の間を空けた氏名は1行につなぎ、ほかの行とは混ぜない', () => {
  const out = groupLines([
    piece('正澄', 700, 380, 960, 485),
    piece('楠', 470, 382, 570, 484),
    piece('部長', 470, 300, 560, 350),
    piece('12', 100, 390, 230, 480), // 左のロゴの数字（日本語ではない）はつながない
    piece('tel : 06-6961-7802', 460, 700, 900, 745),
  ])
  assert.deepEqual(
    out.map((l) => l.text),
    ['部長', '12', '楠 正澄', 'tel : 06-6961-7802'],
  )
})

test('離れすぎた1文字どうしはつながない。行の自信は、いちばん低い字に合わせる', () => {
  const far = groupLines([piece('本', 0, 0, 50, 50), piece('社', 400, 0, 450, 50)])
  assert.equal(far.length, 2)
  const joined = groupLines([piece('秋', 0, 0, 50, 50, 83), piece('田', 100, 0, 150, 50, 100)])
  assert.deepEqual(joined, [{ text: '秋田', height: 50, confidence: 83 }])
  // 姓と名が別の四角になった時は、間を空けてつなぐ
  assert.equal(groupLines([piece('五十嵐', 0, 0, 300, 100), piece('直樹', 380, 2, 580, 102)])[0].text, '五十嵐 直樹')
})

test('画像を回した時の四角の位置は、画素を回した結果と合う', () => {
  // 幅 6・高さ 4 の画像の、左上の 2×1 の四角
  const box = { x0: 0, y0: 0, x1: 2, y1: 1 }
  assert.deepEqual(rotateBox(box, 6, 4, 0), box)
  // 右に90度: 左上は右上へ（幅 4・高さ 6 の画像の、右上の 1×2）
  assert.deepEqual(rotateBox(box, 6, 4, 1), { x0: 3, y0: 0, x1: 4, y1: 2 })
  // 180度: 右下へ
  assert.deepEqual(rotateBox(box, 6, 4, 2), { x0: 4, y0: 3, x1: 6, y1: 4 })
  // 左に90度（右に270度）: 左下へ
  assert.deepEqual(rotateBox(box, 6, 4, 3), { x0: 0, y0: 4, x1: 1, y1: 6 })
})
