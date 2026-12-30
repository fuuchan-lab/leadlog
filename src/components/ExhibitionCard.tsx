import { useMemo, useRef, useState } from 'react'
import { putPhoto } from '../db.ts'
import { describeError } from '../errors.ts'
import { belongsTo, dayCount, newExhibition, parseDate, type Exhibition } from '../exhibitions.ts'
import type { ExhibitionFields, SharedSettingsState } from '../hooks/useSharedSettings.ts'
import { LOCALES } from '../i18n/context.ts'
import { useI18n } from '../i18n/useI18n.ts'
import { useLeaveGuard } from '../leaveGuard.ts'
import { shrinkLogo } from '../scan/logo.ts'
import type { Lead } from '../types.ts'
import { DateRangePicker } from './DateRangePicker.tsx'
import { DeleteExhibitionModal } from './DeleteExhibitionModal.tsx'
import { HourRangePicker } from './HourRangePicker.tsx'
import { LeadPhoto } from './LeadPhoto.tsx'

interface Props {
  shared: SharedSettingsState
  leads: Lead[]
  /** Google にログインしているか（展示会の削除の前に、控えをドライブに書き出すのに必要） */
  loggedIn: boolean
  /** 一覧で選んだ展示会を「既存の展示会を開く」で開いた後、ホームの画面に戻る */
  onOpened: () => void
  /** 端末のリードを読み直す（削除の前の同期で、ほかの端末のリードを取り込んだ時） */
  onSynced: () => Promise<void>
}

/** 下の入力欄が「編集」（開いている展示会を直す）か「新しい展示会」を作るか */
type FormTab = 'edit' | 'new'

const fieldsOf = (e: Exhibition): ExhibitionFields => ({
  name: e.name,
  location: e.location,
  startDate: e.startDate,
  endDate: e.endDate,
  startHour: e.startHour,
  endHour: e.endHour,
  logoId: e.logoId,
})

/**
 * 設定の「展示会」。
 * 上から順に: この端末で開いている展示会 → 展示会の一覧（選べる。🗑 で削除） →
 * 「編集・新しい展示会・既存の展示会を開く」のボタン → 選んだボタンに応じた入力欄。
 * 「既存の展示会を開く」は、一覧で選んだ展示会をこの端末で開き、ホームの画面に戻る。
 * 展示会の一覧と内容は全員で共有し、どれを開くかは端末ごと
 */
