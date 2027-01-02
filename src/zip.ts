/**
 * 展示会ごとの書き出し（Excel・名刺画像・JSONデータ）を、この端末には1つのファイルとしてダウンロードするための
 * 簡易な ZIP の作成・展開。ブラウザのダウンロードはフォルダーを作れないので、複数のファイルをまとめる。
 * 圧縮・展開はブラウザ標準の CompressionStream/DecompressionStream（deflate-raw）を使う
 * （対応していない環境では、圧縮せずそのまま保存する。どちらでも読み込みには対応する）。
 */

export interface ZipEntry {
  name: string
  data: Uint8Array
}

/**
 * ZIP に入れるファイル。Blob（名刺画像・Excel など、もう圧縮してあるもの）は、圧縮し直さず、写しも作らずにそのまま入れる
 * （名刺が数百枚ある時に、全部をメモリに広げないため）
 */
export interface ZipSource {
  name: string
  data: Uint8Array | Blob
}

/** ZIP の中のファイル。中身は read を呼んだ時に取り出す */
export interface ZipItem {
  name: string
  read: () => Promise<Uint8Array>
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

async function deflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** 汎用ビットフラグの bit 11: ファイル名が UTF-8（これがないと日本語版 Windows の展開ソフトが Shift_JIS と見なして文字化けする） */
const FLAG_UTF8 = 0x0800

/** Info-ZIP Unicode Path 拡張フィールド(0x7075)。bit 11 を見ない古い展開ソフト向けの保険 */
function unicodePathField(nameBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const field = new Uint8Array(new ArrayBuffer(4 + 5 + nameBytes.length))
  const view = new DataView(field.buffer)
  view.setUint16(0, 0x7075, true)
  view.setUint16(2, 5 + nameBytes.length, true)
  field[4] = 1 // バージョン
  view.setUint32(5, crc32(nameBytes), true)
  field.set(nameBytes, 9)
  return field
}

function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  return { date, time }
}

/** 圧縮した ZIP を展開できるか（古い端末には無い） */
export function canInflate(): boolean {
  try {
    return !!new DecompressionStream('deflate-raw')
  } catch {
    return false
  }
}

/** 複数のファイルを1つの ZIP にまとめる */
export async function createZip(entries: ZipSource[]): Promise<Blob> {
  const encoder = new TextEncoder()
  const { date, time } = dosDateTime()
  const parts: BlobPart[] = []
  const central: BlobPart[] = []
  let offset = 0
  let centralSize = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const extra = unicodePathField(nameBytes)
    const { data } = entry
    const isBlob = data instanceof Blob
    const size = isBlob ? data.size : data.length
    const crc = crc32(isBlob ? new Uint8Array(await data.arrayBuffer()) : data)
    const compressed = isBlob ? null : await deflate(data)
    const method = compressed ? 8 : 0
    const bodySize = compressed?.length ?? size

    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, FLAG_UTF8, true)
    local.setUint16(8, method, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, bodySize, true)
    local.setUint32(22, size, true)
    local.setUint16(26, nameBytes.length, true)
    local.setUint16(28, extra.length, true)
    parts.push(local.buffer, nameBytes.slice(), extra, (compressed ?? data) as BlobPart)

    const centralHeader = new DataView(new ArrayBuffer(46))
    centralHeader.setUint32(0, 0x02014b50, true)
    centralHeader.setUint16(4, 20, true)
    centralHeader.setUint16(6, 20, true)
    centralHeader.setUint16(8, FLAG_UTF8, true)
    centralHeader.setUint16(10, method, true)
    centralHeader.setUint16(12, time, true)
    centralHeader.setUint16(14, date, true)
    centralHeader.setUint32(16, crc, true)
    centralHeader.setUint32(20, bodySize, true)
    centralHeader.setUint32(24, size, true)
    centralHeader.setUint16(28, nameBytes.length, true)
    centralHeader.setUint16(30, extra.length, true)
    centralHeader.setUint32(42, offset, true)
    central.push(centralHeader.buffer, nameBytes, extra)

    offset += 30 + nameBytes.length + extra.length + bodySize
    centralSize += 46 + nameBytes.length + extra.length
  }

  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, centralSize, true)
  end.setUint32(16, offset, true)

  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' })
}

/**
 * ZIP の中のファイルの一覧を読む（末尾の中央ディレクトリを読む。ZIP コメントは付いていない前提）。
 * 中身は、要る時に1つずつ取り出す（名刺画像の多い控えを、全部メモリに広げないため）
 */
export async function openZip(blob: Blob): Promise<ZipItem[]> {
  const view = async (start: number, end: number) => new DataView(await blob.slice(start, end).arrayBuffer())
  if (blob.size < 22) throw new Error('invalid-zip')
  const eocd = await view(blob.size - 22, blob.size)
  if (eocd.getUint32(0, true) !== 0x06054b50) throw new Error('invalid-zip')
  const count = eocd.getUint16(10, true)
  const centralStart = eocd.getUint32(16, true)
  const central = await view(centralStart, centralStart + eocd.getUint32(12, true))
  const decoder = new TextDecoder()
  const items: ZipItem[] = []
  let pos = 0
  for (let i = 0; i < count; i++) {
    if (pos + 46 > central.byteLength || central.getUint32(pos, true) !== 0x02014b50) throw new Error('invalid-zip-central')
    const method = central.getUint16(pos + 10, true)
    const compSize = central.getUint32(pos + 20, true)
    const nameLen = central.getUint16(pos + 28, true)
    const extraLen = central.getUint16(pos + 30, true)
    const commentLen = central.getUint16(pos + 32, true)
    const localOffset = central.getUint32(pos + 42, true)
    const name = decoder.decode(new Uint8Array(central.buffer, pos + 46, nameLen))
    pos += 46 + nameLen + extraLen + commentLen
    items.push({
      name,
      read: async () => {
        const local = await view(localOffset, localOffset + 30)
        const start = localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true)
        const raw = new Uint8Array(await blob.slice(start, start + compSize).arrayBuffer())
        return method === 0 ? raw : inflate(raw)
      },
    })
  }
  return items
}

/** ZIP からすべてのファイルを取り出す */
export async function readZip(blob: Blob): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = []
  for (const { name, read } of await openZip(blob)) entries.push({ name, data: await read() })
  return entries
}
