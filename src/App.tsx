import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { adScriptLoaded } from './adsense.ts'
import { isAdFreeAccount, useAdsOff } from './adsOff.ts'
import { requestApply } from './busy.ts'
import { BottomDock, type Tab } from './components/BottomDock.tsx'
import { CaptureCard } from './components/CaptureCard.tsx'
import { Header } from './components/Header.tsx'
import { LeadList } from './components/LeadList.tsx'
import { MemberPrompt } from './components/MemberPrompt.tsx'
import { SaveChangesModal } from './components/SaveChangesModal.tsx'
import { StatusCard } from './components/StatusCard.tsx'
import { loadMember, saveMember } from './device.ts'
import { isArchivedLead } from './exhibitions.ts'
import { MAX_DEVICES } from './devices.ts'
import { cachedAccountEmail, useGoogleAuth } from './hooks/useGoogleAuth.ts'
import { useLeads } from './hooks/useLeads.ts'
import { useOnline } from './hooks/useOnline.ts'
import { useSharedSettings } from './hooks/useSharedSettings.ts'
import { useSync } from './hooks/useSync.ts'
import { useI18n } from './i18n/useI18n.ts'
import { hasUnsavedChanges, saveAllChanges } from './leaveGuard.ts'

// 設定の画面（展示会・分類の編集、Excel の読み込みなど）は開いた時に読み込み、最初の表示を軽くする
const SettingsPage = lazy(() => import('./components/SettingsPage.tsx').then((m) => ({ default: m.SettingsPage })))

