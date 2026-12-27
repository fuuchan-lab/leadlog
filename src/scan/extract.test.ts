import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseName, extractFields, extractWithNames, findAddress, findEmail, findPhone, mergeMissing, normalizeLine } from './extract.ts'

const lines = (texts: [string, number][]) => texts.map(([text, height]) => ({ text, height }))

test('OCR が入れた日本語の間の空白を消し、全角英数字を半角にする', () => {
  assert.equal(normalizeLine('株 式 会 社 サ ン プ ル'), '株式会社サンプル')
  assert.equal(normalizeLine('ＴＥＬ ０３－１２３４－５６７８'), 'TEL 03-1234-5678')
  assert.equal(normalizeLine('Sample Co., Ltd.'), 'Sample Co., Ltd.')
})

test('メールアドレスは、@ の前後の空白や見出しを除いて取り出す', () => {
  assert.equal(findEmail(['E-mail: taro.yamada @ example.co.jp']), 'taro.yamada@example.co.jp')
  assert.equal(findEmail(['mail:Info@Example.COM']), 'info@example.com')
  assert.equal(findEmail(['メールなし']), '')
})

test('電話番号は TEL を優先し、FAX は選ばない', () => {
  assert.equal(findPhone(['TEL 03-1234-5678 FAX 03-1234-5679']), '03-1234-5678')
  assert.equal(findPhone(['FAX 045(123)4567', 'Mobile 090-1234-5678']), '090-1234-5678')
  assert.equal(findPhone(['T 06-6123-4567 F 06-6123-4568']), '06-6123-4567')
  assert.equal(findPhone(['+81-3-1234-5678']), '03-1234-5678')
  assert.equal(findPhone(['〒100-0005']), '')
})

test('住所から都道府県と市区町村を取り出す', () => {
  assert.deepEqual(findAddress(['〒220-0012 神奈川県横浜市西区みなとみらい2-2-1']), { prefecture: '神奈川県', city: '横浜市' })
  assert.deepEqual(findAddress(['東京都千代田区丸の内1-1-1']), { prefecture: '東京都', city: '千代田区' })
  assert.deepEqual(findAddress(['三重県四日市市諏訪町1-5']), { prefecture: '三重県', city: '四日市市' })
  assert.deepEqual(findAddress(['東京都西多摩郡瑞穂町箱根ケ崎2335']), { prefecture: '東京都', city: '西多摩郡瑞穂町' })
  // 都道府県を省いた政令指定都市は、都道府県を補う
  assert.deepEqual(findAddress(['〒460-0008 名古屋市中区栄3-1-1']), { prefecture: '愛知県', city: '名古屋市' })
  assert.deepEqual(findAddress(['〒538-0044', '大阪市鶴見区放出東1丁目10番25号']), { prefecture: '大阪府', city: '大阪市' })
  assert.deepEqual(findAddress(['〒399-0000 松本市中央1-1']), { prefecture: '', city: '松本市' })
})

test('日本語の名刺から各項目を取り出す', () => {
  const result = extractFields(
    lines([
      ['株 式 会 社 サ ン プ ル 工 業', 30],
      ['営業本部 第一営業部 課長', 22],
      ['山田 太郎', 60],
      ['〒 530-0001 大阪府大阪市北区梅田1-1-1', 18],
      ['TEL 06-1234-5678 FAX 06-1234-5679', 18],
      ['E-mail taro.yamada@sample.co.jp', 18],
    ]),
  )
  assert.deepEqual(result, {
    name: '山田 太郎',
    company: '株式会社サンプル工業',
    department: '営業本部 第一営業部',
    title: '課長',
    prefecture: '大阪府',
    city: '大阪市',
    phone: '06-1234-5678',
    email: 'taro.yamada@sample.co.jp',
  })
})

test('英語の名刺から各項目を取り出す', () => {
  const result = extractFields(
    lines([
      ['Evatec AG', 28],
      ['John Smith', 44],
      ['Sales Manager', 20],
      ['Phone +81-3-5555-1234', 16],
      ['john.smith@evatecnet.com', 16],
    ]),
  )
  assert.equal(result.company, 'Evatec AG')
  assert.equal(result.name, 'John Smith')
  assert.equal(result.title, 'Manager')
  assert.equal(result.phone, '03-5555-1234')
  assert.equal(result.email, 'john.smith@evatecnet.com')
})

