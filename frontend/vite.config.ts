/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Keep the renderer and lazy-loaded pages on the same React module instance.
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:5001',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:5001',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/setupTests.ts'],
    globals: true,
    // The suite runs many jsdom files in parallel; a heavy page (staff, menu
    // catalog, printers) can take well over the 5s default purely from CPU
    // contention, which failed tests that pass on their own.
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
