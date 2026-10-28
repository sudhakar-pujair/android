import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:5001', changeOrigin: true },
      '/stream': { target: 'http://127.0.0.1:5001', changeOrigin: true },
      '/login': { target: 'http://127.0.0.1:5001', changeOrigin: true },
      '/logout': { target: 'http://127.0.0.1:5001', changeOrigin: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
