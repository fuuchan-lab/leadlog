import { useCallback, useMemo, useState } from 'react'
import { newExhibition, resolveCurrent, visibleExhibitions, type Exhibition } from '../exhibitions.ts'
import { useI18n } from '../i18n/useI18n.ts'
import {
  addCategory,
  isSettingsDirty,
  loadSettings,
  mergeSettings,
  moveCategory,
  removeCategory,
  renameOrMergeCategory,
  sameSettings,
  saveSettings,
  setSettingsDirty,
  uniqueByLabel,
  updateCategory,
  visibleCategories,
  type CategoryKind,
  type CategoryResult,
  type SharedSettings,
} from '../settings.ts'

/** この端末で開いている展示会の ID（端末ごと。1台で過去の展示会を見ても、ほかの端末は変わらない） */
const CURRENT_KEY = 'leadlog-current-exhibition'

function loadCurrentId(): string | null {
  try {
    return localStorage.getItem(CURRENT_KEY)
  } catch {
    return null
  }
}

function saveCurrentId(id: string) {
  try {
    localStorage.setItem(CURRENT_KEY, id)
  } catch {
    // 保存できなくても、その回の表示は切り替わる
  }
}

/** 開いている展示会の記録を消す（別の Google アカウントに切り替えた時） */
export function clearCurrentExhibition() {
  localStorage.removeItem(CURRENT_KEY)
}

/** 変えた時の更新時刻。端末の時計が遅れていても、前の版より必ず新しくする（同期で元に戻らないように） */
const laterThan = (previous = 0) => Math.max(Date.now(), previous + 1)

/** 展示会で編集できる項目 */
export type ExhibitionFields = Pick<Exhibition, 'name' | 'location' | 'startDate' | 'endDate' | 'startHour' | 'endHour' | 'logoId'>

