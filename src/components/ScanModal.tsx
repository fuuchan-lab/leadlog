import { useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n/useI18n.ts'
import { defaultQuad, type Quad, type RGBAImage } from '../scan/document.ts'
import { previewUrl } from '../scan/scanImage.ts'

interface Props {
  image: RGBAImage
  initialQuad: Quad
  /** 自動で輪郭を見つけられたか（見つからなければ案内を出す） */
  found: boolean
  onApply: (quad: Quad, rotation: number) => void
  onClose: () => void
  /** 撮り直す（写真がぶれた・名刺が写りきっていない時） */
  onRetake: () => void
}

/**
 * 枠を描く範囲を、写真より外に広げる割合（写真の幅・高さに対して）。四隅の丸が写真の端にあっても、
 * 丸の全体が見え、指で押せるようにする。index.css の .scan-overlay と同じ値にすること
 */
const PAD = 0.08
/** 指で押せる範囲の大きさ（見えている丸の何倍か） */
const HIT = 2.2

/** 撮った写真の上で、名刺・バッジの四隅を合わせる。四隅の丸はドラッグで動かせる */
export function ScanModal({ image, initialQuad, found, onApply, onClose, onRetake }: Props) {
  const { t } = useI18n()
  const [quad, setQuad] = useState<Quad>(initialQuad)
  const [rotation, setRotation] = useState(0)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragging = useRef<number | null>(null)
  const src = useMemo(() => previewUrl(image), [image])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  /** ドラッグを始めた時の、指の位置と角の位置の差。角が指の下に飛ばないようにする（指で角が隠れない） */
  const grab = useRef({ x: 0, y: 0 })

  /** 画面上の位置を、写真の座標にする（枠は写真より PAD だけ外に広げてある） */
  const toImage = (e: React.PointerEvent) => {
    const rect = svgRef.current!.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * image.width * (1 + 2 * PAD) - image.width * PAD,
      y: ((e.clientY - rect.top) / rect.height) * image.height * (1 + 2 * PAD) - image.height * PAD,
    }
  }

  const onMove = (e: React.PointerEvent) => {
    const i = dragging.current
    if (i === null) return
    const at = toImage(e)
    const p = {
      x: Math.min(image.width, Math.max(0, at.x + grab.current.x)),
      y: Math.min(image.height, Math.max(0, at.y + grab.current.y)),
    }
    setQuad((q) => q.map((pt, k) => (k === i ? p : pt)) as Quad)
  }

  // 丸の大きさは、画面上で見やすい大きさ（画像の大きさに合わせる）
  const r = Math.max(image.width, image.height) * 0.04
  const path = quad.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ') + ' Z'

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card scan-card" role="dialog" aria-modal="true" aria-labelledby="scan-title" onClick={(e) => e.stopPropagation()}>
        {/* 見出しと説明の間はつめる */}
        <div className="scan-head">
          <div className="row">
            <h2 id="scan-title">{t('scan.title')}</h2>
            <button className="link" onClick={onClose} aria-label={t('common.close')}>
              ✕
            </button>
          </div>
          <p className="muted small">{t('scan.help')}</p>
        </div>
        {!found && <p className="banner banner-caution">{t('scan.notFound')}</p>}
        <div className="scan-stage">
          <img src={src} alt="" className="scan-image" />
          <svg
            ref={svgRef}
            className="scan-overlay"
            viewBox={`${-image.width * PAD} ${-image.height * PAD} ${image.width * (1 + 2 * PAD)} ${image.height * (1 + 2 * PAD)}`}
            preserveAspectRatio="none"
            onPointerMove={onMove}
            onPointerUp={() => (dragging.current = null)}
            onPointerCancel={() => (dragging.current = null)}
          >
            <path d={`M0,0 H${image.width} V${image.height} H0 Z ${path}`} className="scan-shade" fillRule="evenodd" />
            <path d={path} className="scan-outline" style={{ strokeWidth: r * 0.25 }} />
            {quad.map((p, i) => (
              <circle key={i} cx={p.x} cy={p.y} r={r} className="scan-handle" style={{ strokeWidth: r * 0.2 }} />
            ))}
            {/* 指で押す範囲は、見えている丸より大きくする（小さい丸は指でつかみにくい） */}
            {quad.map((p, i) => (
              <circle
                key={i}
                cx={p.x}
                cy={p.y}
                r={r * HIT}
                className="scan-hit"
                onPointerDown={(e) => {
                  const at = toImage(e)
                  grab.current = { x: p.x - at.x, y: p.y - at.y }
                  dragging.current = i
                  svgRef.current?.setPointerCapture(e.pointerId)
                }}
              />
            ))}
          </svg>
        </div>
        {/* 写真のすぐ下に、左「再撮影」（写真が悪い時）・右「この範囲で読み取る」を横並びで */}
        <div className="scan-main-actions">
          <button className="secondary" onClick={onRetake}>
            {t('scan.retake')}
          </button>
          <button className="primary" onClick={() => onApply(quad, rotation)}>
            {t('scan.apply')}
          </button>
        </div>
        <div className="scan-tools">
          <button className="secondary" onClick={() => setRotation((v) => (v + 1) % 4)}>
            {t('scan.rotate')}
            {rotation > 0 && ` ${rotation * 90}°`}
          </button>
          <button className="secondary" onClick={() => setQuad(defaultQuad(image.width, image.height, 0))}>
            {t('scan.reset')}
          </button>
        </div>
      </div>
    </div>
  )
}
