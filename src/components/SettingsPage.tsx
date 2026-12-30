import { useEffect, useRef, useState } from 'react'
import { describeDevice, getDeviceId } from '../device.ts'
import { sameName } from '../leadRename.ts'
import { describeError, isPopupBlocked } from '../errors.ts'
import { driveConfig, ensureFolder, ensureFreshToken, listSubfolders, type DriveFolder } from '../drive.ts'
import type { SharedSettingsState } from '../hooks/useSharedSettings.ts'
import type { Lang } from '../i18n/context.ts'
import { useI18n } from '../i18n/useI18n.ts'
import { BusyNotice } from './BusyNotice.tsx'
import { ImportDataMissingError, importFromDriveFolder, importFromZip, type ImportResult } from '../importPackage.ts'
import { isOcrReady, isOcrStored, prepareOcr } from '../scan/ocr.ts'
import { belongsTo } from '../exhibitions.ts'
import { applyTheme, loadTheme, saveTheme, type ThemePreference } from '../theme.ts'
import type { Lead } from '../types.ts'
import { AiCard } from './AiCard.tsx'
import { CategoryEditor } from './CategoryEditor.tsx'
import { DevicesCard } from './DevicesCard.tsx'
import { ExhibitionCard } from './ExhibitionCard.tsx'
import { StatusMessage } from './StatusMessage.tsx'

interface Props {
  shared: SharedSettingsState
  member: string
  onMember: (name: string) => void
  /** 書き出すリード（削除済みを除く） */
  leads: Lead[]
  /** Google にログインしているか（ドライブへの保存に必要） */
  loggedIn: boolean
  /** 「既存の展示会を開く」で展示会を開いた後、ホームの画面に戻る */
  onExhibitionOpened: () => void
  /** 読み込んだリードを、この端末の一覧に反映する */
  onImported: () => Promise<void>
  /** 登録者の名前を変えた時に、過去のリードの担当者・登録者も置き換える。変えたリードの件数を返す */
  onRenameMember: (from: string, to: string) => Promise<number>
}

type ExportState =
  | { status: 'idle' }
  | { status: 'busy'; to: 'drive' | 'device' }
  | { status: 'done'; name: string; id?: string; isFolder?: boolean }
  | { status: 'error'; detail?: string; popupBlocked?: boolean }

type ImportState =
  | { status: 'idle' }
  | { status: 'loadingFolders' }
  | { status: 'pickFolder'; folders: DriveFolder[] }
  | { status: 'busy' }
  | { status: 'done'; result: ImportResult }
  | { status: 'error'; missing?: boolean; detail?: string }

type OcrState = { status: 'idle' | 'ready' | 'error' } | { status: 'busy'; p: number }

