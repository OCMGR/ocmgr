import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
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
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'datum-compressed-assets',
      apply: 'build',
      enforce: 'post',
      // Vite rewrites preload lists late in generateBundle. Compress the
      // final output so all representations always execute the same code.
      async writeBundle({ dir }, bundle) {
        if (!dir) return;
        // Only content-addressed static files. Keep the originals for hosts
        // without negotiation and clients that don't advertise compression.
        for (const file of Object.values(bundle)) {
          if (!/-[\w-]{8,}\.(js|css|json)$/.test(file.fileName)) continue;
          const body = file.type === 'chunk' ? file.code : file.source;
          if (body.length < 1024) continue;
          // Precompute both encodings once. Quality 10 keeps most of the
          // Brotli savings without the extra build time of maximum quality.
          const brotli = brotliCompressSync(body, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 10 },
          });
          await Promise.all([
            writeFile(resolve(dir, `${file.fileName}.gz`), gzipSync(body)),
            writeFile(resolve(dir, `${file.fileName}.br`), brotli),
          ]);
        }
      },
    },
  ],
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
        // Reuse startup modules across routes without one preload per shared helper.
        codeSplitting: {
          groups: [
            { name: 'startup', tags: ['$initial'], test: /\.[cm]?[jt]sx?$/, minShareCount: 2 },
          ],
        },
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
