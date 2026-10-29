/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:5005', changeOrigin: true },
      '/stream': { target: 'http://127.0.0.1:5005', changeOrigin: true },
      '/login': { target: 'http://127.0.0.1:5005', changeOrigin: true },
      '/logout': { target: 'http://127.0.0.1:5005', changeOrigin: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
  test: {
    environment: 'jsdom',
    environmentOptions: {
      jsdom: { url: 'http://localhost/' },
    },
    globals: true,
    setupFiles: ['./test/setup.js'],
    css: false,
  },
});