/** 全員共通の設定（展示会・重要度・顧客の種類など）。変更は同期でドライブの settings.json に反映される */
export function useSharedSettings() {
  const { lang } = useI18n()
  const [settings, setSettings] = useState<SharedSettings>(() => loadSettings(lang))
  const [dirty, setDirty] = useState(isSettingsDirty)

  /**
   * 変えた設定を保存する。画面が持っている設定は、同期で取り込んだ分より古いことがある
   * （同期の途中・削除の控えを書き出している間など）ので、端末に保存されている最新の設定と合わせてから保存する。
   * 変えた所は更新時刻が新しいので、合わせても変えた内容が採用される
   */
  const persist = useCallback(
    (next: SharedSettings) => {
      const merged = mergeSettings(loadSettings(lang), next)
      setSettings(merged)
      saveSettings(merged)
      setSettingsDirty(true)
      setDirty(true)
    },
    [lang],
  )

  /** 変更の土台にする設定。同期で保存されたばかりで、まだ画面に出ていない分も含める */
  const latest = useCallback(() => mergeSettings(loadSettings(lang), settings), [lang, settings])

  /** 同期で保存内容が変わった後に、画面の表示を保存内容に合わせ直す */
  const refresh = useCallback(() => {
    // 変わっていなければ前のまま（同期のたびに、全部の画面を作り直さないように）
    setSettings((prev) => {
      const next = loadSettings(lang)
      return sameSettings(prev, next) ? prev : next
    })
    setDirty(isSettingsDirty())
  }, [lang])

  const [selectedId, setSelectedId] = useState<string | null>(loadCurrentId)
  const exhibitions = useMemo(() => visibleExhibitions(settings.exhibitions), [settings.exhibitions])
  /** 開いている展示会（まだ1つも無ければ null） */
  const current = useMemo(() => resolveCurrent(settings.exhibitions, selectedId), [settings.exhibitions, selectedId])

  const openExhibition = useCallback((id: string) => {
    setSelectedId(id)
    saveCurrentId(id)
  }, [])

  /** 新しい展示会を作って開く */
  const createExhibition = useCallback(
    (fields: ExhibitionFields) => {
      const settings = latest()
      const ex: Exhibition = { ...newExhibition(crypto.randomUUID()), ...fields }
      persist({ ...settings, exhibitions: [...settings.exhibitions, ex] })
      openExhibition(ex.id)
      return ex
    },
    [latest, persist, openExhibition],
  )

  const updateExhibition = useCallback(
    (id: string, fields: Partial<ExhibitionFields> & { deleted?: boolean; archived?: boolean }) => {
      const settings = latest()
      persist({
        ...settings,
        exhibitions: settings.exhibitions.map((e) => (e.id === id ? { ...e, ...fields, updatedAt: laterThan(e.updatedAt) } : e)),
      })
    },
    [latest, persist],
  )

  /** 展示会を削除する。控えをドライブに書き出した後に呼ぶ（この展示会のリードも表示しなくなる） */
  const removeExhibition = useCallback((id: string) => updateExhibition(id, { deleted: true, archived: true }), [updateExhibition])

  /**
   * 控えから読み込んだ展示会を戻す。削除済みなら削除を取り消し、無ければ（別の Google アカウントで書き出した控えなど）追加する
   */
  const restoreExhibition = useCallback(
    (ex: Exhibition) => {
      const settings = latest()
      const found = settings.exhibitions.find((e) => e.id === ex.id)
      if (found && !found.deleted) return
      const restored: Exhibition = { ...(found ?? ex), deleted: undefined, archived: undefined, updatedAt: laterThan(found?.updatedAt) }
      persist({
        ...settings,
        exhibitions: found ? settings.exhibitions.map((e) => (e.id === ex.id ? restored : e)) : [...settings.exhibitions, restored],
      })
    },
    [latest, persist],
  )

  /** 重要度・顧客の種類のリストを変える。失敗（空欄・重複）なら理由を返す */
  const changeList = useCallback(
    (kind: CategoryKind, op: (list: SharedSettings[CategoryKind]) => CategoryResult | SharedSettings[CategoryKind]) => {
      const settings = latest()
      const result = op(settings[kind])
      const list = Array.isArray(result) ? result : result.ok ? result.list : null
      if (!list) return (result as { reason: 'empty' | 'duplicate' }).reason
      if (list !== settings[kind]) persist({ ...settings, [kind]: list, [`${kind}UpdatedAt`]: laterThan(settings[`${kind}UpdatedAt`]) })
      return null
    },
    [latest, persist],
  )

  const categories = useMemo(
    () => ({
      add: (kind: CategoryKind, label: string) => changeList(kind, (l) => addCategory(l, label, crypto.randomUUID())),
      update: (kind: CategoryKind, id: string, label: string, color: string) =>
        changeList(kind, (l) => updateCategory(l, id, label, color)),
      remove: (kind: CategoryKind, id: string) => changeList(kind, (l) => removeCategory(l, id)),
      move: (kind: CategoryKind, id: string, direction: -1 | 1) => changeList(kind, (l) => moveCategory(l, id, direction)),
      /** 登録者の名前を変える。新しい名前がすでに一覧にあれば、その項目に統合する（一覧には1つだけ残る） */
      renameMember: (id: string, label: string, color: string) => {
        const settings = latest()
        const result = renameOrMergeCategory(settings.members, id, label, color)
        if (result.ok) persist({ ...settings, members: result.list, membersUpdatedAt: laterThan(settings.membersUpdatedAt) })
        return result
      },
    }),
    [changeList, latest, persist],
  )

  /** AI で読み取るための API キーを変える（空にすると AI を使わない） */
  const setAiKey = useCallback(
    (key: string) => {
      const settings = latest()
      persist({ ...settings, aiKey: key.trim(), aiKeyUpdatedAt: laterThan(settings.aiKeyUpdatedAt) })
    },
    [latest, persist],
  )

  const importance = useMemo(() => visibleCategories(settings.importance), [settings.importance])
  const customerTypes = useMemo(() => visibleCategories(settings.customerTypes), [settings.customerTypes])
  const interests = useMemo(() => visibleCategories(settings.interests), [settings.interests])
  const nextActions = useMemo(() => visibleCategories(settings.nextActions), [settings.nextActions])
  // 同じ名前が2つ以上並ばないよう、表示は重複を1つにまとめる
  const members = useMemo(() => uniqueByLabel(visibleCategories(settings.members)), [settings.members])

  return {
    settings,
    importance,
    customerTypes,
    interests,
    nextActions,
    members,
    dirty,
    refresh,
    categories,
    exhibitions,
    current,
    openExhibition,
    createExhibition,
    updateExhibition,
    removeExhibition,
    restoreExhibition,
    setAiKey,
  }
}

export type SharedSettingsState = ReturnType<typeof useSharedSettings>
