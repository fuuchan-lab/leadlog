import { lazy, Suspense, useMemo } from 'react'
import { LOCALES } from '../i18n/context.ts'
import { useI18n } from '../i18n/useI18n.ts'
import { dayCount, exhibitionDays, type Exhibition } from '../exhibitions.ts'
import type { Category } from '../settings.ts'
import { buildDashboard } from '../stats.ts'
import type { Lead } from '../types.ts'
import { ImportancePie } from './ImportancePie.tsx'
import { LeadPhoto } from './LeadPhoto.tsx'

// 時間帯別のグラフは別ファイルに分け、画面の他の部分を先に表示する
const LeadChart = lazy(() => import('./LeadChart.tsx'))

interface Props {
  leads: Lead[]
  /** この端末で開いている展示会（まだ無ければ null） */
  exhibition: Exhibition | null
  importance: Category[]
  onOpenSettings: () => void
}

/**
 * ダッシュボード。開いている展示会の会期中のリード件数と、
 * 時間帯別の棒グラフ、重要度別・登録者別の件数を表示する。
 */
export function StatusCard({ leads, exhibition, importance, onOpenSettings }: Props) {
  const { t } = useI18n()
  if (!exhibition) {
    return (
      <section className="card">
        <h2>{t('dash.title')}</h2>
        <p className="muted">{t('dash.noExhibition')}</p>
        <button className="primary" onClick={onOpenSettings}>
          {t('dash.openSettings')}
        </button>
      </section>
    )
  }
  return <Dashboard leads={leads} ex={exhibition} importance={importance} />
}

function Dashboard({ leads, ex, importance }: { leads: Lead[]; ex: Exhibition; importance: Category[] }) {
  const { t, lang } = useI18n()
  // 他の端末の登録が同期で増えた時も、日付が変わった時も、集計し直す
  const today = new Date().toDateString()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const d = useMemo(() => buildDashboard(leads, ex), [leads, ex, today])
  const days = exhibitionDays(ex)
  const fmt = (ts: number) => new Date(ts).toLocaleDateString(LOCALES[lang], { month: 'numeric', day: 'numeric', weekday: 'short' })
  // 重要度を選んでいないものと、削除した重要度のもの
  const unrated = d.total - importance.reduce((n, c) => n + (d.byImportance.get(c.id) ?? 0), 0)

  return (
    <section className="card">
      <div className="row dash-head">
        <h2>{ex.name || t('dash.title')}</h2>
        {/* 展示会ロゴ（設定の展示会でアップロードしたもの）を右上に小さく */}
        {ex.logoId && <LeadPhoto key={ex.logoId} id={ex.logoId} className="dash-logo" alt={t('exhibition.logo')} />}
      </div>
      <p className="muted small">
        {ex.location && (
          <>
            📍 {ex.location}
            <br />
          </>
        )}
        {t('dash.period', {
          from: fmt(days[0]),
          to: fmt(days[days.length - 1]),
          days: dayCount(ex),
          start: ex.startHour,
          end: ex.endHour,
        })}
      </p>

      <div className="kpis">
        <div className="kpi">
          <span className="kpi-label">{t('dash.total')}</span>
          <span className="big">
            {d.total}
            <span className="unit"> {t('dash.unit')}</span>
          </span>
        </div>
        <div className="kpi kpi-today">
          <span className="kpi-label">{t('dash.today')}</span>
          <span className="big">
            {d.today}
            <span className="unit"> {t('dash.unit')}</span>
          </span>
        </div>
      </div>

      <h3 className="chart-title">{t('chart.title')}</h3>
      {d.inPeriod === 0 ? (
        <p className="muted">{t('chart.empty')}</p>
      ) : (
        <Suspense fallback={<div className="chart-loading" aria-busy="true" />}>
          <LeadChart dashboard={d} importance={importance} />
        </Suspense>
      )}
      {d.outside > 0 && <p className="muted small">{t('dash.outside', { n: d.outside })}</p>}
      {d.before + d.after > 0 && <p className="muted small">{t('dash.offPeriod', { before: d.before, after: d.after })}</p>}

      {d.total > 0 && (
        <div className="breakdown">
          <div>
            <p className="breakdown-title">{t('dash.byImportance')}</p>
            <ImportancePie
              slices={[
                ...importance.map((c) => ({ id: c.id, label: c.label, color: c.color, count: d.byImportance.get(c.id) ?? 0 })),
                // 未評価（重要度を選んでいない・削除した重要度）は、ある時だけ最後に出す
                ...(unrated > 0 ? [{ id: '', label: t('dash.unrated'), color: '#cbd5e1', count: unrated }] : []),
              ]}
            />
          </div>
          <div>
            <p className="breakdown-title">{t('dash.byMember')}</p>
            <ul className="stat-chips">
              {d.byMember.map((m) => (
                <li key={m.key} title={m.deviceIds.map((id) => `#${id}`).join(' / ')}>
                  👤 {m.member || `#${m.deviceIds[0].slice(0, 4)}`}
                  {m.deviceIds.length > 1 && <span className="muted small"> ({t('dash.devices', { n: m.deviceIds.length })})</span>}{' '}
                  <strong>{m.count}</strong>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  )
}