test('OCR がよく間違えるメールアドレスの形を直す', () => {
  assert.equal(findEmail(['E-mail taro.yamada@sample-kogyo.cojp']), 'taro.yamada@sample-kogyo.co.jp')
  assert.equal(findEmail(['john.smith@evatecnet com・www.evatecnet com']), 'john.smith@evatecnet.com')
  assert.equal(findEmail(['info＠example.co.jp']), 'info@example.co.jp')
  assert.equal(findEmail(['naoki@nakamura-techcom']), 'naoki@nakamura-tech.com')
  assert.equal(findEmail(['sales@abc.co.jp']), 'sales@abc.co.jp')
})

test('氏名の後ろにローマ字が続く行、前後のごみ、空白の入った役職', () => {
  const r = extractFields(
    lines([
      ['NAKAMURA TECH 株 式 会 社 の 》', 24],
      ['代表 取締 役 社長', 22],
      ['中 村 直樹 Naoki Nakamura', 20],
      ['TEL 045-222-3333 / naoki@nakamura-tech.com', 17],
    ]),
  )
  assert.equal(r.name, '中村直樹') // OCR が1文字ずつ区切った空白は詰める
  assert.equal(r.company, 'NAKAMURA TECH 株式会社')
  assert.equal(r.title, '代表取締役社長')

  const r2 = extractFields(
    lines([
      ['日 本 マテ リア ル 株 式 会 社', 21],
      ['課長 代理', 20],
      ['ーー', 20],
      ['| [| 品', 20],
      ['TEL 052-123-4567', 24],
    ]),
  )
  // 「課長 代理」は役職。OCR のごみ（「品」など）は名前にしない
  assert.equal(r2.title, '課長代理')
  assert.equal(r2.name, '')

  const r3 = extractFields(lines([['ーー John Smith', 40], ['_ Evatec AG', 30], ['Sales Manager', 20]]))
  assert.equal(r3.name, 'John Smith')
  assert.equal(r3.company, 'Evatec AG')
})

test('よくある姓で始まる行を、名前として優先する', () => {
  const r = extractFields(
    lines([
      ['株式会社サンプル', 30],
      ['技術 開発', 40], // 大きいが名前ではない
      ['佐藤 花子', 34],
    ]),
  )
  assert.equal(r.name, '佐藤 花子')
})

test('2回目の読み取りで、空いている項目だけを埋める', () => {
  const empty = { name: '', company: '', department: '', title: '', prefecture: '', city: '', phone: '', email: '' }
  const first = { ...empty, company: '株式会社サンプル', prefecture: '東京都', phone: '03-1234-5678' }
  const second = { ...empty, name: '山田 太郎', company: '株式会社サンブル', prefecture: '大阪府', city: '大阪市', phone: '06-0000-0000' }
  const merged = mergeMissing(first, second)
  assert.equal(merged.name, '山田 太郎')
  assert.equal(merged.company, '株式会社サンプル') // 1回目のまま
  assert.equal(merged.phone, '03-1234-5678')
  assert.equal(merged.prefecture, '東京都')
  assert.equal(merged.city, '') // 別の都道府県の市は使わない
})

test('OCR の自信が低い行は、名前にしない', () => {
  const lines = [
    { text: '株式会社サンプル', height: 30, confidence: 90 },
    { text: '山田 太郎', height: 40, confidence: 20 },
    { text: '鈴木 一郎', height: 36, confidence: 85 },
  ]
  assert.equal(extractFields(lines).name, '鈴木 一郎')
})

const ocr = (rows: [string, number, number][]) => rows.map(([text, height, confidence]) => ({ text, height, confidence }))

test('1文字ずつ空けて書いた氏名は、空白を詰める', () => {
  assert.equal(normalizeLine('秋 田 光 生'), '秋田光生')
  assert.equal(normalizeLine('原 史 泰'), '原史泰')
  assert.equal(normalizeLine('山田 太郎'), '山田 太郎')
})

test('拠点・肩書きの行（東京支社・上席主幹）は氏名にしない', () => {
  const r = extractFields(
    ocr([
      ['素子戦略室', 54, 92],
      ['担当次長', 53, 94],
      ['株式会社サンプル', 50, 90],
      ['東京 支社', 50, 96],
      ['〒105-0004 東京都港区新橋4-3-1', 42, 93],
    ]),
  )
  assert.equal(r.name, '')
  assert.equal(r.title, '担当次長')
  assert.equal(extractFields(ocr([['上席 主幹', 59, 87]])).name, '')
})

