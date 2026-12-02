import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { licenseAssets } from './scripts/license-assets.mjs';

/** 独立构建只发布组件示例与官方对照，不打包桌面入口、preload 或后端。 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  publicDir: fileURLToPath(new URL('../desktop/renderer/public', import.meta.url)),
  plugins: [react(), tailwindcss(), licenseAssets()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        reference: fileURLToPath(new URL('./ui-reference.html', import.meta.url)),
      },
    },
  },
});