export default function App() {
  const { t, lang } = useI18n()
  const online = useOnline()
  // 下のナビゲーションで切り替える画面。URL の末尾が #settings なら設定の画面から開く（ホーム画面のショートカットや確認用）
  const [tab, setTab] = useState<Tab>(() => (location.hash === '#settings' ? 'settings' : 'capture'))
  /** 設定の画面を離れる時に「変更を保存しますか？」を出している間、行き先を覚えておく */
  const [pendingTab, setPendingTab] = useState<Tab | null>(null)
  const [member, setMember] = useState(loadMember)
  const { leads: allLeads, trash, unsyncedCount, reload, add, update, moveToTrash, restore, purge, moveTo, renameMember } = useLeads()
  const shared = useSharedSettings()
  // 控えを書き出して削除した展示会のリードは、どの画面にも出さない（データは端末とドライブに残し、控えを読み込むとまた出る）
  const leads = useMemo(
    () => allLeads.filter((l) => !isArchivedLead(l, shared.settings.exhibitions)),
    [allLeads, shared.settings.exhibitions],
  )
  const auth = useGoogleAuth()
  const sync = useSync(auth.account !== null && !auth.needsReauth, unsyncedCount, shared.dirty, reload, shared.refresh, lang, auth.requireReauth)

  // 認定のアカウントでログインしている時は、広告を出さない。ログインの復元を待つ間に広告を読み込まないよう、
  // 前回ログインしたアカウントで先に判定する（確かめ終わるまでは出さない）
  const [startEmail] = useState(cachedAccountEmail)
  const email = auth.account?.email ?? (auth.account ? null : startEmail)
  const [adFree, setAdFree] = useState<{ email: string | null; free: boolean } | null>(null)
  useEffect(() => {
    let cancelled = false
    isAdFreeAccount(email).then(
      (free) => !cancelled && setAdFree({ email, free }),
      () => !cancelled && setAdFree({ email, free: false }),
    )
    return () => {
      cancelled = true
    }
  }, [email])
  const adFreeChecked = adFree !== null && adFree.email === email
  const adsOff = useAdsOff()
  /** 広告のスクリプトを、この画面に残しておいてはいけないか（AI のキーがある・認定のアカウント） */
  const mustRemoveAds = shared.settings.aiKey !== '' || adsOff || (adFreeChecked && adFree.free)
  // 広告を読み込んだ後で、認定のアカウントにログインした時・ほかの端末で設定した AI のキーが同期で届いた時は、
  // 画面を読み込み直して広告を外す（入力や読み取りの途中なら、終わってから）
  useEffect(() => {
    if (mustRemoveAds && adScriptLoaded()) requestApply(() => location.reload())
  }, [mustRemoveAds])
  const noAds = mustRemoveAds || !adFreeChecked

  // ログインしていて電波のある時に、名刺の読み取りの部品を先にダウンロードしておく（会場で最初の1枚からすぐ読めるように）。
  // 保存済みなら取りに行かない。データ節約モードの時はしない（最初に読み取る時に取りに行く）
  const loggedIn = auth.account !== null
  useEffect(() => {
    if (!loggedIn) return
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true
    if (saveData) return
    let timer: number | undefined
    const start = () => {
      if (!navigator.onLine) return
      clearTimeout(timer)
      // ログイン直後の同期を先に済ませる
      timer = window.setTimeout(() => void import('./scan/paddleOcr.ts').then((m) => m.prefetchPaddle()), 8000)
    }
    start()
    window.addEventListener('online', start)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('online', start)
    }
  }, [loggedIn])

  const lists = useMemo(
    () => ({
      importance: shared.importance,
      customerTypes: shared.customerTypes,
      interests: shared.interests,
      nextActions: shared.nextActions,
      members: shared.members,
    }),
    [shared.importance, shared.customerTypes, shared.interests, shared.nextActions, shared.members],
  )
  // 一覧の画面は、切り替えても検索の状態が消えないよう隠して残している。一度開くまでは名刺の写真を読み込まない
  // （アプリを開いただけで、ドライブから全員分の写真を取りに行かないように）
  const [listOpened, setListOpened] = useState(tab === 'list')
  if (tab === 'list' && !listOpened) setListOpened(true)

  const changeMember = (name: string) => {
    saveMember(name)
    setMember(name)
  }

  const goTab = (next: Tab) => {
    if (next === tab) return
    // 設定の画面から離れる時、保存していない変更があれば「変更を保存しますか？」を出す
    if (tab === 'settings' && hasUnsavedChanges()) {
      setPendingTab(next)
      return
    }
    setTab(next)
    window.scrollTo(0, 0)
  }

  const leaveSettings = () => {
    if (pendingTab) setTab(pendingTab)
    setPendingTab(null)
    window.scrollTo(0, 0)
  }

  return (
    <main className="app">
      <Header
        auth={auth}
        sync={sync}
        unsyncedCount={unsyncedCount}
      />

      {/* ログインしてから、ドライブのデータを取り込み終えるまで。画面のデータが更新の途中だと分かるようにする */}
      {(auth.connecting || sync.loading) && (
        <p className="banner banner-info loading-banner" role="status" aria-live="polite">
          <span className="hourglass" aria-hidden="true">
            ⏳
          </span>
          {t(auth.connecting ? 'sync.loggingIn' : 'sync.loadingData')}
        </p>
      )}

      {/* 電波がない場所でも登録できることを伝える。ネットにつながると自動で同期する */}
      {!online && (
        <p className="banner banner-info" role="status">
          📴 {t('offline.banner')}
        </p>
      )}

      {/* ログインしていない間に登録したリードは、この端末の中にしか無い。ブラウザがデータを消すと失われるので知らせる */}
      {auth.account === null && unsyncedCount > 0 && (
        <p className="banner banner-warning" role="alert">
          ⚠ {t('sync.notSavedToDrive', { n: unsyncedCount })}
        </p>
      )}

      {/* 共有アカウントの端末の上限（MAX_DEVICES 台）に達していて、この端末は同期できない */}
      {sync.status === 'limit' && (
        <p className="banner banner-warning" role="alert">
          ⚠ {t('sync.deviceLimit', { max: MAX_DEVICES, n: unsyncedCount })}
        </p>
      )}

      {/* 撮影・記録と一覧は、切り替えても入力途中の内容や検索の状態が消えないよう、隠すだけにして残す */}
      <div className={tab === 'capture' ? 'tab-panel' : 'tab-panel tab-hidden'}>
        {!member && (
          <MemberPrompt
            members={shared.members}
            onPick={changeMember}
            onCreate={(name) => {
              // 一覧に無い名前は、登録者一覧にも加える（ほかの端末や担当者の入力欄でも選べるように）
              shared.categories.add('members', name)
              changeMember(name)
            }}
          />
        )}
        <CaptureCard
          lists={lists}
          member={member}
          leads={leads}
          exhibition={shared.current}
          memberReady={member !== ''}
          onSave={add}
          aiKey={shared.settings.aiKey}
        />
      </div>

      <div className={tab === 'list' ? 'tab-panel' : 'tab-panel tab-hidden'}>
        <LeadList
          leads={leads}
          exhibition={shared.current}
          allImportance={shared.settings.importance}
          allCustomerTypes={shared.settings.customerTypes}
          allInterests={shared.settings.interests}
          allNextActions={shared.settings.nextActions}
          lists={lists}
          member={member}
          trash={trash}
          allExhibitions={shared.settings.exhibitions}
          exhibitions={shared.exhibitions}
          onUpdate={update}
          onTrash={moveToTrash}
          onRestore={restore}
          onPurge={purge}
          onMove={moveTo}
          aiKey={shared.settings.aiKey}
          showPhotos={listOpened}
        />
      </div>

      {tab === 'dashboard' && (
        <div className="tab-panel">
          <StatusCard
            leads={leads}
            exhibition={shared.current}
            importance={shared.importance}
            onOpenSettings={() => goTab('settings')}
          />
        </div>
      )}

      {tab === 'settings' && (
        <div className="settings-grid">
          <Suspense fallback={<div className="chart-loading" aria-busy="true" />}>
            <SettingsPage
              shared={shared}
              member={member}
              onMember={changeMember}
              leads={leads}
              loggedIn={auth.account !== null}
              onExhibitionOpened={() => setTab('dashboard')}
              onImported={reload}
              onRenameMember={renameMember}
            />
          </Suspense>
        </div>
      )}

      {pendingTab && (
        <SaveChangesModal
          onSave={() => {
            if (saveAllChanges()) leaveSettings()
            else setPendingTab(null)
          }}
          onDiscard={leaveSettings}
          onCancel={() => setPendingTab(null)}
        />
      )}
      <BottomDock tab={tab} onTab={goTab} noAds={noAds} />
      <div data-appver />
    </main>
  )
}
