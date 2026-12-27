import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { I18nProvider } from './i18n/I18nProvider.tsx'
import { detectLang, loadEn } from './i18n/context.ts'
import { applyTheme, loadTheme } from './theme.ts'
import { startUpdates } from './update.ts'

applyTheme(loadTheme())

/**
 * この端末に保存したリード・名刺画像を、ブラウザが容量不足などで自動で消さないよう頼む
 * （認められるかはブラウザ次第。ホーム画面に追加したアプリやよく使うサイトは認められやすい）
 */
if (navigator.storage?.persist) {
  void navigator.storage.persisted().then((done) => done || navigator.storage.persist()).catch(() => {})
}

startUpdates()

const render = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider>
        <App />
      </I18nProvider>
    </StrictMode>,
  )

// 英語で使う端末は、英語の文言を読み込んでから画面を出す（日本語が一瞬出ないように）。
// 読み込めない時は、日本語で出す
if (detectLang() === 'en') loadEn().then(render, render)
else render()
