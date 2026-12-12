import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/core': fileURLToPath(new URL('../../core/src/index.ts', import.meta.url)),
      '@ocmgr/db': fileURLToPath(new URL('../../db/src/index.ts', import.meta.url)),
      '@ocmgr/vault': fileURLToPath(new URL('../../vault/src/index.ts', import.meta.url)),
    },
  },
  test: { name: '@ocmgr/connector-oauth', include: ['test/**/*.test.ts'], environment: 'node' },
});
