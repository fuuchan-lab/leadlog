import assert from 'node:assert/strict'
import { test } from 'node:test'
import { newExhibition } from './exhibitions.ts'
import { erasePurged, hasPurgedContent, LEAD_FILE_RE, mergeLead, ownLeads, parseLeadFile, parsePackageExhibition, purgedPhotoNames, redactLeadFile, serializeLeads, serializePackage } from './syncMerge.ts'
import { EMPTY_FIELDS, type Lead } from './types.ts'

const author = (deviceId: string, member = '') => ({ deviceId, member, device: 'Android · Chrome' })

function lead(id: string, updatedAt: number, by: string, extra: Partial<Lead> = {}): Lead {
  return {
    ...EMPTY_FIELDS,
    id,
    photoId: null,
    ocrText: '',
    exhibition: 'Expo',
    createdAt: 1000,
    createdBy: author('aaaaaaaa'),
    updatedAt,
    updatedBy: author(by),
    synced: false,
    ...extra,
  }
}

test('端末ごとのファイル名だけを同期の対象にする', () => {
  assert.ok(LEAD_FILE_RE.test('leads-ab12cd34.json'))
  assert.ok(!LEAD_FILE_RE.test('settings.json'))
  assert.ok(!LEAD_FILE_RE.test('leads-AB12.json'))
})

test('自分のファイルには、自分が最後に更新したリードだけを書く', () => {
  const all = [lead('1', 10, 'aaaaaaaa'), lead('2', 20, 'bbbbbbbb'), lead('3', 30, 'aaaaaaaa', { deleted: true })]
  assert.deepEqual(
    ownLeads(all, 'aaaaaaaa').map((l) => l.id),
    ['1', '3'],
  )
})

test('ファイルに書いて読み戻すと、synced 以外は同じ内容になる', () => {
  const l = lead('1', 10, 'aaaaaaaa', { name: '山田', note: 'メモ' })
  const [back] = parseLeadFile(serializeLeads([l]))
  const { synced: _synced, ...expected } = l
  assert.deepEqual(back, expected)
})

test('壊れた行は捨て、ファイル全体が不正なら例外にする', () => {
  const text = JSON.stringify({ leads: [{ id: 'x' }, JSON.parse(serializeLeads([lead('1', 1, 'aaaaaaaa')])).leads[0]] })
  assert.equal(parseLeadFile(text).length, 1)
  assert.throws(() => parseLeadFile('{"foo":1}'))
})

test('新しい方を採用する。同時刻なら全端末で同じ方を選ぶ', () => {
  const local = lead('1', 100, 'aaaaaaaa', { name: 'old' })
  const newer = lead('1', 200, 'bbbbbbbb', { name: 'new' })
  assert.equal(mergeLead(local, newer)?.name, 'new')
  assert.equal(mergeLead(newer, local), null)
  const tieA = lead('1', 300, 'aaaaaaaa')
  const tieB = lead('1', 300, 'bbbbbbbb')
  assert.ok(mergeLead(tieA, tieB)) // b の方が大きいので採用
  assert.equal(mergeLead(tieB, tieA), null)
  assert.equal(mergeLead(undefined, newer)?.synced, true)
})

test('2台が別々に登録しても、どちらのリードも残る（端末ごとのファイル）', () => {
  const a = [lead('a1', 10, 'aaaaaaaa')]
  const b = [lead('b1', 11, 'bbbbbbbb')]
  const fileA = serializeLeads(ownLeads(a, 'aaaaaaaa'))
  const fileB = serializeLeads(ownLeads(b, 'bbbbbbbb'))
  const merged = new Map<string, Lead>()
  for (const f of [fileA, fileB]) {
    for (const r of parseLeadFile(f)) {
      const m = mergeLead(merged.get(r.id), r)
      if (m) merged.set(m.id, m)
    }
  }
  assert.deepEqual([...merged.keys()].sort(), ['a1', 'b1'])
})

