import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The SPA is served by `ocmgr serve` from `apps/web/dist`, at the same
 * origin as the API — so requests go to a relative `/v1`, there is no base URL
 * to configure, and no CORS. `vite dev` proxies `/v1` to a local `serve` so the
 * dev server behaves the same way.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  /*
   * Source maps add to the static payload a self-hosted instance serves and
   * caches for a year. Omit them from the shipped bundle; anyone debugging a
   * build runs `vite build --sourcemap`.
   */
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // The API renders /demo without the SPA. Give it a stable stylesheet URL
    // while keeping the same content-hashed fonts as the sign-in screen.
    rolldownOptions: {
      input: {
        index: resolve(import.meta.dirname, 'index.html'),
        demo: resolve(import.meta.dirname, 'src/screens/demo.css'),
      },
      output: {
        assetFileNames: (asset) =>
          asset.names.includes('demo.css') ? 'demo.css' : 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: {
    proxy: {
      '/v1': { target: process.env.OCMGR_API ?? 'http://localhost:3000', changeOrigin: true },
      '/openapi.json': { target: process.env.OCMGR_API ?? 'http://localhost:3000' },
    },
  },
});
