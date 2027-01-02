import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { deletePhoto, deletePhotos, getAllLeads, modifyLeads, putLead, putLeads, putPhoto } from '../db.ts'
import { currentAuthor } from '../device.ts'
import { renameMemberInLead } from '../leadRename.ts'
import { erasePurged } from '../syncMerge.ts'
import type { Lead, LeadFields } from '../types.ts'

/** ごみ箱に置いておく日数（過ぎると完全に削除する） */
export const TRASH_DAYS = 30

/** リードの移し先の展示会（未分類なら id も name も ''） */
export interface ExhibitionRef {
  id: string
  name: string
}

export interface NewLeadExtras {
  /** 補正した名刺・バッジの画像（手入力なら無し） */
  photo: Blob | null
  ocrText: string
  exhibitionId: string
  exhibition: string
}

/** 編集で撮り直した名刺・バッジの画像 */
export interface PhotoReplacement {
  blob: Blob
  ocrText: string
}

/** この端末に保存しているリード。追加・編集・削除すると、同期でドライブにも反映される */
export function useLeads() {
  /** 削除済みを含む全部 */
  const [all, setAll] = useState<Lead[]>([])

  /** この端末で保存した回数。読み直している間に保存されたら、読み直した内容は古いので、もう一度読む */
  const localChanges = useRef(0)

  const reload = useCallback(async () => {
    for (;;) {
      const before = localChanges.current
      const next = await getAllLeads()
      if (before !== localChanges.current) continue
      setAll(next)
      return
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload()
  }, [reload])

  /**
   * 保存したリードを、画面の一覧にも反映する。保存のたびに全部を読み直すと、件数が多い時に重く、
   * 変わっていないリードまで作り直されて集計などが全部やり直しになるため、変わったものだけ差し替える。
   * 新しいリード（一覧に無いもの）は先頭に入れる（一覧は登録の新しい順）
   */
  const applyLocal = useCallback((changed: Lead[]) => {
    localChanges.current++
    setAll((prev) => {
      const byId = new Map(changed.map((l) => [l.id, l]))
      const next = prev.map((l) => {
        const c = byId.get(l.id)
        if (c) byId.delete(l.id)
        return c ?? l
      })
      return byId.size > 0 ? [...byId.values(), ...next] : next
    })
  }, [])

  /** 表示するリード（削除済み・ごみ箱を除く、登録の新しい順） */
  const leads = useMemo(() => all.filter((l) => !l.deleted && !l.trashedAt), [all])
  /** ごみ箱のリード（ごみ箱に入れた新しい順） */
  const trash = useMemo(
    () => all.filter((l) => !l.deleted && l.trashedAt).sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0)),
    [all],
  )
  const unsyncedCount = useMemo(() => all.filter((l) => !l.synced).length, [all])

  const add = useCallback(
    async (fields: LeadFields, extras: NewLeadExtras): Promise<Lead> => {
      const now = Date.now()
      const author = currentAuthor()
      let photoId: string | null = null
      if (extras.photo) {
        photoId = crypto.randomUUID()
        await putPhoto({ id: photoId, blob: extras.photo, synced: false })
      }
      const lead: Lead = {
        ...trimFields(fields),
        // 来場日時と担当者は自動（保存した時刻と、この端末の登録者名）。あとで編集で直せる
        metAt: fields.metAt || now,
        staff: fields.staff.trim() || author.member,
        id: crypto.randomUUID(),
        photoId,
        ocrText: extras.ocrText,
        exhibitionId: extras.exhibitionId,
        exhibition: extras.exhibition,
        createdAt: now,
        createdBy: author,
        updatedAt: now,
        updatedBy: author,
        synced: false,
      }
      await putLead(lead)
      applyLocal([lead])
      return lead
    },
    [applyLocal],
  )

  /**
   * 内容を直す。target を渡すと、そのリードを別の展示会（未分類なら id が ''）に移す。
   * photo を渡すと、名刺・バッジの画像を撮り直したものに差し替える
   */
  const update = useCallback(
    async (lead: Lead, fields: LeadFields, target?: ExhibitionRef, photo?: PhotoReplacement) => {
      let photoPatch: Partial<Lead> = {}
      if (photo) {
        // 画像は新しい ID で保存する（同期で新しい画像として上がり、他の端末も新しい画像を取りにいく）
        const photoId = crypto.randomUUID()
        await putPhoto({ id: photoId, blob: photo.blob, synced: false })
        photoPatch = { photoId, ocrText: photo.ocrText }
      }
      const edited = changedFields(lead, trimFields(fields))
      const saved = await modifyLeads([lead], (l) => ({
        ...l,
        ...edited,
        ...(target ? { exhibitionId: target.id, exhibition: target.name } : {}),
        ...photoPatch,
        ...(photo && l.photoId ? { oldPhotoIds: [...(l.oldPhotoIds ?? []), l.photoId] } : {}),
        updatedAt: laterThan(l),
        updatedBy: currentAuthor(),
        synced: false,
      }))
      applyLocal(saved)
      // 前の画像は、この端末からは消す（新しい画像を保存し終えてから）。ドライブの画像は、まだ同期していない端末が表示に使うので残す
      if (photo && lead.photoId) await deletePhoto(lead.photoId)
    },
    [applyLocal],
  )

  /** 複数のリードの項目をまとめて変える（同期で他の端末にも伝わる） */
  const patchMany = useCallback(
    async (list: Lead[], patch: (l: Lead) => Lead, stamp: (l: Lead) => number = laterThan) => {
      const author = currentAuthor()
      applyLocal(await modifyLeads(list, (l) => ({ ...patch(l), updatedAt: stamp(l), updatedBy: author, synced: false })))
    },
    [applyLocal],
  )

  /** ごみ箱に入れる（一覧・集計・Excel から外れる。ごみ箱から元に戻せる） */
  const moveToTrash = useCallback(
    (list: Lead[]) => patchMany(list, (l) => ({ ...l, trashedAt: Date.now() })),
    [patchMany],
  )

  /** ごみ箱から元に戻す */
  const restore = useCallback(
    (list: Lead[]) =>
      patchMany(list, (l) => {
        const { trashedAt: _trashedAt, ...rest } = l
        return rest
      }),
    [patchMany],
  )

  /** 完全に削除する。中身と画像を消し、削除の印だけを残す（同期で他の端末に伝えるため） */
  const purge = useCallback(
    async (list: Lead[]) => {
      await deletePhotos(list.flatMap((l) => (l.photoId ? [l.photoId] : [])))
      await patchMany(list, (l) => erasePurged({ ...l, deleted: true }))
    },
    [patchMany],
  )

  /** 別の展示会（未分類なら id が ''）にまとめて移す */
  const moveTo = useCallback(
    (list: Lead[], target: ExhibitionRef) =>
      patchMany(list, (l) => ({ ...l, exhibitionId: target.id, exhibition: target.name })),
    [patchMany],
  )

  /**
   * 登録者の名前を変えた時に、過去のリード（ごみ箱のものも）の担当者・登録者の名前を新しい名前に置き換える。
   * 変えたリードは他の端末にも伝わる。変えた件数を返す
   */
  const renameMember = useCallback(
    async (from: string, to: string): Promise<number> => {
      const now = Date.now()
      const changed = (await getAllLeads()).flatMap((lead) => {
        const next = lead.deleted ? null : renameMemberInLead(lead, from, to, now)
        // この端末のファイルで送るよう、最後に変えたのはこの端末にする（ほかの端末が登録したリードでも）
        return next ? [{ ...next, updatedBy: currentAuthor() }] : []
      })
      await putLeads(changed)
      applyLocal(changed)
      return changed.length
    },
    [applyLocal],
  )

  // ごみ箱に入れてから一定の日数がたったリードは、完全に削除する。
  // しばらく開いていなかった端末では、ほかの端末で「元に戻す」をしたことをまだ知らないかもしれない。
  // 更新時刻を「ごみ箱に入れた直後」にしておき、ほかの端末で後から戻した・直した内容の方が勝つようにする
  useEffect(() => {
    const isExpired = (l: Lead) => l.trashedAt !== undefined && !l.deleted && Date.now() - l.trashedAt > TRASH_DAYS * 86_400_000
    const expired = trash.filter(isExpired)
    if (expired.length === 0) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void patchMany(
      expired,
      (l) => (isExpired(l) ? erasePurged({ ...l, deleted: true }) : l),
      (l) => (isExpired(l) ? l.updatedAt + 1 : l.updatedAt),
    )
      .then(() => deletePhotos(expired.flatMap((l) => (l.photoId ? [l.photoId] : []))))
      .catch((e: unknown) => console.error('[trash-expire]', e))
  }, [trash, patchMany])

  return { leads, trash, unsyncedCount, reload, add, update, moveToTrash, restore, purge, moveTo, renameMember }
}

/**
 * 直した時の更新時刻。端末の時計が遅れていても、直す前の版より必ず新しくする
 * （そうしないと、時計の進んだ端末で保存したリードへの編集が、同期で元に戻ってしまう）
 */
const laterThan = (l: Lead) => Math.max(Date.now(), l.updatedAt + 1)

/** 編集で実際に変えた項目だけを取り出す（変えていない項目は、ほかの端末の新しい内容を残す） */
function changedFields(before: Lead, after: LeadFields): Partial<LeadFields> {
  return Object.fromEntries(
    Object.entries(after).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key as keyof LeadFields])),
  )
}

function trimFields(f: LeadFields): LeadFields {
  return {
    name: f.name.trim(),
    company: f.company.trim(),
    department: f.department.trim(),
    title: f.title.trim(),
    prefecture: f.prefecture.trim(),
    city: f.city.trim(),
    phone: f.phone.trim(),
    email: f.email.trim().toLowerCase(),
    importance: f.importance,
    customerType: f.customerType,
    interests: [...f.interests],
    note: f.note.trim(),
    nextSteps: f.nextSteps.map((s) => ({ action: s.action, who: s.who.trim(), when: s.when })),
    metAt: f.metAt,
    staff: f.staff.trim(),
  }
}
