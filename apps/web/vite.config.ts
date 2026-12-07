/**
 * Vite + Tailwind v4 + PWA 构建配置。
 * - 本地开发阶段通过 /api 代理直连本机服务端 http://127.0.0.1:3100，免跨端口联调成本；
 * - 通过 vite-plugin-pwa 生成 manifest.webmanifest 与 Service Worker，支持手机添加到主屏幕睡前快速批复。
 */
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'DevBrain — 个人工程资产外置大脑',
        short_name: 'DevBrain',
        description: '每日审阅 Coding Agent 蒸馏简报并持续编译个人 LLM-Wiki',
        theme_color: '#059669',
        background_color: '#f8fafc',
        display: 'standalone',
        start_url: '/',
        icons: [
          {
            src: '/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3100',
        changeOrigin: true,
      },
    },
  },
});