test('控えのデータに展示会を入れ、読み込む時に取り出せる（リードは同期のファイルと同じ形のまま）', () => {
  const ex = { ...newExhibition('ex-1'), name: 'SEMICON' }
  const text = serializePackage([], ex)
  assert.deepEqual(parseLeadFile(text), [])
  assert.equal(parsePackageExhibition(text)?.name, 'SEMICON')
  assert.equal(parsePackageExhibition(text)?.id, 'ex-1')
  // 以前のバージョンの控え（展示会の情報が無い）
  assert.equal(parsePackageExhibition(serializeLeads([])), null)
  assert.equal(parsePackageExhibition('壊れた'), null)
})

test('完全に削除したリードの画像（撮り直す前のものも）だけを、ドライブのゴミ箱へ移す', () => {
  const all = [
    lead('1', 10, 'aaaaaaaa', { deleted: true, photoId: 'p1', oldPhotoIds: ['p0'] }),
    lead('2', 10, 'aaaaaaaa', { photoId: 'p2', oldPhotoIds: ['p9'] }),
    lead('3', 10, 'aaaaaaaa', { trashedAt: 5, photoId: 'p3' }),
    lead('4', 10, 'aaaaaaaa', { deleted: true, photoId: 'p2' }),
    lead('5', 10, 'aaaaaaaa', { deleted: true }),
  ]
  assert.deepEqual([...purgedPhotoNames(all)].sort(), ['card-p0.jpg', 'card-p1.jpg'])
})

test('完全に削除したリードは、中身を消して、削除の印と画像の ID だけを残す', () => {
  const l = lead('1', 10, 'bbbbbbbb', { deleted: true, name: '山田', phone: '03', note: 'メモ', interests: ['x'], ocrText: 'OCR', staff: '田中', metAt: 5, trashedAt: 3, photoId: 'p1', oldPhotoIds: ['p0'] })
  assert.ok(hasPurgedContent(l))
  const e = erasePurged(l)
  assert.ok(!hasPurgedContent(e))
  assert.ok(!/山田|03|メモ|OCR|田中|Expo/.test(JSON.stringify(e)))
  assert.deepEqual([e.id, e.deleted, e.photoId, e.oldPhotoIds, e.updatedAt, e.updatedBy.deviceId, e.synced], ['1', true, 'p1', ['p0'], 10, 'bbbbbbbb', false])
  // 書いて読み戻しても有効で、古い内容より優先される
  const [back] = parseLeadFile(serializeLeads([e]))
  assert.equal(mergeLead(lead('1', 9, 'aaaaaaaa', { name: '山田' }), back)?.deleted, true)
  assert.equal(mergeLead(lead('1', 11, 'aaaaaaaa', { name: '山田' }), back), null)
  // 以前の版が書いた、中身入りの印を取り込む時も、中身は持ち込まない
  assert.ok(!hasPurgedContent(mergeLead(undefined, l)!))
})

test('使っていない端末のファイルから、完全に削除したリードの内容だけを消す', () => {
  const file = serializeLeads([
    lead('1', 10, 'bbbbbbbb', { name: '古い内容' }),
    lead('2', 10, 'bbbbbbbb', { name: '残す' }),
    lead('3', 10, 'bbbbbbbb', { name: '印の中身', deleted: true }),
    lead('4', 30, 'bbbbbbbb', { name: '後から戻した' }),
  ])
  const purged = new Map([lead('1', 20, 'aaaaaaaa', { deleted: true }), lead('4', 20, 'aaaaaaaa', { deleted: true })].map((l) => [l.id, l]))
  const out = redactLeadFile(file, purged)!
  assert.deepEqual(parseLeadFile(out).map((l) => [l.id, l.name, !!l.deleted]), [['2', '残す', false], ['3', '', true], ['4', '後から戻した', false]])
  assert.equal(redactLeadFile(out, purged), null)
})
