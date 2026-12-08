import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findDuplicates, matchingLeads } from './duplicates.ts'
import { newExhibition } from './exhibitions.ts'
import { buildDashboard } from './stats.ts'
import { EMPTY_FIELDS, type Lead } from './types.ts'

function lead(id: string, createdAt: Date, extra: Partial<Lead> = {}, deviceId = 'aaaaaaaa', member = '田中'): Lead {
  const author = { deviceId, member, device: 'Android · Chrome' }
  return {
    ...EMPTY_FIELDS,
    id,
    photoId: null,
    ocrText: '',
    exhibition: 'Expo',
    createdAt: createdAt.getTime(),
    createdBy: author,
    updatedAt: createdAt.getTime(),
    updatedBy: author,
    synced: true,
    ...extra,
  }
}

const ex = {
  ...newExhibition('ex1', new Date(2026, 9, 7)),
  name: 'Expo',
  startDate: '2026-10-07',
  endDate: '2026-10-09',
  startHour: 10,
  endHour: 17,
}

test('会期中のリードを、時間帯 × 日で数える', () => {
  const leads = [
    lead('1', new Date(2026, 9, 7, 10, 5), { importance: 'imp-a' }),
    lead('2', new Date(2026, 9, 7, 10, 59)),
    lead('3', new Date(2026, 9, 8, 16, 30), {}, 'bbbbbbbb', '佐藤'),
    lead('4', new Date(2026, 9, 9, 18, 0)), // 閉場後
    lead('5', new Date(2026, 9, 6, 12, 0)), // 会期前
    lead('6', new Date(2026, 9, 7, 11, 0), { exhibitionId: 'other' }), // 別の展示会
  ]
  const d = buildDashboard(leads, ex, new Date(2026, 9, 8, 12).getTime())
  // 累計は、会期の前後を含むこの展示会のリードすべて（別の展示会のリードは含まない）
  assert.equal(d.total, 5)
  assert.equal(d.inPeriod, 4)
  assert.deepEqual(d.perDay, [2, 1, 1])
  assert.equal(d.rows.length, 7)
  assert.equal(d.rows[0].day0, 2)
  // 棒の色分け用の、重要度別の件数（未選択は ''）
  assert.deepEqual(d.rows[0].importance, [{ 'imp-a': 1, '': 1 }, {}, {}])
  assert.equal(d.rows[6].day1, 1)
  assert.equal(d.outside, 1)
  assert.equal(d.todayIndex, 1)
  assert.equal(d.today, 1) // 10/8 に登録した1件
  assert.equal(d.byImportance.get('imp-a'), 1)
  assert.deepEqual(
    d.byMember.map((m) => [m.member, m.count]),
    [
      ['田中', 4], // 登録者別も累計（会期前の1件を含む）
      ['佐藤', 1],
    ],
  )
})

test('登録者別は、同じ登録者名なら別の端末の分もまとめて数える。名前が無い端末は端末ごとに分ける', () => {
  const t = new Date(2026, 9, 7, 11)
  const leads = [
    lead('1', t, {}, 'aaaaaaaa', '平井'),
    lead('2', t, {}, 'bbbbbbbb', '平井'), // 別の端末・同じ名前
    lead('3', t, {}, 'cccccccc', ''), // 名前を入れていない端末
    lead('4', t, {}, 'dddddddd', ''), // こちらも名前が無い。別人として分ける
  ]
  const d = buildDashboard(leads, ex, t.getTime())
  assert.deepEqual(
    d.byMember.map((m) => [m.member, m.count, m.deviceIds.length]),
    [
      ['平井', 2, 2],
      ['', 1, 1],
      ['', 1, 1],
    ],
  )
})

test('会期の前後のものは、今日・時間帯別の集計に入れず、前・後の件数として数える（累計には入れる）', () => {
  // 会期は 10/7〜10/9。10/1 はテスト、10/20 は後からの追加
  const leads = [
    lead('1', new Date(2026, 9, 1, 12, 0)),
    lead('2', new Date(2026, 9, 20, 9, 0)),
    lead('3', new Date(2026, 9, 20, 23, 59)),
    lead('4', new Date(2026, 9, 8, 11, 0)),
  ]
  const d = buildDashboard(leads, ex, new Date(2026, 9, 20, 15).getTime())
  assert.equal(d.todayIndex, null)
  assert.equal(d.today, 0)
  assert.equal(d.before, 1)
  assert.equal(d.after, 2)
  assert.equal(d.total, 4)
  assert.equal(d.inPeriod, 1)
})

test('会期の後に追加したものも、来場日時を会期中に直せば、集計に入る', () => {
  const added = { ...lead('1', new Date(2026, 9, 20, 9, 0)), metAt: new Date(2026, 9, 8, 14, 0).getTime() }
  const d = buildDashboard([added], ex, new Date(2026, 9, 20, 15).getTime())
  assert.equal(d.after, 0)
  assert.equal(d.inPeriod, 1)
  assert.equal(d.perDay[1], 1)
})

test('メールアドレス・氏名と会社名が同じリードを、重複の可能性として見つける', () => {
  const t = new Date(2026, 9, 7, 11)
  const leads = [
    lead('1', t, { email: 'Taro@Example.jp' }),
    lead('2', t, { email: 'taro@example.jp' }, 'bbbbbbbb'),
    lead('3', t, { name: '山田 太郎', company: '株式会社サンプル' }),
    lead('4', t, { name: '山田太郎', company: '株式会社 サンプル' }),
    lead('5', t, { name: '鈴木', company: '株式会社サンプル', phone: '03-1111-2222' }),
    lead('6', t, { name: '佐藤', company: '別会社', phone: '03-1111-2222' }), // 代表番号が同じだけ
  ]
  const dup = findDuplicates(leads)
  assert.deepEqual([...dup.keys()].sort(), ['1', '2', '3', '4'])
  assert.deepEqual(
    matchingLeads({ ...EMPTY_FIELDS, email: 'TARO@example.jp' }, leads).map((l) => l.id),
    ['1', '2'],
  )
  assert.deepEqual(matchingLeads({ ...EMPTY_FIELDS, email: 'taro@example.jp' }, leads, '1').map((l) => l.id), ['2'])
})
