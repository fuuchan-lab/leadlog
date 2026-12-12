/**
 * 待ち時間のある処理（Google ドライブへの保存・読み込み、ZIP の作成など）の間に出す、砂時計の知らせ。
 * 止まっていないと分かるように、砂時計をゆっくり回す（動きを減らす設定の端末では止める）
 */
export function BusyNotice({ text }: { text: string }) {
  return (
    <p className="banner banner-info loading-banner" role="status" aria-live="polite">
      <span className="hourglass" aria-hidden="true">
        ⏳
      </span>
      {text}
    </p>
  )
}
