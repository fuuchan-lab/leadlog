import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// 版番号はビルドした日時（日本時間）。版番号・クレジットの表示と、新しい版への切り替えは public/appver.js
const appVersion = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 16).replace(/-/g, '.').replace('T', '.').replace(':', '')
const appver = {
  name: 'appver',
  transformIndexHtml: () => [
    { tag: 'script', attrs: { src: './appver.js', 'data-version': appVersion, 'data-update': 'off', defer: true }, injectTo: 'head' as const },
  ],
}

// https://vite.dev/config/
export default defineConfig({
  base: './',
  // 文字の読み取りの Worker は、部品（ONNX Runtime）を使う時に読み込むので、分割できる形式にする
  worker: { format: 'es' },
  plugins: [
    appver,
    react(),
    VitePWA({
      // 新しい版への切り替えは、入力の途中を避けて自分で行う（src/update.ts）
      registerType: 'prompt',
      includeAssets: ['favicon.ico', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png'],
      manifest: {
        name: 'リードログ',
        short_name: 'リードログ',
        description: '展示会で交換した名刺・バッジを読み取り、リードとして記録・共有します',
        lang: 'ja',
        id: './',
        display: 'standalone',
        orientation: 'portrait',
        categories: ['business', 'productivity'],
        start_url: './',
        scope: './',
        background_color: '#0b2a6b',
        theme_color: '#0b2a6b',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          // Android が丸や角丸に切り抜いても絵柄が欠けないよう、全面の背景で絵柄を中央に寄せた専用のアイコン
          { src: 'icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        // OCR の wasm・モデルは大きいので、最初にまとめて保存する一覧には入れない（下の runtimeCaching で、使う時に保存する）
        globIgnores: ['**/*.wasm', '**/*.onnx', 'ocr/**'],
        // help.html・privacy.html は SPA ではない単独のページ。指定しないと、オフライン対応の仕組みが
        // これらへの移動もすべてアプリ本体（index.html）に差し替えてしまい、ヘルプが開けなくなる。
        // 照合はパス＋クエリ（?lang=ja など）に対して行われるので、クエリ付きも除外する
        // help.html は ?lang=ja / ?lang=en を付けて開く。端末に保存したページは「help.html」の名前で
        // 登録されるので、lang を無視して照合しないと、オフラインの時にヘルプが開けない
        ignoreURLParametersMatching: [/^utm_/, /^fbclid$/, /^lang$/],
        navigateFallbackDenylist: [/\/help\.html(\?.*)?$/, /\/privacy\.html(\?.*)?$/, /\/\.well-known\//],
        // OCR の部品（tesseract.js の worker・wasm・言語データ）は CDN から読み込む。
        // 一度読み込んだら端末に保存し、電波のない展示会場でも読み取れるようにする
        runtimeCaching: [
          {
            // 端末の中の OCR（PaddleOCR）のモデル（ocr/ フォルダー）と、それを動かす ONNX Runtime の wasm。
            // どちらもこのサイトから配る。大きいので、初めて使う時（または「OCRの準備」）に読み込んで端末に保存する
            urlPattern: ({ url, sameOrigin }) =>
              sameOrigin && (/\/ocr\/[^/]+\.(?:onnx|txt)$/.test(url.pathname) || /\/assets\/ort-wasm[^/]*\.wasm$/.test(url.pathname)),
            handler: 'CacheFirst',
            options: {
              cacheName: 'paddle-ocr',
              expiration: { maxEntries: 8, maxAgeSeconds: 365 * 24 * 60 * 60 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:tesseract\.js|tesseract\.js-core|@tesseract\.js-data)/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'ocr-assets',
              expiration: { maxEntries: 40, maxAgeSeconds: 365 * 24 * 60 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
})