export function SettingsPage({ shared, member, onMember, leads, loggedIn, onExhibitionOpened, onImported, onRenameMember }: Props) {
  const { t, lang, setLang } = useI18n()
  const [theme, setTheme] = useState<ThemePreference>(loadTheme)
  const [memberSaved, setMemberSaved] = useState(false)
  /** 登録者の名前を変えた・統合した時の結果（何件のリードを置き換えたか） */
  const [memberNotice, setMemberNotice] = useState('')
  const [exp, setExp] = useState<ExportState>({ status: 'idle' })
  const [scope, setScope] = useState<'all' | 'exhibition'>('exhibition')
  const [ocr, setOcr] = useState<OcrState>({ status: isOcrReady() ? 'ready' : 'idle' })
  // 前に開いた時に準備が済んでいれば、もう一度ダウンロードさせない
  useEffect(() => {
    void isOcrStored().then((stored) => stored && setOcr((cur) => (cur.status === 'idle' ? { status: 'ready' } : cur)), () => {})
  }, [])
  const [imp, setImp] = useState<ImportState>({ status: 'idle' })
  const [pickedFolder, setPickedFolder] = useState('')
  const zipInputRef = useRef<HTMLInputElement>(null)

  const changeTheme = (next: ThemePreference) => {
    setTheme(next)
    saveTheme(next)
    applyTheme(next)
  }

  const current = shared.current
  const exLeads = current ? leads.filter((l) => belongsTo(l, current)) : []
  const onlyCurrent = scope === 'exhibition' && current !== null
  const targets = onlyCurrent ? exLeads : leads

  const runExport = async (to: 'drive' | 'device') => {
    // ブラウザは、ボタンを押した操作から離れたポップアップを止める。ドライブに保存する時は、ログインが必要なら
    // 最初の await より前（この押下の直後）にその場で開き、Excel の生成などはトークンが届いてから行う
    const tokenReady = to === 'drive' ? ensureFreshToken() : Promise.resolve()
    setExp({ status: 'busy', to })
    try {
      await tokenReady
      // Excel 出力のライブラリは、使う時だけ読み込む
      const { exportToDrive, exportToDevice } = await import('../exportExcel.ts')
      const run = to === 'drive' ? exportToDrive : exportToDevice
      setExp({ status: 'done', ...(await run(targets, shared.settings, onlyCurrent ? current : null, t, lang)) })
    } catch (e) {
      console.error('[export]', e)
      setExp({ status: 'error', detail: describeError(e), popupBlocked: isPopupBlocked(e) })
    }
  }

  const finishImport = async (run: () => Promise<ImportResult>) => {
    setImp({ status: 'busy' })
    try {
      const result = await run()
      // 控えに入っていた展示会を戻す（削除した展示会なら削除を取り消し、無ければ追加する）
      if (result.exhibition) shared.restoreExhibition(result.exhibition)
      setImp({ status: 'done', result })
      await onImported()
    } catch (e) {
      console.error('[import]', e)
      setImp({ status: 'error', missing: e instanceof ImportDataMissingError, detail: describeError(e) })
    }
  }

  const loadDriveFolders = async () => {
    setImp({ status: 'loadingFolders' })
    try {
      const folders = await listSubfolders(await ensureFolder())
      setPickedFolder(folders[0]?.id ?? '')
      setImp({ status: 'pickFolder', folders })
    } catch (e) {
      console.error('[import]', e)
      setImp({ status: 'error', detail: describeError(e) })
    }
  }

  const onPickZip = (file: File | undefined) => {
    if (file) void finishImport(() => importFromZip(file))
  }

  return (
    <>
      <a className="card help-card" href={`./help.html?lang=${lang}`} target="_blank" rel="noopener">
        {/* 「?」は見出しの左に並べる */}
        <span className="help-head">
          <span className="help-mark" aria-hidden="true">
            ?
          </span>
          <strong>{t('help.title')}</strong>
        </span>
        <span className="muted small">{t('help.subtitle')}</span>
      </a>

      <ExhibitionCard shared={shared} leads={leads} loggedIn={loggedIn} onOpened={onExhibitionOpened} onSynced={onImported} />

      <section className="card">
        <div className="row">
          <h2>{t('settings.language')}</h2>
          <select
            className="language-select"
            value={lang}
            aria-label={t('settings.language')}
            onChange={(e) => setLang(e.target.value as Lang)}
          >
            <option value="ja">日本語</option>
            <option value="en">English</option>
          </select>
        </div>
        <div className="row theme-row">
          <h2>{t('settings.theme')}</h2>
          <select
            className="language-select"
            value={theme}
            aria-label={t('settings.theme')}
            onChange={(e) => changeTheme(e.target.value as ThemePreference)}
          >
            <option value="auto">{t('settings.theme.auto')}</option>
            <option value="light">{t('settings.theme.light')}</option>
            <option value="dark">{t('settings.theme.dark')}</option>
          </select>
        </div>
      </section>

      <section className="card">
        <h2>{t('device.title')}</h2>
        <p className="muted small">{t('device.help')}</p>
        <label className="field">
          {t('device.member')}
          {/* 登録者一覧から選ぶと、すぐこの端末の登録者が入れ替わる。一覧にない名前（以前に入力した名前）は、一番上に残す */}
          <select
            value={member}
            onChange={(e) => {
              onMember(e.target.value)
              setMemberSaved(true)
            }}
          >
            {member === '' && <option value="">{t('device.memberNone')}</option>}
            {member !== '' && !shared.members.some((m) => m.label === member) && (
              <option value={member}>{t('device.memberUnlisted', { name: member })}</option>
            )}
            {shared.members.map((m) => (
              <option key={m.id} value={m.label}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        {memberSaved && member !== '' && (
          <p className="ok" role="status">
            {t('device.changed', { name: member })}
          </p>
        )}
        <p className="muted small">{t('device.info', { device: describeDevice(navigator.userAgent), id: getDeviceId() })}</p>

        <CategoryEditor
          embedded
          title={t('device.list')}
          help={t('device.listHelp')}
          items={shared.members}
          selected={member}
          onSelect={(label) => {
            onMember(label)
            setMemberSaved(true)
          }}
          onAdd={(label) => shared.categories.add('members', label)}
          onUpdate={(id, label, color) => {
            const before = shared.members.find((m) => m.id === id)?.label
            if (before === undefined) return null
            // 新しい名前がすでに一覧にあれば、その人に統合する（確認してから）
            const existing = shared.members.find((m) => m.id !== id && sameName(m.label, label))
            if (existing && !confirm(t('device.confirmMerge', { from: before, to: existing.label }))) return 'cancelled'
            const result = shared.categories.renameMember(id, label, color)
            if (!result.ok) return result.reason
            // この端末の登録者の名前を変えた時は、この端末の登録者も新しい名前にそろえる
            if (sameName(before, member)) onMember(result.label)
            // 過去のリードの担当者・登録者も、新しい名前にまとめて置き換える
            void onRenameMember(before, result.label).then((n) =>
              setMemberNotice(t(result.merged ? 'device.merged' : 'device.renamed', { from: before, to: result.label, n })),
            )
            return null
          }}
          onRemove={(id) => shared.categories.remove('members', id)}
          onMove={(id, dir) => shared.categories.move('members', id, dir)}
        />
        {memberNotice && (
          <p className="ok" role="status">
            {memberNotice}
          </p>
        )}
      </section>

      <DevicesCard loggedIn={loggedIn} />


      {(['importance', 'customerTypes', 'interests', 'nextActions'] as const).map((kind) => (
        <CategoryEditor
          key={kind}
          title={t(`category.${kind}`)}
          help={t(`category.${kind}Help`)}
          items={shared[kind]}
          onAdd={(label) => shared.categories.add(kind, label)}
          onUpdate={(id, label, color) => shared.categories.update(kind, id, label, color)}
          onRemove={(id) => shared.categories.remove(kind, id)}
          onMove={(id, dir) => shared.categories.move(kind, id, dir)}
        />
      ))}

      <AiCard shared={shared} loggedIn={loggedIn} />

      <section className="card">
        <h2>{t('ocrPrep.title')}</h2>
        <p className="muted small">{t('ocrPrep.help')}</p>
        {ocr.status === 'ready' ? (
          <p className="ok">✓ {t('ocrPrep.ready')}</p>
        ) : (
          <button
            className="secondary"
            disabled={ocr.status === 'busy'}
            onClick={async () => {
              setOcr({ status: 'busy', p: 0 })
              try {
                await prepareOcr((p) => setOcr({ status: 'busy', p: p.progress }))
                setOcr({ status: 'ready' })
              } catch (e) {
                console.error('[ocr-prepare]', e)
                setOcr({ status: 'error' })
              }
            }}
          >
            {ocr.status === 'busy' ? t('ocr.loading', { p: Math.round(ocr.p * 100) }) : t('ocrPrep.button')}
          </button>
        )}
        {ocr.status === 'error' && <p className="error">{t('ocrPrep.failed')}</p>}
      </section>

      <section className="card">
        <h2>{t('export.title')}</h2>
        <p className="muted small">{t('export.help', { folder: driveConfig.folderName })}</p>
        {current && (
          <div className="field" role="radiogroup" aria-label={t('export.scope')}>
            {t('export.scope')}
            <label className="radio">
              <input type="radio" checked={scope === 'exhibition'} onChange={() => setScope('exhibition')} />
              {t('export.scopeExhibition', { name: current.name || t('exhibition.untitled'), n: exLeads.length })}
            </label>
            <label className="radio">
              <input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} />
              {t('export.scopeAll', { n: leads.length })}
            </label>
          </div>
        )}
        <div className="capture-buttons">
          <button
            className="primary"
            disabled={!loggedIn || targets.length === 0 || exp.status === 'busy'}
            onClick={() => void runExport('drive')}
          >
            {exp.status === 'busy' && exp.to === 'drive' ? t('export.busy') : t('export.button')}
          </button>
          <button
            className="secondary"
            disabled={targets.length === 0 || exp.status === 'busy'}
            onClick={() => void runExport('device')}
          >
            {exp.status === 'busy' && exp.to === 'device' ? t('export.busy') : t('export.download')}
          </button>
        </div>
        {/* 書き出しは、名刺の画像が多いと時間がかかる。終わるまで砂時計を出す（止まっていないと分かるように） */}
        {exp.status === 'busy' && (
          <BusyNotice text={t(exp.to === 'device' ? 'export.busyZip' : 'export.busyDrive')} />
        )}
        {!loggedIn && <p className="muted small">{t('export.needLogin')}</p>}
        {targets.length === 0 && <p className="muted small">{t('export.noRecords')}</p>}
        {exp.status === 'done' && (
          <p className="ok" role="status">
            {t('export.done', { name: exp.name })}{' '}
            {exp.id && (
              <a
                href={
                  exp.isFolder
                    ? `https://drive.google.com/drive/folders/${exp.id}`
                    : `https://drive.google.com/file/d/${exp.id}/view`
                }
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('export.open')}
              </a>
            )}
          </p>
        )}
        {exp.status === 'error' && (
          <StatusMessage kind="error" text={t(exp.popupBlocked ? 'export.popupBlocked' : 'export.failed')} detail={exp.detail} />
        )}
      </section>

      <section className="card">
        <h2>{t('import.title')}</h2>
        <p className="muted small">{t('import.help')}</p>
        <div className="capture-buttons">
          <button
            className="secondary"
            disabled={!loggedIn || imp.status === 'busy' || imp.status === 'loadingFolders'}
            onClick={() => void loadDriveFolders()}
          >
            {imp.status === 'loadingFolders' ? t('import.busy') : t('import.fromDrive')}
          </button>
          <button className="secondary" disabled={imp.status === 'busy'} onClick={() => zipInputRef.current?.click()}>
            {t('import.fromDevice')}
          </button>
        </div>
        <input
          ref={zipInputRef}
          type="file"
          accept=".zip,.xlsx,application/zip,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          hidden
          onChange={(e) => {
            onPickZip(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        {!loggedIn && <p className="muted small">{t('import.needLogin')}</p>}

        {imp.status === 'pickFolder' &&
          (imp.folders.length === 0 ? (
            <p className="muted small">{t('import.noFolders')}</p>
          ) : (
            <label className="field">
              {t('import.pickFolder')}
              <div className="two">
                <select value={pickedFolder} onChange={(e) => setPickedFolder(e.target.value)}>
                  {imp.folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
                <button className="primary" onClick={() => void finishImport(() => importFromDriveFolder(pickedFolder))}>
                  {t('import.button')}
                </button>
              </div>
            </label>
          ))}
        {imp.status === 'loadingFolders' && <BusyNotice text={t('import.busyFolders')} />}
        {imp.status === 'busy' && <BusyNotice text={t('import.busyLong')} />}
        {imp.status === 'done' && (
          <p className="ok" role="status">
            {t('import.done', { n: imp.result.imported, withPhoto: imp.result.withPhoto })}
            {imp.result.exhibition && (
              <>
                <br />
                {t('import.restoredExhibition', { name: imp.result.exhibition.name || t('exhibition.untitled') })}
              </>
            )}
          </p>
        )}
        {imp.status === 'error' && (
          <StatusMessage
            kind="error"
            text={t(imp.missing ? 'import.noData' : 'import.failed')}
            detail={imp.missing ? undefined : imp.detail}
          />
        )}
      </section>

      <p className="privacy-link">
        <a href="./privacy.html" target="_blank" rel="noopener">
          {t('settings.privacy')}
        </a>
      </p>
    </>
  )
}
