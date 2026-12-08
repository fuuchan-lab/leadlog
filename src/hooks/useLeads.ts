import { useCallback, useEffect, useMemo, useState } from 'react'
import { deletePhoto, deletePhotos, getAllLeads, putLead, putLeads, putPhoto } from '../db.ts'
import { currentAuthor } from '../device.ts'
import { renameMemberInLead } from '../leadRename.ts'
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

  const reload = useCallback(async () => {
    setAll(await getAllLeads())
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
    const byId = new Map(changed.map((l) => [l.id, l]))
    setAll((prev) => {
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
        // 前の画像は、この端末からは消す。ドライブの画像は、まだ同期していない端末が表示に使うので残す
        if (lead.photoId) await deletePhoto(lead.photoId)
        photoPatch = { photoId, ocrText: photo.ocrText }
      }
      const next: Lead = {
        ...lead,
        ...trimFields(fields),
        ...(target ? { exhibitionId: target.id, exhibition: target.name } : {}),
        ...photoPatch,
        updatedAt: Date.now(),
        updatedBy: currentAuthor(),
        synced: false,
      }
      await putLead(next)
      applyLocal([next])
    },
    [applyLocal],
  )

  /** 複数のリードの項目をまとめて変える（同期で他の端末にも伝わる） */
  const patchMany = useCallback(
    async (list: Lead[], patch: (l: Lead) => Lead) => {
      const now = Date.now()
      const author = currentAuthor()
      const changed = list.map((l) => ({ ...patch(l), updatedAt: now, updatedBy: author, synced: false }))
      await putLeads(changed)
      applyLocal(changed)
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

  /** 完全に削除する。記録は削除の印を付けて残し（同期で他の端末に伝えるため）、画像は消す */
  const purge = useCallback(
    async (list: Lead[]) => {
      await deletePhotos(list.flatMap((l) => (l.photoId ? [l.photoId] : [])))
      await patchMany(list, (l) => ({ ...l, deleted: true }))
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

  // ごみ箱に入れてから一定の日数がたったリードは、完全に削除する
  useEffect(() => {
    const expired = trash.filter((l) => Date.now() - (l.trashedAt ?? 0) > TRASH_DAYS * 86_400_000)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (expired.length > 0) void purge(expired)
  }, [trash, purge])

  return { leads, trash, unsyncedCount, reload, add, update, moveToTrash, restore, purge, moveTo, renameMember }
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
