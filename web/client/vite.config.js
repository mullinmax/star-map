import { defineConfig } from 'vite';

export default defineConfig({
  server: { proxy: { '/api': { target: 'http://localhost:8080', ws: true } } },
  build: { target: 'es2022', chunkSizeWarningLimit: 1000 },
});
