/** 画像ファイルを、キャンバスに描ける形に読み込む（ブラウザ機能を使う部分） */

export interface DecodedImage {
  source: CanvasImageSource
  width: number
  height: number
  /** 使い終わったら呼ぶ（メモリを返す） */
  close: () => void
}

/**
 * 写真を、撮影した向き（EXIF）に合わせて読み込む。
 * 古い Safari（iOS 15 など。iPhone 7 はここまで）は、createImageBitmap の向きの指定を受け付けずにエラーになるので、
 * その時は img 要素で読み込む（img 要素は、指定しなくても撮影した向きに合わせる）
 */
export async function decodeImage(file: Blob): Promise<DecodedImage> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
  } catch (e) {
    console.warn('[decode] createImageBitmap', e)
  }
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('image-decode-failed'))
      img.src = url
    })
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) }
  } catch (e) {
    URL.revokeObjectURL(url)
    throw e
  }
}
