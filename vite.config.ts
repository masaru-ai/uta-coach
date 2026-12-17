import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // GitHub Pages のサブパス配信でも資材が読めるよう相対パスにする
  base: './',
  plugins: [react()],
  server: {
    host: true,
    port: 5175,
    strictPort: true,
    // cloudflared などのトンネル経由でスマホから開けるように許可
    allowedHosts: ['.trycloudflare.com'],
  },
})