test('ロゴ・QR コードの読み違い（大文字だけの短い語・「回」）は氏名にしない', () => {
  assert.equal(extractFields(ocr([['EME NY', 120, 80]])).name, '')
  assert.equal(extractFields(ocr([['回第菩回', 120, 80]])).name, '')
})

test('OCR の自信が低い氏名でも、隣にメールアドレスと合うローマ字があれば使う', () => {
  const r = extractFields(
    ocr([
      ['秋 田 光 生', 119, 0],
      ['Mitsuo Akita', 63, 88],
      ['東京 支社', 50, 96],
      ['mitsuo.akita@example.com', 50, 80],
    ]),
  )
  assert.equal(r.name, '秋田光生')
})

test('OCR の自信が低い氏名は、読み方を変えても同じに読めた時だけ使う', () => {
  const first = extractWithNames(ocr([['中 澤 正志', 229, 36], ['株式会社サンプル', 53, 94]]))
  assert.equal(first.fields.name, '') // 1回の読み取りだけでは使わない
  const second = extractWithNames(ocr([['中 澤 正志', 56, 44], ['上品', 40, 20]]))
  assert.equal(chooseName([first.names, second.names]), '中澤正志')
  // 読み方を変えると別の文字になるごみは、使わない
  const junk = extractWithNames(ocr([['下 の', 70, 0]]))
  assert.equal(chooseName([junk.names, extractWithNames(ocr([['上品', 40, 20]])).names]), '')
})

test('姓だけ読めた候補より、姓と名がそろった候補を選ぶ', () => {
  const a = extractWithNames(ocr([['堀口 桜子', 131, 58]]))
  const b = extractWithNames(ocr([['堀口', 123, 88], ['桜 子', 57, 59]]))
  assert.equal(chooseName([a.names, b.names]), '堀口 桜子')
})

test('語の途中に入った役職の字（「表面処理事業部」の「理事」）は、役職にしない', () => {
  const r = extractFields(lines([['表面処理事業部', 59], ['電子材料統括部', 59], ['部長', 65], ['楠正澄', 136]]))
  assert.equal(r.title, '部長')
  assert.equal(r.department, '表面処理事業部')
  assert.equal(r.name, '楠正澄')
  assert.equal(extractFields(lines([['営業部課長', 30]])).title, '課長')
  assert.equal(extractFields(lines([['理事 山田太郎', 30]])).title, '理事')
})

test('番号と見出しがくっついた行（「…1302Fax03-…」）でも、FAX ではない番号を選ぶ', () => {
  assert.equal(findPhone(['Tel 080-8818-1302Fax03-5931-4030']), '080-8818-1302')
})

test('会社名の最後の長音（「デンソー」）は消さない', () => {
  assert.equal(extractFields(lines([['株式会社デンソー', 57]])).company, '株式会社デンソー')
  assert.equal(extractFields(lines([['株式会社サンプル ーー', 57]])).company, '株式会社サンプル')
})

test('姓に「部」が入った氏名（「阿部 晃博」）を、部署にしない', () => {
  const line = (text: string, height = 30) => ({ text, height, confidence: 90 })
  const f = extractFields([
    line('阿部 晃博', 48),
    line('エレクトロニクス事業部'),
    line('リージョナルアカウント部'),
    line('アプリケーションエンジニア'),
    line('Tel 045-931-5725（本社・ホットライン）'),
    line('akihiro.abe@trumpf.com'),
    line('トルンプ株式会社', 32),
    line('本 社'),
    line('：〒226-0006 横浜市緑区白山1-18-2'),
  ])
  assert.equal(f.name, '阿部 晃博')
  assert.equal(f.department, 'エレクトロニクス事業部')
  assert.equal(f.company, 'トルンプ株式会社')
  assert.equal(f.title, 'アプリケーションエンジニア')
})

test('部署の後ろに氏名が続く行（「営業部 田中」）は、これまで通り部署の行とする', () => {
  const line = (text: string, height = 30) => ({ text, height, confidence: 90 })
  const f = extractFields([line('株式会社サンプル'), line('営業部 第一課'), line('服部 太郎', 48)])
  assert.equal(f.department, '営業部 第一課')
  assert.equal(f.name, '服部 太郎')
})
