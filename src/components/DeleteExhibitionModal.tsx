import { useEffect, useState } from 'react'
import { getAllLeads } from '../db.ts'
import { getDeviceId } from '../device.ts'
import { describeError } from '../errors.ts'
import { belongsTo, type Exhibition } from '../exhibitions.ts'
import { useOnline } from '../hooks/useOnline.ts'
import type { SharedSettings } from '../settings.ts'
import { syncNow } from '../sync.ts'
import { useI18n } from '../i18n/useI18n.ts'
import type { Lead } from '../types.ts'
import { BusyNotice } from './BusyNotice.tsx'

interface Props {
  exhibition: Exhibition
  /** この展示会のリード（件数の表示に使う。控えは、同期した後の最新のリードで作る） */
  leads: Lead[]
  settings: SharedSettings
  /** Google にログインしているか（控えをドライブに書き出すのに必要） */
  loggedIn: boolean
  /** 控えを書き出し終わった（ここで展示会を削除する）。folderName は控えのフォルダーの名前 */
  onDeleted: (folderName: string) => void
  onCancel: () => void
  /** 削除の前の同期で取り込んだリードを、画面にも出す */
  onSynced: () => Promise<void>
}

/**
 * 展示会の削除の確認（「本当に削除しますか？」）。
 * 削除の前に、控え（Excel・名刺画像・データ）を Google ドライブに書き出す。控えを「読み込む」と展示会ごと戻せる。
 * アプリの中では完全には削除しない（データはドライブに残る）。完全に消す時は、Google ドライブで手で消してもらう
 */
export function DeleteExhibitionModal({ exhibition, leads, settings, loggedIn, onDeleted, onCancel, onSynced }: Props) {
  const { t, lang } = useI18n()
  const online = useOnline()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = exhibition.name || t('exhibition.untitled')
  const canDelete = loggedIn && online

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      // 先に同期して、ほかの端末が登録したリードも取り込んでから、控えを作る
      // （控えに入らないリードまで、削除で見えなくならないように）
      await syncNow(lang)
      await onSynced()
      const latest = (await getAllLeads()).filter((l) => !l.deleted && !l.trashedAt && belongsTo(l, exhibition))
      // 書き出しの部品（Excel を作るライブラリ）は大きいので、使う時に読み込む
      const [{ exportToDrive }, { backupPackageName }] = await Promise.all([import('../exportExcel.ts'), import('../excelData.ts')])
      const folder = backupPackageName(exhibition.name, t('exhibitionDelete.folderLabel'), new Date(), getDeviceId())
      const result = await exportToDrive(latest, settings, exhibition, t, lang, folder)
      // 名刺画像を取り出せず、控えに入らなかった時は、削除してよいか確かめる
      if (result.missingPhotos > 0 && !confirm(t('exhibitionDelete.missingPhotos', { n: result.missingPhotos }))) {
        setBusy(false)
        return
      }
      onDeleted(result.name)
    } catch (e) {
      console.error('[exhibition-delete]', e)
      // 控えを書き出せなかった時は、削除しない
      setError(describeError(e))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => !busy && onCancel()}>
      <div
        className="modal-card confirm-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-exhibition-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="delete-exhibition-title">{t('exhibitionDelete.title')}</h2>
        <p>
          <strong>{t('exhibitionDelete.target', { name, n: leads.length })}</strong>
        </p>
        <ul className="small delete-notes">
          <li>{t('exhibitionDelete.hidden')}</li>
          <li>{t('exhibitionDelete.backup')}</li>
          <li>{t('exhibitionDelete.restore')}</li>
        </ul>
        <p className="banner banner-caution small">{t('exhibitionDelete.manual')}</p>
        {!canDelete && <p className="error small">{t(loggedIn ? 'exhibitionDelete.needOnline' : 'exhibitionDelete.needLogin')}</p>}
        {error && (
          <p className="error small">
            {t('exhibitionDelete.failed')} ({error})
          </p>
        )}
        {busy && <BusyNotice text={t('exhibitionDelete.busyLong')} />}
        <div className="confirm-actions">
          <button className="secondary" onClick={onCancel} disabled={busy} autoFocus>
            {t('common.cancel')}
          </button>
          <button className="danger-btn" onClick={() => void run()} disabled={!canDelete || busy}>
            {busy ? t('exhibitionDelete.busy') : t('exhibitionDelete.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