export function ExhibitionCard({ shared, leads, loggedIn, onOpened, onSynced }: Props) {
  const { t, lang } = useI18n()
  const { current, exhibitions } = shared
  const [tab, setTab] = useState<FormTab>(current ? 'edit' : 'new')
  const [draft, setDraft] = useState<ExhibitionFields>(() => fieldsOf(current ?? newExhibition('draft')))
  /** 編集中の入力欄の元になった、展示会の ID と内容（同期で変わったことに気づくため） */
  const [base, setBase] = useState(() => (current ? { id: current.id, fields: fieldsOf(current) } : null))
  const [saved, setSaved] = useState(false)
  const logoInput = useRef<HTMLInputElement>(null)
  const [logoError, setLogoError] = useState<string | null>(null)
  /** 削除の確認（「本当に削除しますか？」）を出している展示会 */
  const [deleting, setDeleting] = useState<Exhibition | null>(null)
  /** 削除した展示会と、控えのフォルダーの名前（削除のお知らせ） */
  const [deletedInfo, setDeletedInfo] = useState<{ name: string; folder: string } | null>(null)
  /** コピーして新規作成した時の、コピー元の展示会名 */
  const [copiedFrom, setCopiedFrom] = useState<string | null>(null)
  /** 一覧で選んでいる展示会（「既存の展示会を開く」で開く対象）。初めは、いま開いているものを選んでおく */
  const [pickedId, setPickedId] = useState<string | null>(current?.id ?? null)
  // ほかの操作（別の端末での切り替え・展示会を開いた直後など）で、開いている展示会が変わったら、選択もそれに合わせる
  const lastCurrentId = useRef(current?.id ?? null)
  if (lastCurrentId.current !== (current?.id ?? null)) {
    lastCurrentId.current = current?.id ?? null
    setPickedId(current?.id ?? null)
  }

  const fmt = (s: string) => parseDate(s).toLocaleDateString(LOCALES[lang], { month: 'numeric', day: 'numeric', weekday: 'short' })
  const period = (e: Pick<Exhibition, 'startDate' | 'endDate'>) =>
    `${fmt(e.startDate)} 〜 ${fmt(e.endDate)}（${t('exhibition.dayCount', { n: dayCount(e) })}）`

  const switchTab = (next: FormTab) => {
    setTab(next)
    setSaved(false)
    setCopiedFrom(null)
    setDraft(fieldsOf(next === 'edit' && current ? current : newExhibition('draft')))
  }

  // 開いている展示会が、同期などで変わった時に、入力欄を合わせる。
  // 合わせないと、古い内容や別の展示会の内容で上書き保存してしまう
  if (current && (base?.id !== current.id || JSON.stringify(base.fields) !== JSON.stringify(fieldsOf(current)))) {
    const latest = fieldsOf(current)
    setBase({ id: current.id, fields: latest })
    if (tab === 'edit') {
      // 同じ展示会なら、この画面で直した項目はそのまま残し、ほかの項目だけ新しい内容にする
      const edited =
        base?.id === current.id
          ? Object.fromEntries(Object.entries(draft).filter(([k, v]) => v !== base.fields[k as keyof ExhibitionFields]))
          : {}
      setDraft({ ...latest, ...edited })
    }
  }

  const set = (patch: Partial<ExhibitionFields>) => {
    setDraft((cur) => ({ ...cur, ...patch }))
    setSaved(false)
  }

  /**
   * 開いている展示会の設定をコピーして、新しい展示会の入力を始める。
   * 名前（「（コピー）」を付ける）・会場・開場時間をコピーし、開催日は新しい日程を選ぶよう初期値に戻す。
   * リード（顧客情報）はコピーしない
   */
  const copyAsNew = (from: Exhibition) => {
    const fresh = newExhibition('draft')
    setTab('new')
    setSaved(false)
    setCopiedFrom(from.name || t('exhibition.untitled'))
    setDraft({
      ...fieldsOf(from),
      name: t('exhibition.copyName', { name: from.name }),
      startDate: fresh.startDate,
      endDate: fresh.endDate,
    })
  }

  /** アルバムから選んだロゴを縮小して保存する（同期でドライブにも上がり、ほかの端末にも表示される） */
  const pickLogo = async (file: File | undefined) => {
    if (!file) return
    setLogoError(null)
    try {
      const logo = await shrinkLogo(file)
      const id = `logo-${crypto.randomUUID()}`
      await putPhoto({ id, blob: logo.blob, synced: false })
      set({ logoId: id })
    } catch (e) {
      console.error('[logo]', e)
      setLogoError(describeError(e))
    }
  }

  const cleaned = { ...draft, name: draft.name.trim(), location: draft.location.trim() }

  /** 空白・大文字小文字の違いを無視して比べる（「SEMICON2026」と「SEMICON 2026」のような、紛らわしい名前を見分けるため） */
  const normalizeName = (name: string) => name.replace(/\s+/g, '').toLowerCase()
  /** 新しく作ろうとしている名前と紛らわしい、既存の展示会（自分自身は除く） */
  const similarExisting = shared.settings.exhibitions.find(
    (e) => !e.deleted && (tab === 'new' || e.id !== current?.id) && normalizeName(e.name) === normalizeName(cleaned.name) && e.name !== cleaned.name,
  )
  /** 紛らわしい名前のまま作成してよいか確認する。問題なければ（確認不要なら）true */
  const confirmCreate = (): boolean =>
    !similarExisting || confirm(t('exhibition.confirmSimilarName', { existing: similarExisting.name, entered: cleaned.name }))
  /** 変えた項目だけ（変えていない項目は、ほかの端末の新しい内容を残す） */
  const changedFields: Partial<ExhibitionFields> = current
    ? Object.fromEntries(Object.entries(cleaned).filter(([k, v]) => v !== fieldsOf(current)[k as keyof ExhibitionFields]))
    : {}
  const changed = Object.keys(changedFields).length > 0

  // 「戻る」で「変更を保存しますか？」を出すための登録。展示会名が空のものは保存できないので、変更なしとみなす
  const unsaved = cleaned.name !== '' && ((tab === 'edit' && changed) || tab === 'new')
  useLeaveGuard('exhibition', unsaved, () => {
    if (tab === 'new') {
      // 紛らわしい名前をやめた時は、保存せずに設定の画面に留まる
      if (!confirmCreate()) return false
      shared.createExhibition(cleaned)
    } else if (current) shared.updateExhibition(current.id, changedFields)
    return true
  })

  /** 展示会ごとのリードの件数（入力のたびに数え直さない） */
  const counts = useMemo(
    () => new Map(exhibitions.map((e) => [e.id, leads.filter((l) => belongsTo(l, e)).length])),
    [exhibitions, leads],
  )

  /** 一覧で選んだ展示会を開いて、ホームの画面に戻る */
  const openPicked = () => {
    if (!pickedId) return
    if (unsaved && !confirm(t('exhibition.confirmDiscard'))) return
    shared.openExhibition(pickedId)
    onOpened()
  }

  return (
    <section className="card">
      <h2>{t('exhibition.title')}</h2>
      <p className="muted small">{t('exhibition.help')}</p>
      {/* 「開いている展示会」は、下の一覧の「開いています」の印で分かるので、ここでは繰り返さない */}
      {!current && <p className="banner banner-info">{t('exhibition.none')}</p>}
      {deletedInfo && (
        <p className="banner banner-info small" role="status">
          {t('exhibitionDelete.done', deletedInfo)}
        </p>
      )}
      {deleting && (
        <DeleteExhibitionModal
          exhibition={deleting}
          leads={leads.filter((l) => belongsTo(l, deleting))}
          settings={shared.settings}
          loggedIn={loggedIn}
          onCancel={() => setDeleting(null)}
          onSynced={onSynced}
          onDeleted={(folder) => {
            const wasCurrent = deleting.id === current?.id
            shared.removeExhibition(deleting.id)
            setDeletedInfo({ name: deleting.name || t('exhibition.untitled'), folder })
            setDeleting(null)
            if (wasCurrent) switchTab('new')
          }}
        />
      )}

      {exhibitions.length > 0 && (
        <ul className="exhibition-list">
          {exhibitions.map((e) => {
            const count = counts.get(e.id) ?? 0
            const isCurrent = e.id === current?.id
            const isPicked = e.id === pickedId
            return (
              <li key={e.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={isPicked}
                  className={`exhibition-item${isPicked ? ' picked' : ''}`}
                  onClick={() => setPickedId(e.id)}
                >
                  <span>
                    <strong>{e.name || t('exhibition.untitled')}</strong>
                    {isCurrent && <span className="tag tag-muted">{t('exhibition.opened')}</span>}
                    <br />
                    <span className="muted small">
                      {period(e)}
                      {e.location && ` · ${e.location}`}
                    </span>
                  </span>
                  <span className="exhibition-count">{t('list.count', { n: count })}</span>
                </button>
                {/* 展示会の削除。「本当に削除しますか？」を出し、控えをドライブに書き出してから表示を消す */}
                <button
                  type="button"
                  className="icon-delete"
                  aria-label={t('exhibition.deleteNamed', { name: e.name || t('exhibition.untitled') })}
                  title={t('exhibition.deleteNamed', { name: e.name || t('exhibition.untitled') })}
                  onClick={() => setDeleting(e)}
                >
                  🗑
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="seg-tabs" role="tablist">
        {current && (
          <button type="button" role="tab" aria-selected={tab === 'edit'} className={tab === 'edit' ? 'on' : ''} onClick={() => switchTab('edit')}>
            ✏️ {t('exhibition.tabEdit')}
          </button>
        )}
        <button type="button" role="tab" aria-selected={tab === 'new'} className={tab === 'new' ? 'on' : ''} onClick={() => switchTab('new')}>
          ＋ {t('exhibition.tabNew')}
        </button>
        {exhibitions.length > 0 && (
          <button type="button" disabled={!pickedId} onClick={openPicked}>
            📂 {t('exhibition.openPicked')}
          </button>
        )}
      </div>

      <div className="editor">
        {tab === 'edit' && current && (
          <button type="button" className="secondary" onClick={() => copyAsNew(current)}>
            📋 {t('exhibition.copyAsNew')}
          </button>
        )}
        {tab === 'new' && copiedFrom && (
          <p className="banner banner-info">{t('exhibition.copyNote', { name: copiedFrom })}</p>
        )}
        <label className="field">
          {t('exhibition.name')}
          <input
            type="text"
            maxLength={60}
            placeholder={t('exhibition.namePlaceholder')}
            value={draft.name}
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
        <label className="field">
          {t('exhibition.location')}
          <input
            type="text"
            maxLength={80}
            placeholder={t('exhibition.locationPlaceholder')}
            value={draft.location}
            onChange={(e) => set({ location: e.target.value })}
          />
        </label>
        <div className="field">
          {t('exhibition.logo')}
          <div className="logo-field">
            {draft.logoId ? (
              <LeadPhoto key={draft.logoId} id={draft.logoId} className="logo-preview" alt={t('exhibition.logo')} />
            ) : (
              <span className="logo-empty muted small">{t('exhibition.logoNone')}</span>
            )}
            <span className="logo-actions">
              <button type="button" className="secondary" onClick={() => logoInput.current?.click()}>
                🖼 {t(draft.logoId ? 'exhibition.logoChange' : 'exhibition.logoPick')}
              </button>
              {draft.logoId && (
                <button type="button" className="link danger" onClick={() => set({ logoId: undefined })}>
                  {t('common.delete')}
                </button>
              )}
            </span>
          </div>
          <span className="muted small">{t('exhibition.logoHelp')}</span>
          {logoError && (
            <span className="error small">
              {t('scan.failed')} ({logoError})
            </span>
          )}
          {/* capture を付けないので、スマホではアルバム（写真ライブラリ）から選べる */}
          <input
            ref={logoInput}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void pickLogo(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </div>
        <div className="field">
          {t('exhibition.dates')}
          <DateRangePicker
            key={`${tab}-${current?.id ?? ''}`}
            startDate={draft.startDate}
            endDate={draft.endDate}
            onChange={(r) => set(r)}
          />
        </div>
        <div className="field">
          {t('exhibition.hours')}
          <HourRangePicker
            key={`${tab}-${current?.id ?? ''}`}
            startHour={draft.startHour}
            endHour={draft.endHour}
            onChange={(r) => set(r)}
          />
        </div>
        {tab === 'new' ? (
          <div className="row">
            <span />
            <button
              className="primary"
              disabled={!cleaned.name}
              onClick={() => {
                if (!confirmCreate()) return
                shared.createExhibition(cleaned)
                setTab('edit')
                setCopiedFrom(null)
                setSaved(true)
              }}
            >
              {t('exhibition.create')}
            </button>
          </div>
        ) : (
          current && (
            <div className="row">
              <button
                className="link danger"
                onClick={() => setDeleting(current)}
              >
                {t('common.delete')}
              </button>
              <span>
                {saved && <span className="ok">{t('exhibition.saved')} </span>}
                <button
                  className="primary"
                  disabled={!changed || !cleaned.name}
                  onClick={() => {
                    shared.updateExhibition(current.id, changedFields)
                    setSaved(true)
                  }}
                >
                  {t('common.save')}
                </button>
              </span>
            </div>
          )
        )}
        {!cleaned.name && <p className="muted small">{t('exhibition.needName')}</p>}
      </div>
    </section>
  )
}
