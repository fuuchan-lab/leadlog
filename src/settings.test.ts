import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addCategory,
  defaultSettings,
  mergeSettings,
  moveCategory,
  parseSettings,
  removeCategory,
  serializeSettings,
  updateCategory,
  visibleCategories,
} from './settings.ts'
import { newExhibition } from './exhibitions.ts'

const base = defaultSettings('ja')

test('既定の重要度は A〜E、展示会はまだ無い', () => {
  assert.deepEqual(
    base.importance.map((c) => c.label),
    ['A', 'B', 'C', 'D', 'E'],
  )
  assert.deepEqual(base.exhibitions, [])
})

test('保存した内容を読み戻せる。壊れた値は既定値で補う', () => {
  assert.deepEqual(parseSettings(serializeSettings(base), base), base)
  const broken = parseSettings(JSON.stringify({ exhibitions: [{ id: 'x' }], importance: 'bad' }), base)
  assert.deepEqual(broken.exhibitions, [])
  assert.deepEqual(broken.importance, base.importance)
  // 以前のバージョン（展示会が1つだけ）の設定を読み込むと、展示会の一覧になる
  const legacy = parseSettings(JSON.stringify({ exhibition: { name: 'Expo', startDate: '2026-10-07', days: 3, startHour: 10, endHour: 17 }, exhibitionUpdatedAt: 9 }), base)
  assert.equal(legacy.exhibitions.length, 1)
  assert.equal(legacy.exhibitions[0].endDate, '2026-10-09')
})

test('まとまりごとに新しい方を採用する。展示会は両方の端末のものを残す', () => {
  const exA = { ...newExhibition('a', new Date(2026, 9, 7)), name: 'A' }
  const exB = { ...newExhibition('b', new Date(2026, 9, 8)), name: 'B' }
  const local = { ...base, exhibitions: [exA] }
  const remote = {
    ...base,
    exhibitions: [exB],
    customerTypes: [{ id: 'x', label: 'X', color: '#000' }],
    customerTypesUpdatedAt: 300,
  }
  const merged = mergeSettings(local, remote)
  assert.deepEqual(
    merged.exhibitions.map((e) => e.name),
    ['A', 'B'],
  )
  assert.equal(merged.customerTypes[0].label, 'X')
  assert.deepEqual(merged.importance, local.importance)
})

test('初めて使う端末の既定値（更新時刻 0）は、ドライブの設定に負ける', () => {
  const remote = { ...base, importance: [{ id: 'imp-s', label: 'S', color: '#f00' }], importanceUpdatedAt: 5 }
  assert.equal(mergeSettings(base, remote).importance[0].label, 'S')
  // 既定の項目（A〜E）は混ざらない
  assert.deepEqual(
    mergeSettings(base, remote).importance.map((c) => c.label),
    ['S'],
  )
})

test('一覧は項目ごとに合わせる。別々の端末で同時に足した担当者は、両方残る。削除は削除のまま', () => {
  const a = { ...base, members: [{ id: 'm1', label: '平井', color: '#f00' }, { id: 'm2', label: '中川', color: '#0f0' }], membersUpdatedAt: 100 }
  const b = {
    ...base,
    members: [{ id: 'm1', label: '平井', color: '#f00' }, { id: 'm2', label: '中川', color: '#0f0', deleted: true }, { id: 'm3', label: '藤原', color: '#00f' }],
    membersUpdatedAt: 90,
  }
  const merged = mergeSettings(a, b)
  assert.deepEqual(
    merged.members.map((c) => `${c.label}${c.deleted ? '(削除)' : ''}`),
    ['平井', '中川(削除)', '藤原'],
  )
  assert.equal(merged.membersUpdatedAt, 100)
  // どちらの端末から合わせても、同じ結果になる
  assert.deepEqual(mergeSettings(b, a).members, merged.members)
})

test('AI の API キーは、新しく設定した方を採用する。以前の settings.json（キー無し）は空にする', () => {
  const remote = { ...base, aiKey: 'sk-remote', aiKeyUpdatedAt: 10 }
  assert.equal(mergeSettings(base, remote).aiKey, 'sk-remote')
  // 端末で消した（空にした）のが新しければ、消した方を採用する
  assert.equal(mergeSettings({ ...base, aiKey: '', aiKeyUpdatedAt: 20 }, remote).aiKey, '')
  const legacy = JSON.parse(serializeSettings(base)) as Record<string, unknown>
  delete legacy.aiKey
  delete legacy.aiKeyUpdatedAt
  assert.equal(parseSettings(JSON.stringify(legacy), base).aiKey, '')
})

test('追加・重複・名前の変更・削除・並べ替え', () => {
  const added = addCategory(base.customerTypes, '大学', 'new')
  assert.ok(added.ok)
  assert.equal(addCategory(base.customerTypes, ' 競合 ', 'dup').ok, false)
  assert.equal(addCategory(base.customerTypes, '  ', 'e').ok, false)
  const renamed = updateCategory(base.importance, 'imp-a', 'A 至急', '#000000')
  assert.ok(renamed.ok && renamed.list[0].label === 'A 至急')
  const removed = removeCategory(base.importance, 'imp-b')
  assert.equal(visibleCategories(removed).length, 4)
  assert.equal(removed.length, 5) // 過去のリードの表示のために残す
  const moved = moveCategory(removed, 'imp-c', -1) // 削除済みの B を飛ばして A と入れ替わる
  assert.deepEqual(
    visibleCategories(moved).map((c) => c.label),
    ['C', 'A', 'D', 'E'],
  )
  assert.equal(moveCategory(base.importance, 'imp-a', -1), base.importance)
})


test('一覧は、2台の間ではどちらから合わせても同じ結果。3台以上でも、入っている項目は合わせる順番によらず同じ', () => {
  const c = (id: string, deleted = false) => ({ id, label: id, color: '#000', ...(deleted ? { deleted } : {}) })
  const x = { ...base, interests: [c('x'), c('a')], interestsUpdatedAt: 1 }
  const y = { ...base, interests: [c('x'), c('b', true)], interestsUpdatedAt: 2 }
  const z = { ...base, interests: [c('x'), c('c')], interestsUpdatedAt: 3 }
  assert.deepEqual(mergeSettings(x, y), mergeSettings(y, x))
  assert.deepEqual(mergeSettings(y, z), mergeSettings(z, y))
  // 並び順は、だれかが一覧を編集すると全員そろう。項目（と削除の状態）は、どの順番で合わせても同じ
  const items = (s: typeof base) =>
    s.interests
      .map((i) => `${i.id}${i.deleted ? '-' : ''}`)
      .sort()
      .join(',')
  const results = new Set([
    items(mergeSettings(mergeSettings(x, y), z)),
    items(mergeSettings(mergeSettings(x, z), y)),
    items(mergeSettings(mergeSettings(y, z), x)),
    items(mergeSettings(z, mergeSettings(y, x))),
  ])
  assert.deepEqual([...results], ['a,b-,c,x'])
})

test('更新した時刻が同じでも、どちらの端末から合わせても同じ方を選ぶ', () => {
  const a = { ...base, members: [{ id: 'm1', label: 'A', color: '#000' }], membersUpdatedAt: 5, aiKey: 'AIza-a', aiKeyUpdatedAt: 7 }
  const b = { ...base, members: [{ id: 'm1', label: 'B', color: '#000' }], membersUpdatedAt: 5, aiKey: 'AIza-b', aiKeyUpdatedAt: 7 }
  assert.deepEqual(mergeSettings(a, b), mergeSettings(b, a))
})
